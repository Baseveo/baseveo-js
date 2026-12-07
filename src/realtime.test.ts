import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { AuthListener } from './auth.js';
import { BaseveoError, failure, success, type Result } from './http.js';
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
    sent: [],
    closedByClient: 0,
    openSocket: (url, socketHandlers) => {
      server.urls.push(url);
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

const url = 'https://demo.baseveo.dev';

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
});

describe('subscribe', () => {
  it('opens one socket with the API key in the query', () => {
    const server = fakeServer();
    const realtime = new RealtimeClient(
      url,
      'public key',
      fakeAuth(success(undefined)),
      server.openSocket,
    );

    realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });
    realtime.subscribe({ table: 'tasks' }, { onChange: vi.fn() });

    expect(server.urls).toEqual([
      'wss://demo.baseveo.dev/realtime/v1/websocket?apikey=public%20key',
    ]);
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
