import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { AuthListener } from './auth.js';
import { BaseveoError, failure, success, type Result } from './http.js';
import type { ChannelStatus, PresenceChange } from './realtime-channel.js';
import {
  RealtimeClient,
  type Change,
  type OpenSocket,
  type SocketHandlers,
  type SubscriptionStatus,
  type TokenSource,
} from './realtime.js';

/** A socket that records what the client sends and lets the test play the server. */
interface FakeServer {
  openSocket: OpenSocket;
  urls: string[];
  /** Headers each socket was asked to set on its handshake. */
  headers: Record<string, string>[];
  /** Messages sent on every socket, decoded. */
  sent: unknown[];
  closedByClient: number;
  /** Handlers of the latest socket. */
  current: () => SocketHandlers;
  push: (message: unknown) => void;
}

function fakeServer(): FakeServer {
  const handlers: SocketHandlers[] = [];
  const server: FakeServer = {
    urls: [],
    headers: [],
    sent: [],
    closedByClient: 0,
    openSocket: (url, socketHandlers, headers) => {
      server.urls.push(url);
      server.headers.push(headers);
      handlers.push(socketHandlers);
      return {
        send: (data) => {
          server.sent.push(JSON.parse(data));
        },
        close: () => {
          server.closedByClient += 1;
        },
      };
    },
    current: () => {
      const latest = handlers.at(-1);
      if (latest === undefined) {
        throw new Error('no socket opened');
      }
      return latest;
    },
    push: (message) => {
      server.current().message(JSON.stringify(message));
    },
  };
  return server;
}

/** A token source with a settable answer and the listener the client registered. */
function fakeAuth(token: Result<string | undefined>): TokenSource & {
  answer: Result<string | undefined>;
  notify: () => void;
} {
  let listener: AuthListener | undefined;
  const auth = {
    answer: token,
    accessToken: () => Promise.resolve(auth.answer),
    onAuthStateChange: (registered: AuthListener) => {
      listener = registered;
      return () => {
        listener = undefined;
      };
    },
    notify: () => listener?.('TOKEN_REFRESHED', null),
  };
  return auth;
}

const url = 'https://demo.example.test';

async function opened(server: FakeServer): Promise<void> {
  server.current().open();
  await vi.waitFor(() => {
    expect(server.sent.length).toBeGreaterThan(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Stands in for the runtime's WebSocket and records how it was constructed. */
function fakeGlobalWebSocket(): { constructions: unknown[][] } {
  const record = { constructions: [] as unknown[][] };
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor(...constructorArguments: unknown[]) {
        record.constructions.push(constructorArguments);
      }
      addEventListener(): void {}
      send(): void {}
      close(): void {}
    },
  );
  return record;
}

describe('subscribe', () => {
  it('opens one socket with the API key in the header, never in the URL, when given a socket', () => {
    const server = fakeServer();
    const realtime = new RealtimeClient(
      url,
      'secret key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );

    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });
    realtime.subscribe({ table: 'tasks' }, { onChange: vi.fn() });

    expect(server.urls).toEqual(['wss://demo.example.test/realtime/v1/websocket']);
    expect(server.headers).toEqual([{ apikey: 'secret key' }]);
  });

  it('puts the API key in the query of the browser WebSocket, which cannot set headers', () => {
    const webSocket = fakeGlobalWebSocket();
    const realtime = new RealtimeClient(
      url,
      'public key',
      fakeAuth(success(undefined)),
      undefined,
      true,
    );

    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });

    expect(webSocket.constructions).toEqual([
      ['wss://demo.example.test/realtime/v1/websocket?apikey=public%20key'],
    ]);
  });

  it('fails without opening a socket outside a browser when no socket that sets headers is given', async () => {
    const webSocket = fakeGlobalWebSocket();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'service role key',
      fakeAuth(success(undefined)),
      undefined,
      false,
    );

    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });
    await vi.waitFor(() => {
      expect(onStatus).toHaveBeenCalled();
    });

    const status = onStatus.mock.lastCall?.[0];
    expect(status).toMatchObject({
      status: 'error',
      error: { code: 'websocket_headers_required' },
    });
    expect(status?.status === 'error' && status.error.message).toContain('openSocket');
    expect(webSocket.constructions).toEqual([]);
  });

  it('recognises a browser page by its document', () => {
    const webSocket = fakeGlobalWebSocket();
    vi.stubGlobal('document', {});
    const realtime = new RealtimeClient(url, 'public key', fakeAuth(success(undefined)));

    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });

    expect(webSocket.constructions).toHaveLength(1);
  });

  it('treats a runtime without document or worker scope as a server', async () => {
    const webSocket = fakeGlobalWebSocket();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(url, 'public key', fakeAuth(success(undefined)));

    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });
    await vi.waitFor(() => {
      expect(onStatus).toHaveBeenCalled();
    });

    expect(webSocket.constructions).toEqual([]);
  });

  it('closes a channel outside a browser when no socket that sets headers is given', async () => {
    fakeGlobalWebSocket();
    const onStatus = vi.fn<(status: ChannelStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'service role key',
      fakeAuth(success(undefined)),
      undefined,
      false,
    );

    realtime.channel('room:1').subscribe(onStatus);
    await vi.waitFor(() => {
      expect(onStatus).toHaveBeenCalled();
    });

    expect(onStatus.mock.lastCall?.[0]).toMatchObject({
      status: 'closed',
      error: { code: 'websocket_headers_required' },
    });
  });

  it('sends the user token before the subscriptions', async () => {
    const server = fakeServer();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success('user-token')),
      server.openSocket,
    );
    realtime.subscribe(
      { table: 'notes', event: 'INSERT', filter: 'owner=eq.1' },
      { onChange: vi.fn() },
    );

    await opened(server);

    expect(server.sent).toEqual([
      { type: 'auth', access_token: 'user-token' },
      { type: 'subscribe', id: '1', table: 'notes', event: 'INSERT', filter: 'owner=eq.1' },
    ]);
  });

  it('sends an empty token when nobody is signed in', async () => {
    const server = fakeServer();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });

    await opened(server);

    expect(server.sent[0]).toEqual({ type: 'auth', access_token: '' });
  });

  it('does not subscribe when the token cannot be renewed', async () => {
    const server = fakeServer();
    const error = new BaseveoError(400, 'invalid_grant', 'session revoked');
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(url, 'key', fakeAuth(failure(error)), server.openSocket);
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });

    server.current().open();
    await vi.waitFor(() => {
      expect(onStatus).toHaveBeenCalled();
    });

    expect(onStatus).toHaveBeenCalledWith({ status: 'error', error });
    expect(server.sent).toEqual([]);
    expect(server.closedByClient).toBe(1);
  });
});

describe('server messages', () => {
  it('deliver a change to its subscription', async () => {
    const server = fakeServer();
    const onChange = vi.fn<(change: Change<Record<string, unknown>>) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'notes' }, { onChange });
    await opened(server);

    server.push({
      type: 'change',
      id: '1',
      table: 'notes',
      event: 'INSERT',
      record: { id: 1 },
      old_record: null,
      commit_timestamp: '2026-12-04T10:00:00Z',
    });

    expect(onChange).toHaveBeenCalledWith({
      table: 'notes',
      event: 'INSERT',
      record: { id: 1 },
      old_record: null,
      commit_timestamp: '2026-12-04T10:00:00Z',
    });
  });

  it('report a row that does not match the schema instead of delivering it', async () => {
    const server = fakeServer();
    const onChange = vi.fn();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'notes' }, { onChange, onStatus }, z.object({ id: z.number() }));
    await opened(server);

    server.push({
      type: 'change',
      id: '1',
      table: 'notes',
      event: 'INSERT',
      record: { id: 'one' },
      old_record: null,
      commit_timestamp: '2026-12-04T10:00:00Z',
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(onStatus.mock.lastCall?.[0]).toMatchObject({
      status: 'error',
      error: { code: 'invalid_response' },
    });
  });

  it.each([
    {
      name: 'with a generated schema',
      schema: z.object({ id: z.string(), amount: z.string().nullable(), count: z.number() }),
    },
    { name: 'without a schema', schema: undefined },
  ])('deliver numeric and bigint strings untouched, $name', async ({ schema }) => {
    const server = fakeServer();
    const onChange = vi.fn<(change: Change<unknown>) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    if (schema === undefined) {
      realtime.subscribe({ table: 'payments' }, { onChange });
    } else {
      realtime.subscribe({ table: 'payments' }, { onChange }, schema);
    }
    await opened(server);
    const record = { id: '9223372036854775807', amount: '19.90', count: 3 };

    server.push({
      type: 'change',
      id: '1',
      table: 'payments',
      event: 'UPDATE',
      record,
      old_record: { id: '-9223372036854775808' },
      commit_timestamp: '2026-12-04T10:00:00Z',
    });

    expect(onChange.mock.lastCall?.[0]).toMatchObject({
      record,
      old_record: { id: '-9223372036854775808' },
    });
  });

  it('report a refused subscription and forget it', async () => {
    const server = fakeServer();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'secrets' }, { onChange: vi.fn(), onStatus });
    await opened(server);

    server.push({ type: 'error', id: '1', code: 'permission_denied', message: 'no SELECT' });

    expect(onStatus).toHaveBeenCalledWith({
      status: 'error',
      error: new BaseveoError(0, 'permission_denied', 'no SELECT'),
    });
    expect(server.closedByClient).toBe(1);
  });

  it('keep the details of a refused subscription', async () => {
    const server = fakeServer();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'notes', filter: 'titel=eq.1' }, { onChange: vi.fn(), onStatus });
    await opened(server);

    server.push({
      type: 'error',
      id: '1',
      code: 'invalid_filter',
      reason: 'unknown_column',
      message: 'table "notes" has no column "titel"',
      parameter: 'filter',
      expected: ['id', 'title'],
    });

    expect(onStatus.mock.lastCall?.[0]).toMatchObject({
      status: 'error',
      error: {
        code: 'invalid_filter',
        details: { reason: 'unknown_column', parameter: 'filter', expected: ['id', 'title'] },
      },
    });
  });

  it('answer an expired token with a fresh one', async () => {
    const server = fakeServer();
    const auth = fakeAuth(success('old-token'));
    const realtime = new RealtimeClient(url, 'key', auth, server.openSocket);
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });
    await opened(server);
    auth.answer = success('new-token');

    server.push({ type: 'error', code: 'token_expired', message: 'expired' });

    await vi.waitFor(() => {
      expect(server.sent).toContainEqual({ type: 'auth', access_token: 'new-token' });
    });
  });

  it('open a new connection with a new token when the session changed meanwhile', async () => {
    const server = fakeServer();
    const auth = fakeAuth(success('old-token'));
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(url, 'key', auth, server.openSocket);
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });
    await opened(server);
    auth.answer = success('new-token');

    server.push({
      type: 'error',
      code: 'invalid_token',
      reason: 'session_ended',
      message: 'the session ended',
    });
    expect(server.closedByClient).toBe(1);
    server.current().close();
    vi.advanceTimersByTime(1_000);
    server.sent.length = 0;
    await opened(server);

    expect(server.urls).toHaveLength(2);
    expect(server.sent[0]).toEqual({ type: 'auth', access_token: 'new-token' });
    expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('never use a token that arrives after its connection closed', async () => {
    const server = fakeServer();
    const auth = fakeAuth(success('unused'));
    const answers: ((token: Result<string | undefined>) => void)[] = [];
    auth.accessToken = () => new Promise((resolve) => answers.push(resolve));
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(url, 'key', auth, server.openSocket);
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });
    server.current().open();
    server.current().close();
    vi.advanceTimersByTime(1_000);
    server.current().open();

    answers[0]?.(failure(new BaseveoError(401, 'invalid_session', 'over')));
    answers[1]?.(success('current'));
    await opened(server);

    expect(server.sent[0]).toEqual({ type: 'auth', access_token: 'current' });
    expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('tell every subscription about missed changes', async () => {
    const server = fakeServer();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });
    await opened(server);

    server.push({ type: 'error', code: 'changes_missed', message: 'interrupted' });

    expect(onStatus).toHaveBeenCalledWith({ status: 'missed' });
  });
});

describe('connection', () => {
  it('sends the new token when the user signs in or the session renews', async () => {
    const server = fakeServer();
    const auth = fakeAuth(success(undefined));
    const realtime = new RealtimeClient(url, 'key', auth, server.openSocket);
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });
    await opened(server);
    auth.answer = success('signed-in-token');

    auth.notify();

    await vi.waitFor(() => {
      expect(server.sent).toContainEqual({ type: 'auth', access_token: 'signed-in-token' });
    });
  });

  it('reconnects after a drop, resubscribes and reports missed changes', async () => {
    const server = fakeServer();
    const onStatus = vi.fn<(status: SubscriptionStatus) => void>();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn(), onStatus });
    await opened(server);
    server.current().close();
    server.sent.length = 0;

    vi.advanceTimersByTime(1_000);
    await opened(server);

    expect(server.urls).toHaveLength(2);
    expect(onStatus).toHaveBeenCalledWith({ status: 'missed' });
    expect(server.sent).toContainEqual({ type: 'subscribe', id: '1', table: 'notes', event: '*' });
  });

  it('closes the socket after the last unsubscribe', async () => {
    const server = fakeServer();
    const realtime = new RealtimeClient(
      url,
      'key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );
    const first = realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });
    const second = realtime.subscribe({ table: 'tasks' }, { onChange: vi.fn() });
    await opened(server);

    first.unsubscribe();
    second.unsubscribe();

    expect(server.sent).toContainEqual({ type: 'unsubscribe', id: '1' });
    expect(server.closedByClient).toBe(1);
  });
});

/** A client with nobody signed in, and its fake server. */
function anonymousClient(): { server: FakeServer; realtime: RealtimeClient } {
  const server = fakeServer();
  const realtime = new RealtimeClient(url, 'key', fakeAuth(success(undefined)), server.openSocket);
  return { server, realtime };
}

/** Lets the server accept the join of channel `id`. */
function acceptJoin(server: FakeServer, id = '1'): void {
  server.push({ type: 'joined', id, presence_key: 'alice' });
}

describe('channel', () => {
  it('joins after the token, with its topic and options', async () => {
    const { server, realtime } = anonymousClient();

    realtime.channel('room:1', { private: true, self: true, presenceKey: 'alice' }).subscribe();
    await opened(server);

    expect(server.sent).toEqual([
      { type: 'auth', access_token: '' },
      { type: 'join', id: '1', topic: 'room:1', private: true, self: true, presence_key: 'alice' },
    ]);
  });

  it('reports joined once the server accepts', async () => {
    const { server, realtime } = anonymousClient();
    const onStatus = vi.fn<(status: ChannelStatus) => void>();
    const channel = realtime.channel('room:1').subscribe(onStatus);
    await opened(server);

    acceptJoin(server);

    expect(onStatus).toHaveBeenCalledWith({ status: 'joined' });
    expect(channel.presenceKey).toBe('alice');
  });

  it('delivers a broadcast to the listeners of its event and of every event', async () => {
    const { server, realtime } = anonymousClient();
    const typing = vi.fn();
    const everything = vi.fn();
    const other = vi.fn();
    realtime
      .channel('room:1')
      .on('broadcast', { event: 'typing' }, typing)
      .on('broadcast', { event: '*' }, everything)
      .on('broadcast', { event: 'cursor' }, other)
      .subscribe();
    await opened(server);
    acceptJoin(server);

    server.push({ type: 'broadcast', id: '1', event: 'typing', payload: { who: 'bob' } });

    expect(typing).toHaveBeenCalledWith({ event: 'typing', payload: { who: 'bob' } });
    expect(everything).toHaveBeenCalledWith({ event: 'typing', payload: { who: 'bob' } });
    expect(other).not.toHaveBeenCalled();
  });

  it('sends a broadcast without waiting when no ack is asked', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1').subscribe();
    await opened(server);
    acceptJoin(server);

    const result = await channel.send({ event: 'typing', payload: { who: 'alice' } });

    expect(result).toEqual(success(undefined));
    expect(server.sent.at(-1)).toEqual({
      type: 'broadcast',
      id: '1',
      event: 'typing',
      payload: { who: 'alice' },
    });
  });

  it('waits for the server to confirm a broadcast when ack is asked', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1', { ack: true }).subscribe();
    await opened(server);
    acceptJoin(server);

    const sending = channel.send({ event: 'typing' });
    server.push({ type: 'ack', id: '1', ref: '1' });

    expect(await sending).toEqual(success(undefined));
    expect(server.sent.at(-1)).toMatchObject({ type: 'broadcast', ref: '1', payload: {} });
  });

  it('returns the refusal of a confirmed broadcast', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1', { ack: true }).subscribe();
    await opened(server);
    acceptJoin(server);

    const sending = channel.send({ event: 'typing' });
    server.push({
      type: 'error',
      id: '1',
      ref: '1',
      code: 'permission_denied',
      reason: 'broadcast_not_allowed',
      message: 'no policy',
    });

    const result = await sending;
    expect(result.error?.code).toBe('permission_denied');
    expect(result.error?.details.reason).toBe('broadcast_not_allowed');
  });

  it('refuses to send before the channel is joined', async () => {
    const { realtime } = anonymousClient();
    const channel = realtime.channel('room:1').subscribe();

    const result = await channel.send({ event: 'typing' });

    expect(result.error?.code).toBe('channel_not_joined');
  });

  it('gives up on a confirmation that never comes', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1', { ack: true }).subscribe();
    await opened(server);
    acceptJoin(server);

    const sending = channel.send({ event: 'typing' });
    vi.advanceTimersByTime(10_000);

    expect((await sending).error?.code).toBe('timeout');
  });

  it('shares a presence tracked before joining once joined', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1').subscribe();
    await channel.track({ status: 'online' });
    await opened(server);

    acceptJoin(server);

    expect(server.sent.at(-1)).toEqual({
      type: 'track',
      id: '1',
      payload: { status: 'online' },
      ref: '1',
    });
  });

  it('keeps the presence state up to date and tells who joined and left', async () => {
    const { server, realtime } = anonymousClient();
    const joins = vi.fn<(change: PresenceChange) => void>();
    const leaves = vi.fn<(change: PresenceChange) => void>();
    const syncs = vi.fn();
    const channel = realtime
      .channel('room:1')
      .on('presence', { event: 'join' }, joins)
      .on('presence', { event: 'leave' }, leaves)
      .on('presence', { event: 'sync' }, syncs)
      .subscribe();
    await opened(server);
    acceptJoin(server);
    const bob = { presence_ref: 'b1', payload: { status: 'online' } };
    const carol = { presence_ref: 'c1', payload: {} };
    server.push({ type: 'presence_state', id: '1', state: { bob: [bob] } });

    server.push({
      type: 'presence_diff',
      id: '1',
      joins: { carol: [carol] },
      leaves: { bob: [bob] },
    });

    expect(channel.presenceState()).toEqual({ carol: [carol] });
    expect(joins).toHaveBeenCalledWith({ key: 'carol', entries: [carol] });
    expect(leaves).toHaveBeenCalledWith({ key: 'bob', entries: [bob] });
    expect(syncs).toHaveBeenCalledTimes(2);
  });

  it('forgets a channel whose join is refused', async () => {
    const { server, realtime } = anonymousClient();
    const onStatus = vi.fn<(status: ChannelStatus) => void>();
    realtime.channel('room:1', { private: true }).subscribe(onStatus);
    await opened(server);

    server.push({
      type: 'error',
      id: '1',
      code: 'permission_denied',
      reason: 'channel_access_denied',
      message: 'no policy',
    });

    expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed' }));
    expect(server.closedByClient).toBe(1);
  });

  it('closes a channel the server revoked', async () => {
    const { server, realtime } = anonymousClient();
    const onStatus = vi.fn<(status: ChannelStatus) => void>();
    const channel = realtime.channel('room:1', { private: true, ack: true }).subscribe(onStatus);
    await opened(server);
    acceptJoin(server);

    server.push({
      type: 'error',
      id: '1',
      code: 'permission_denied',
      reason: 'channel_access_revoked',
      message: 'signed out',
    });

    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'closed' }));
    expect((await channel.send({ event: 'x' })).error?.code).toBe('channel_not_joined');
  });

  it('keeps a channel open after a refusal that does not close it', async () => {
    const { server, realtime } = anonymousClient();
    const onStatus = vi.fn<(status: ChannelStatus) => void>();
    realtime.channel('room:1').subscribe(onStatus);
    await opened(server);
    acceptJoin(server);

    server.push({ type: 'error', code: 'rate_limited', message: 'slow down' });

    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    expect(server.closedByClient).toBe(0);
  });

  it('joins again and shares its presence again after a reconnection', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1').subscribe();
    await opened(server);
    acceptJoin(server);
    const tracking = channel.track({ status: 'online' });
    server.push({ type: 'ack', id: '1', ref: '1' });
    await tracking;
    server.sent.length = 0;

    server.current().close();
    vi.advanceTimersByTime(1_000);
    await opened(server);
    acceptJoin(server);

    expect(server.sent).toEqual([
      { type: 'auth', access_token: '' },
      { type: 'join', id: '1', topic: 'room:1', private: false, self: false },
      { type: 'track', id: '1', payload: { status: 'online' }, ref: '2' },
    ]);
  });

  it('leaves the channel and closes the socket when it was the last use', async () => {
    const { server, realtime } = anonymousClient();
    const channel = realtime.channel('room:1').subscribe();
    await opened(server);
    acceptJoin(server);

    channel.unsubscribe();

    expect(server.sent.at(-1)).toEqual({ type: 'leave', id: '1' });
    expect(server.closedByClient).toBe(1);
  });
});
