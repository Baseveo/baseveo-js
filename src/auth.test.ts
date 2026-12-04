import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthEvent, SessionStorage } from './auth.js';
import { createClient } from './client.js';
import { fakeFetch, sessionBody, type FakeAnswer } from './test-support/fake-fetch.js';

const now = new Date('2026-12-04T10:00:00Z');
const nowInSeconds = now.getTime() / 1000;
const credentials = { email: 'alice@example.com', password: 'correct horse' };
const freshSession = sessionBody('alice-token', 'alice-refresh', nowInSeconds + 900);
const expiringSession = sessionBody('alice-token', 'alice-refresh', nowInSeconds + 10);
const renewedSession = sessionBody('renewed-token', 'renewed-refresh', nowInSeconds + 900);

function memoryStorage(
  initial: Record<string, string> = {},
): SessionStorage & { items: Map<string, string> } {
  const items = new Map(Object.entries(initial));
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

function clientWith(answers: FakeAnswer[], storage?: SessionStorage) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.baseveo.dev',
    apiKey: 'public-key',
    fetch: server.fetch,
    ...(storage === undefined ? {} : { storage, storageKey: 'session' }),
  });
  const events: AuthEvent[] = [];
  client.auth.onAuthStateChange((event) => events.push(event));
  return { client, server, events };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('signing in', () => {
  it('keeps the session and announces it', async () => {
    const { client, server, events } = clientWith([{ status: 200, body: freshSession }]);

    const { data } = await client.auth.signInWithPassword(credentials);

    expect(data?.user.email).toBe('alice@example.com');
    expect(server.sent[0]?.url.search).toBe('?grant_type=password');
    expect(server.sent[0]?.body).toEqual(credentials);
    expect((await client.auth.getSession()).data?.access_token).toBe('alice-token');
    expect(events).toEqual(['SIGNED_IN']);
  });

  it('signs in right after sign-up', async () => {
    const { client, server, events } = clientWith([{ status: 201, body: freshSession }]);

    await client.auth.signUp(credentials);

    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/signup');
    expect(events).toEqual(['SIGNED_IN']);
  });

  it('returns the refusal of a wrong password and stays signed out', async () => {
    const { client, events } = clientWith([
      { status: 400, body: { error: 'invalid_grant', message: 'invalid email or password' } },
    ]);

    const { error } = await client.auth.signInWithPassword(credentials);

    expect(error?.code).toBe('invalid_grant');
    expect((await client.auth.getSession()).data).toBeNull();
    expect(events).toEqual([]);
  });
});

describe('keeping the access token valid', () => {
  it('reuses a token that is far from expiring', async () => {
    const { client, server } = clientWith([{ status: 200, body: freshSession }]);
    await client.auth.signInWithPassword(credentials);

    await client.auth.getSession();

    expect(server.sent).toHaveLength(1);
  });

  it('renews a token about to expire with the refresh token', async () => {
    const { client, server, events } = clientWith([
      { status: 200, body: expiringSession },
      { status: 200, body: renewedSession },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { data } = await client.auth.getSession();

    expect(data?.access_token).toBe('renewed-token');
    expect(server.sent[1]?.url.search).toBe('?grant_type=refresh_token');
    expect(server.sent[1]?.body).toEqual({ refresh_token: 'alice-refresh' });
    expect(events).toEqual(['SIGNED_IN', 'TOKEN_REFRESHED']);
  });

  it('renews only once for concurrent callers, so the server does not see a reused refresh token', async () => {
    const { client, server } = clientWith([
      { status: 200, body: expiringSession },
      { status: 200, body: renewedSession },
    ]);
    await client.auth.signInWithPassword(credentials);

    const results = await Promise.all([client.auth.getSession(), client.auth.getSession()]);

    expect(results.map((result) => result.data?.access_token)).toEqual([
      'renewed-token',
      'renewed-token',
    ]);
    expect(server.sent).toHaveLength(2);
  });

  it('signs out when the server refuses the refresh token', async () => {
    const { client, events } = clientWith([
      { status: 200, body: expiringSession },
      { status: 400, body: { error: 'invalid_grant', message: 'invalid refresh token' } },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { error } = await client.auth.getSession();

    expect(error?.code).toBe('invalid_grant');
    expect(events).toEqual(['SIGNED_IN', 'SIGNED_OUT']);
  });

  it('keeps the session when the refresh fails for lack of network', async () => {
    const { client, events } = clientWith([
      { status: 200, body: expiringSession },
      { networkError: 'offline' },
      { status: 200, body: renewedSession },
    ]);
    await client.auth.signInWithPassword(credentials);
    await client.auth.getSession();

    const { data } = await client.auth.getSession();

    expect(data?.access_token).toBe('renewed-token');
    expect(events).toEqual(['SIGNED_IN', 'TOKEN_REFRESHED']);
  });
});

describe('signing out', () => {
  it('ends the session on the server and forgets it', async () => {
    const { client, server, events } = clientWith([
      { status: 200, body: freshSession },
      { status: 204 },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { error } = await client.auth.signOut();

    expect(error).toBeNull();
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/logout');
    expect(server.sent[1]?.headers.authorization).toBe('Bearer alice-token');
    expect((await client.auth.getSession()).data).toBeNull();
    expect(events).toEqual(['SIGNED_IN', 'SIGNED_OUT']);
  });

  it('forgets the session even when the server cannot be reached', async () => {
    const { client } = clientWith([
      { status: 200, body: freshSession },
      { networkError: 'offline' },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { error } = await client.auth.signOut();

    expect(error?.code).toBe('network_error');
    expect((await client.auth.getSession()).data).toBeNull();
  });

  it('does nothing when nobody is signed in', async () => {
    const { client, server } = clientWith([]);

    const { error } = await client.auth.signOut();

    expect(error).toBeNull();
    expect(server.sent).toHaveLength(0);
  });
});

describe('reading the user', () => {
  it('asks the server with the access token', async () => {
    const user = { id: 'alice-id', email: 'alice@example.com', created_at: '2026-12-04T10:00:00Z' };
    const { client, server } = clientWith([
      { status: 200, body: freshSession },
      { status: 200, body: user },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { data } = await client.auth.getUser();

    expect(data).toEqual(user);
    expect(server.sent[1]?.headers.authorization).toBe('Bearer alice-token');
  });

  it('fails without a session', async () => {
    const { client } = clientWith([]);

    const { error } = await client.auth.getUser();

    expect(error?.code).toBe('not_signed_in');
  });
});

describe('storing the session', () => {
  it('writes the session to the storage on sign-in', async () => {
    const storage = memoryStorage();
    const { client } = clientWith([{ status: 200, body: freshSession }], storage);

    await client.auth.signInWithPassword(credentials);

    expect(JSON.parse(storage.items.get('session') ?? 'null')).toEqual(freshSession);
  });

  it('picks up a stored session on the next load', async () => {
    const storage = memoryStorage({ session: JSON.stringify(freshSession) });
    const { client } = clientWith([], storage);

    const { data } = await client.auth.getSession();

    expect(data?.access_token).toBe('alice-token');
  });

  it('drops a damaged stored session', async () => {
    const storage = memoryStorage({ session: '{"access_token":' });
    const { client } = clientWith([], storage);

    const { data } = await client.auth.getSession();

    expect(data).toBeNull();
    expect(storage.items.has('session')).toBe(false);
  });

  it('drops a stored value that is not a session', async () => {
    const storage = memoryStorage({ session: JSON.stringify({ token: 'x' }) });
    const { client } = clientWith([], storage);

    const { data } = await client.auth.getSession();

    expect(data).toBeNull();
    expect(storage.items.has('session')).toBe(false);
  });

  it('removes the stored session on sign-out', async () => {
    const storage = memoryStorage();
    const { client } = clientWith([{ status: 200, body: freshSession }, { status: 204 }], storage);
    await client.auth.signInWithPassword(credentials);

    await client.auth.signOut();

    expect(storage.items.has('session')).toBe(false);
  });
});

describe('listening to session changes', () => {
  it('stops calling a listener once unsubscribed', async () => {
    const { client } = clientWith([{ status: 200, body: freshSession }]);
    const listener = vi.fn();
    const unsubscribe = client.auth.onAuthStateChange(listener);
    unsubscribe();

    await client.auth.signInWithPassword(credentials);

    expect(listener).not.toHaveBeenCalled();
  });
});
