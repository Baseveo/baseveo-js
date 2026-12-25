import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthEvent, SessionStorage } from './auth.js';
import { createClient, type BaseveoClient, type ClientOptions } from './client.js';
import type { RequestOptions, Result } from './http.js';
import { sessionBody } from './test-support/fake-fetch.js';
import { manualFetch, type ManualFetch } from './test-support/manual-fetch.js';

const now = new Date('2026-12-04T10:00:00Z');
const nowInSeconds = now.getTime() / 1000;
const freshSession = sessionBody('alice-token', 'alice-refresh', nowInSeconds + 900);
const expiringSession = sessionBody('alice-token', 'alice-refresh', nowInSeconds + 10);
const renewedSession = sessionBody('renewed-token', 'renewed-refresh', nowInSeconds + 900);
const credentials = { email: 'alice@example.com', password: 'correct horse' };

/** A storage holding session, to start signed in. */
function storageWith(session: unknown): SessionStorage & { items: Map<string, string> } {
  const items = new Map([['session', JSON.stringify(session)]]);
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
}

function clientOn(server: ManualFetch, options: Partial<ClientOptions> = {}): BaseveoClient {
  return createClient({
    url: 'https://demo.example.test',
    apiKey: 'public-key',
    fetch: server.fetch,
    storageKey: 'session',
    ...options,
  });
}

/** Lets the promises that are ready run, without moving the clock. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

type Call = (client: BaseveoClient, options: RequestOptions) => PromiseLike<Result<unknown>>;

const calls: [string, Call][] = [
  ['auth', (client, options) => client.auth.signInWithPassword(credentials, options)],
  ['auth.getUser', (client, options) => client.auth.getUser(options)],
  ['auth.admin', (client, options) => client.auth.admin.getUserById('alice-id', options)],
  [
    'auth.mfa',
    (client, options) =>
      client.auth.mfa.challengeAndVerify({ factorId: 'phone', code: '123456' }, options),
  ],
  [
    'rest',
    (client, { signal, timeout }) => {
      const query = client.from('todos').insert({ title: 'milk' });
      if (signal !== undefined) {
        query.abortSignal(signal);
      }
      return timeout === undefined ? query : query.timeout(timeout);
    },
  ],
  [
    'rpc',
    (client, { signal, timeout }) => {
      const call = client.rpc('close_month', { month: 12 });
      if (signal !== undefined) {
        call.abortSignal(signal);
      }
      return (timeout === undefined ? call : call.timeout(timeout)).single();
    },
  ],
  [
    'storage.upload',
    (client, options) => client.storage.from('photos').upload('cat.jpg', 'meow', options),
  ],
  [
    'storage.download',
    (client, options) => client.storage.from('photos').download('cat.jpg', options),
  ],
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => {
  expect(vi.getTimerCount(), 'timers left behind').toBe(0);
  vi.useRealTimers();
});

describe.each(calls)('limits of %s', (_name, call) => {
  it('sends nothing when the signal has already aborted', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(freshSession) });

    const { error } = await call(client, { signal: AbortSignal.abort() });

    expect(error).toMatchObject({ status: 0, code: 'aborted' });
    expect(server.requests).toHaveLength(0);
  });

  it('cancels while waiting for the headers', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(freshSession) });
    const controller = new AbortController();
    const result = call(client, { signal: controller.signal }).then(({ error }) => error);
    await settle();

    controller.abort();

    expect(await result).toMatchObject({ status: 0, code: 'aborted' });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.signal?.aborted).toBe(true);
  });

  it('times out before the headers, and sends the request only once', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(freshSession) });
    const result = call(client, { timeout: 5000 }).then(({ error }) => error);

    await vi.advanceTimersByTimeAsync(5000);

    expect(await result).toMatchObject({
      status: 0,
      code: 'timeout',
      message: 'no complete answer within 5000 ms',
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.signal?.aborted).toBe(true);
  });

  it('times out while reading the body', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(freshSession) });
    const result = call(client, { timeout: 5000 }).then(({ error }) => error);
    await vi.advanceTimersByTimeAsync(4000);
    server.requests[0]?.respondPartly(200, '{"id":');

    await vi.advanceTimersByTimeAsync(1000);

    expect(await result).toMatchObject({ code: 'timeout' });
  });
});

describe('limits of a call', () => {
  it('returns an answer that arrives just before the limit', async () => {
    const server = manualFetch();
    const client = clientOn(server);
    const result = client.from('todos').select().timeout(5000).execute();
    await vi.advanceTimersByTimeAsync(4999);

    server.requests[0]?.respond(200, [{ id: 1 }]);
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toMatchObject({ data: [{ id: 1 }], error: null });
  });

  it('ignores an answer that arrives after the limit', async () => {
    const server = manualFetch({ ignoreSignals: true });
    const client = clientOn(server);
    const events: AuthEvent[] = [];
    client.auth.onAuthStateChange((event) => events.push(event));
    const result = client.auth.signInWithPassword(credentials, { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    const { error } = await result;

    server.requests[0]?.respond(200, freshSession);
    await settle();

    expect(error?.code).toBe('timeout');
    expect(events).toEqual([]);
    expect((await client.auth.getSession()).data).toBeNull();
  });

  it('keeps no listener on a signal that outlives the call', async () => {
    const server = manualFetch({ ignoreSignals: true });
    const client = clientOn(server);
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, 'addEventListener');
    const removed = vi.spyOn(signal, 'removeEventListener');
    const first = client.from('todos').select().abortSignal(signal).timeout(5000).execute();
    const second = client.from('todos').select().abortSignal(signal).execute();
    await settle();

    server.requests[0]?.respond(200, []);
    server.requests[1]?.respond(500, { error: 'internal_error', message: 'no' });
    await Promise.all([first, second]);

    expect(added.mock.calls.length).toBeGreaterThan(0);
    expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(
      expect.arrayContaining(added.mock.calls.map(([, listener]) => listener)),
    );
  });

  it('cancels one of two parallel calls', async () => {
    const server = manualFetch();
    const client = clientOn(server);
    const controller = new AbortController();
    const cancelled = client.from('todos').select().abortSignal(controller.signal).execute();
    const kept = client.from('todos').select().abortSignal(new AbortController().signal).execute();
    await settle();

    controller.abort();
    server.requests[1]?.respond(200, [{ id: 1 }]);

    expect((await cancelled).error?.code).toBe('aborted');
    expect((await kept).data).toEqual([{ id: 1 }]);
  });

  it('tells a signal that timed out from a cancelled one', async () => {
    const server = manualFetch();
    const signal = AbortSignal.abort(new DOMException('too long', 'TimeoutError'));

    const { error } = await clientOn(server).auth.getSettings({ signal });

    expect(error?.code).toBe('timeout');
  });

  it('still names a failed connection network_error', async () => {
    const client = clientOn({
      fetch: () => Promise.reject(new TypeError('fetch failed')),
      requests: [],
    });

    const { error } = await client.auth.getSettings({ timeout: 5000 });

    expect(error?.code).toBe('network_error');
  });

  it.each([0, -1, NaN])('refuses a timeout of %s', async (timeout) => {
    const server = manualFetch();

    const { error } = await clientOn(server).auth.getSettings({ timeout });

    expect(error?.code).toBe('invalid_input');
    expect(server.requests).toHaveLength(0);
  });

  it('does not take a delay too long for timers for no delay', async () => {
    const server = manualFetch();
    const result = clientOn(server).from('todos').select().timeout(1e12).execute();
    await vi.advanceTimersByTimeAsync(60_000);

    server.requests[0]?.respond(200, []);

    expect((await result).error).toBeNull();
  });

  it('gives no signal to fetch when nothing bounds the call', async () => {
    const server = manualFetch();
    const result = clientOn(server).from('todos').select().execute();
    await settle();

    server.requests[0]?.respond(200, []);
    await result;

    expect(server.requests[0]?.signal).toBeUndefined();
  });
});

describe('default timeouts', () => {
  it('bounds calls and file transfers apart', async () => {
    const server = manualFetch();
    const client = clientOn(server, { timeout: 1000, transferTimeout: 60_000 });
    const codes: Record<string, string | undefined> = {};
    const record = (name: string, call: PromiseLike<Result<unknown>>) =>
      call.then(({ error }) => {
        codes[name] = error?.code;
      });
    const photos = client.storage.from('photos');
    const all = [
      record('select', client.from('todos').select()),
      record('own', client.from('todos').select().timeout(2000)),
      record('list', photos.list()),
      record('listPage', photos.listPage()),
      record('upload', photos.upload('cat.jpg', 'meow')),
      record('uploadToSignedUrl', photos.uploadToSignedUrl('cat.jpg', 'token', 'meow')),
      record('download', photos.download('cat.jpg')),
    ];

    await vi.advanceTimersByTimeAsync(1000);
    const afterOneSecond = { ...codes };
    await vi.advanceTimersByTimeAsync(1000);
    const afterTwoSeconds = { ...codes };
    await vi.advanceTimersByTimeAsync(58_000);
    await Promise.all(all);

    expect(afterOneSecond).toEqual({ select: 'timeout', list: 'timeout', listPage: 'timeout' });
    expect(afterTwoSeconds).toEqual({ ...afterOneSecond, own: 'timeout' });
    expect(codes).toMatchObject({
      upload: 'timeout',
      uploadToSignedUrl: 'timeout',
      download: 'timeout',
    });
  });

  it('are lifted by Infinity', async () => {
    const server = manualFetch();
    const client = clientOn(server, { timeout: 1000 });
    const result = client.from('todos').select().timeout(Infinity).execute();
    await vi.advanceTimersByTimeAsync(10_000);

    server.requests[0]?.respond(200, []);

    expect((await result).error).toBeNull();
  });

  it('must be above 0', () => {
    expect(() => clientOn(manualFetch(), { timeout: 0 })).toThrow(/timeout/);
  });
});

describe('a shared renewal of the session', () => {
  it('goes on for the other calls when one is cancelled', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(expiringSession) });
    const controller = new AbortController();
    const cancelled = client.from('todos').select().abortSignal(controller.signal).execute();
    const kept = client.from('todos').select().execute();
    await settle();

    controller.abort();
    const { error } = await cancelled;
    server.requests[0]?.respond(200, renewedSession);
    await settle();
    server.requests[1]?.respond(200, [{ id: 1 }]);

    expect(error?.code).toBe('aborted');
    expect((await kept).data).toEqual([{ id: 1 }]);
    expect(server.requests.map((request) => request.url.pathname)).toEqual([
      '/auth/v1/token',
      '/rest/v1/todos',
    ]);
  });

  it('counts in the timeout of a call but outlives it, and is not sent twice', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(expiringSession), timeout: 1000 });
    const first = client.from('todos').select().execute();
    await vi.advanceTimersByTimeAsync(1000);
    const second = client.auth.refreshSession();
    await vi.advanceTimersByTimeAsync(500);

    server.requests[0]?.respond(200, renewedSession);

    expect((await first).error?.code).toBe('timeout');
    expect((await second).data?.access_token).toBe('renewed-token');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.signal).toBeUndefined();
  });

  it('does not sign back in a user who signed out meanwhile', async () => {
    const server = manualFetch();
    const storage = storageWith(expiringSession);
    const client = clientOn(server, { storage });
    const events: AuthEvent[] = [];
    client.auth.onAuthStateChange((event) => events.push(event));
    const signedOut = client.auth.signOut({ timeout: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    const { error } = await signedOut;

    server.requests[0]?.respond(200, renewedSession);
    await settle();

    expect(error?.code).toBe('timeout');
    expect(events).toEqual(['SIGNED_OUT']);
    expect(storage.items.size).toBe(0);
    expect((await client.auth.getSession()).data).toBeNull();
  });

  it('does not replace the session of a user who signed in meanwhile', async () => {
    const server = manualFetch();
    const client = clientOn(server, { storage: storageWith(expiringSession) });
    const refreshed = client.auth.refreshSession();
    await settle();
    const signedIn = client.auth.signInWithPassword(credentials);
    await settle();
    server.requests[1]?.respond(200, sessionBody('bob-token', 'bob-refresh', nowInSeconds + 900));
    await signedIn;

    server.requests[0]?.respond(400, { error: 'invalid_grant', message: 'spent' });
    await refreshed;

    expect((await client.auth.getSession()).data?.access_token).toBe('bob-token');
  });
});

describe('signing out', () => {
  it('drops the stored session even when cancelled from the start', async () => {
    const server = manualFetch();
    const storage = storageWith(freshSession);
    const client = clientOn(server, { storage });

    const { error } = await client.auth.signOut({ signal: AbortSignal.abort() });

    expect(error?.code).toBe('aborted');
    expect(storage.items.size).toBe(0);
  });
});

describe('finishing an OAuth sign-in', () => {
  it('keeps the verifier when cancelled from the start', async () => {
    const server = manualFetch();
    const client = clientOn(server);
    await client.auth.signInWithOAuth({ provider: 'github', skipBrowserRedirect: true });
    await client.auth.exchangeCodeForSession('code', { signal: AbortSignal.abort() });

    const retried = client.auth.exchangeCodeForSession('code');
    await settle();
    server.requests[0]?.respond(200, freshSession);

    expect((await retried).data?.access_token).toBe('alice-token');
  });
});
