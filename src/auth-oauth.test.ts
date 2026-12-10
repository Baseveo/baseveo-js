import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthEvent, SessionStorage } from './auth.js';
import { createClient } from './client.js';
import { fakeFetch, sessionBody, type FakeAnswer } from './test-support/fake-fetch.js';

const now = new Date('2026-12-04T10:00:00Z');
const freshSession = sessionBody('alice-token', 'alice-refresh', now.getTime() / 1000 + 900);

// The verifier drawn from the bytes 0 to 31, and its S256 challenge.
const randomBytes = Uint8Array.from({ length: 32 }, (_, index) => index);
const codeVerifier = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const codeChallenge = '6oZqdX5MOLq_qBJ8vppAnT4fk6AP8UiP9zX8-Rev_9A';
const authorizeUrl =
  'https://demo.example.test/auth/v1/authorize?provider=github' +
  '&redirect_to=https%3A%2F%2Fapp.example%2Fcallback' +
  `&code_challenge=${codeChallenge}&code_challenge_method=S256`;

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
    url: 'https://demo.example.test',
    apiKey: 'public-key',
    fetch: server.fetch,
    ...(storage === undefined ? {} : { storage, storageKey: 'session' }),
  });
  const events: AuthEvent[] = [];
  client.auth.onAuthStateChange((event) => events.push(event));
  return { client, server, events };
}

/** Fills arrays from randomBytes, so the verifier is known in advance. */
function fillWithKnownBytes<T extends ArrayBufferView | null>(array: T): T {
  if (array !== null) {
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(randomBytes);
  }
  return array;
}

let assign: ReturnType<typeof vi.fn<(url: string) => void>>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(fillWithKnownBytes);
  assign = vi.fn<(url: string) => void>();
  vi.stubGlobal('location', { assign });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('starting an OAuth sign-in', () => {
  it('sends the browser to the provider with a PKCE challenge', async () => {
    const { client, server } = clientWith([], memoryStorage());

    const { data } = await client.auth.signInWithOAuth({
      provider: 'github',
      redirectTo: 'https://app.example/callback',
    });

    expect(data).toEqual({ provider: 'github', url: authorizeUrl });
    expect(assign).toHaveBeenCalledWith(authorizeUrl);
    expect(server.sent).toHaveLength(0);
  });

  it('keeps the code verifier in the storage, for the page the provider comes back to', async () => {
    const storage = memoryStorage();
    const { client } = clientWith([], storage);

    await client.auth.signInWithOAuth({ provider: 'github' });

    expect(storage.items.get('session-code-verifier')).toBe(codeVerifier);
  });

  it('lets the server choose the return page when none is given', async () => {
    const { client } = clientWith([], memoryStorage());

    const { data } = await client.auth.signInWithOAuth({ provider: 'google' });

    expect(data?.url).toBe(
      'https://demo.example.test/auth/v1/authorize?provider=google' +
        `&code_challenge=${codeChallenge}&code_challenge_method=S256`,
    );
  });

  it('returns the address without leaving the page when asked', async () => {
    const { client } = clientWith([], memoryStorage());

    const { data } = await client.auth.signInWithOAuth({
      provider: 'github',
      redirectTo: 'https://app.example/callback',
      skipBrowserRedirect: true,
    });

    expect(data?.url).toBe(authorizeUrl);
    expect(assign).not.toHaveBeenCalled();
  });

  it('fails on a page without Web Crypto, such as one served over plain http', async () => {
    vi.stubGlobal('crypto', { getRandomValues: fillWithKnownBytes });
    const { client } = clientWith([], memoryStorage());

    const { error } = await client.auth.signInWithOAuth({ provider: 'github' });

    expect(error?.code).toBe('crypto_unavailable');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('finishing an OAuth sign-in', () => {
  it('exchanges the returned code and the stored verifier for a session', async () => {
    const storage = memoryStorage({ 'session-code-verifier': codeVerifier });
    const { client, server, events } = clientWith([{ status: 200, body: freshSession }], storage);

    const { data } = await client.auth.exchangeCodeForSession('auth-code');

    expect(data?.access_token).toBe('alice-token');
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/token');
    expect(server.sent[0]?.url.search).toBe('?grant_type=pkce');
    expect(server.sent[0]?.body).toEqual({ auth_code: 'auth-code', code_verifier: codeVerifier });
    expect(events).toEqual(['SIGNED_IN']);
  });

  it('forgets the verifier once used, since the code works only once', async () => {
    const storage = memoryStorage({ 'session-code-verifier': codeVerifier });
    const { client } = clientWith([{ status: 200, body: freshSession }], storage);

    await client.auth.exchangeCodeForSession('auth-code');

    expect(storage.items.has('session-code-verifier')).toBe(false);
  });

  it('returns the refusal of a used code and stays signed out', async () => {
    const storage = memoryStorage({ 'session-code-verifier': codeVerifier });
    const { client, events } = clientWith(
      [
        {
          status: 400,
          body: { error: 'invalid_grant', reason: 'invalid_auth_code', message: 'invalid code' },
        },
      ],
      storage,
    );

    const { error } = await client.auth.exchangeCodeForSession('used-code');

    expect(error?.details.reason).toBe('invalid_auth_code');
    expect(storage.items.has('session-code-verifier')).toBe(false);
    expect(events).toEqual([]);
  });

  it('fails without a request when no sign-in was started from this browser', async () => {
    const { client, server } = clientWith([], memoryStorage());

    const { error } = await client.auth.exchangeCodeForSession('auth-code');

    expect(error?.code).toBe('missing_code_verifier');
    expect(server.sent).toHaveLength(0);
  });

  it('keeps the verifier in memory when the client has no storage', async () => {
    const { client, server } = clientWith([{ status: 200, body: freshSession }]);
    await client.auth.signInWithOAuth({ provider: 'github', skipBrowserRedirect: true });

    await client.auth.exchangeCodeForSession('auth-code');

    expect(server.sent[0]?.body).toEqual({ auth_code: 'auth-code', code_verifier: codeVerifier });
  });
});
