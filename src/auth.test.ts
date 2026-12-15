import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthEvent, SessionStorage } from './auth.js';
import { createClient, type BaseveoClient } from './client.js';
import { fakeFetch, sessionBody, userBody, type FakeAnswer } from './test-support/fake-fetch.js';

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
    url: 'https://demo.example.test',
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
  vi.unstubAllGlobals();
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

  it("sends sign-up data as the account's first metadata", async () => {
    const { client, server } = clientWith([{ status: 201, body: freshSession }]);

    await client.auth.signUp({ ...credentials, data: { name: 'Alice' } });

    expect(server.sent[0]?.body).toEqual({ ...credentials, data: { name: 'Alice' } });
  });

  it('sends the page the confirmation link opens', async () => {
    const { client, server } = clientWith([{ status: 202, body: { confirmation_sent: true } }]);

    await client.auth.signUp({ ...credentials, redirectTo: 'https://app.example/welcome' });

    expect(server.sent[0]?.body).toEqual({
      ...credentials,
      redirect_to: 'https://app.example/welcome',
    });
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

describe('email links and codes', () => {
  it('waits for the address to be confirmed when the server sends no session on sign-up', async () => {
    const storage = memoryStorage();
    const { client, events } = clientWith(
      [{ status: 202, body: { confirmation_sent: true } }],
      storage,
    );

    const { data, error } = await client.auth.signUp(credentials);

    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(storage.items.has('session')).toBe(false);
    expect(events).toEqual([]);
  });

  it('signs in with the token of a link opened from an email', async () => {
    const storage = memoryStorage();
    const { client, server, events } = clientWith([{ status: 200, body: freshSession }], storage);

    const { data } = await client.auth.verifyOtp({ type: 'signup', token: 'link-token' });

    expect(data?.access_token).toBe('alice-token');
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/verify');
    expect(server.sent[0]?.body).toEqual({ type: 'signup', token: 'link-token' });
    expect(storage.items.has('session')).toBe(true);
    expect(events).toEqual(['SIGNED_IN']);
  });

  it('signs in with the 6-digit code of an email and its address', async () => {
    const { client, server } = clientWith([{ status: 200, body: freshSession }]);

    await client.auth.verifyOtp({ type: 'magiclink', email: 'alice@example.com', code: '123456' });

    expect(server.sent[0]?.body).toEqual({
      type: 'magiclink',
      email: 'alice@example.com',
      code: '123456',
    });
  });

  it('opens no session when the other address must still confirm an address change', async () => {
    const { client, events } = clientWith([
      {
        status: 200,
        body: { message: 'confirmed: the address changes once the other address confirms too' },
      },
    ]);

    const { data, error } = await client.auth.verifyOtp({
      type: 'email_change',
      token: 'link-token',
    });

    expect(error).toBeNull();
    expect(data).toBeNull();
    expect((await client.auth.getSession()).data).toBeNull();
    expect(events).toEqual([]);
  });

  it('returns the refusal of a used link and stays signed out', async () => {
    const { client, events } = clientWith([
      {
        status: 400,
        body: { error: 'invalid_link', reason: 'link_used', message: 'link already used' },
      },
    ]);

    const { error } = await client.auth.verifyOtp({ type: 'recovery', token: 'used-token' });

    expect(error?.details.reason).toBe('link_used');
    expect((await client.auth.getSession()).data).toBeNull();
    expect(events).toEqual([]);
  });

  it('asks for the confirmation email again', async () => {
    const { client, server } = clientWith([{ status: 202 }]);

    const { data, error } = await client.auth.resend({ email: 'alice@example.com' });

    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/resend');
    expect(server.sent[0]?.body).toEqual({ email: 'alice@example.com' });
  });

  it('asks for a password reset email', async () => {
    const { client, server } = clientWith([{ status: 202 }]);

    const { error } = await client.auth.resetPasswordForEmail('alice@example.com');

    expect(error).toBeNull();
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/recover');
    expect(server.sent[0]?.body).toEqual({ email: 'alice@example.com' });
  });

  it('asks for a sign-in email, creating the account by default', async () => {
    const { client, server } = clientWith([{ status: 202 }]);

    const { error } = await client.auth.signInWithOtp({ email: 'alice@example.com' });

    expect(error).toBeNull();
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/otp');
    expect(server.sent[0]?.body).toEqual({ email: 'alice@example.com' });
  });

  it('asks for a sign-in email only for an existing account', async () => {
    const { client, server } = clientWith([{ status: 202 }]);

    await client.auth.signInWithOtp({ email: 'alice@example.com', createUser: false });

    expect(server.sent[0]?.body).toEqual({ email: 'alice@example.com', create_user: false });
  });

  it('sends the metadata of an account created by a sign-in email', async () => {
    const { client, server } = clientWith([{ status: 202 }]);

    await client.auth.signInWithOtp({ email: 'alice@example.com', data: { name: 'Alice' } });

    expect(server.sent[0]?.body).toEqual({ email: 'alice@example.com', data: { name: 'Alice' } });
  });

  it.each([
    {
      name: 'resend',
      call: (client: BaseveoClient) =>
        client.auth.resend({ email: 'alice@example.com', redirectTo: 'https://app.example/a' }),
      path: '/auth/v1/resend',
    },
    {
      name: 'resetPasswordForEmail',
      call: (client: BaseveoClient) =>
        client.auth.resetPasswordForEmail('alice@example.com', {
          redirectTo: 'https://app.example/a',
        }),
      path: '/auth/v1/recover',
    },
    {
      name: 'signInWithOtp',
      call: (client: BaseveoClient) =>
        client.auth.signInWithOtp({
          email: 'alice@example.com',
          redirectTo: 'https://app.example/a',
        }),
      path: '/auth/v1/otp',
    },
  ])('sends the page the link of $name opens', async ({ call, path }) => {
    const { client, server } = clientWith([{ status: 202 }]);

    const { error } = await call(client);

    expect(error).toBeNull();
    expect(server.sent[0]?.url.pathname).toBe(path);
    expect(server.sent[0]?.body).toEqual({
      email: 'alice@example.com',
      redirect_to: 'https://app.example/a',
    });
  });

  it('returns the refusal of a redirect the server does not allow', async () => {
    const { client } = clientWith([
      {
        status: 400,
        body: {
          error: 'invalid_redirect',
          reason: 'redirect_not_web',
          message: 'email links only open http or https addresses',
          parameter: 'redirect_to',
        },
      },
    ]);

    const { error } = await client.auth.resetPasswordForEmail('alice@example.com', {
      redirectTo: 'myapp://reset',
    });

    expect(error?.code).toBe('invalid_redirect');
    expect(error?.details.reason).toBe('redirect_not_web');
  });

  it('returns the refusal of a server that sends no email', async () => {
    const { client } = clientWith([
      {
        status: 503,
        body: { error: 'email_disabled', message: 'email sending is not configured' },
      },
    ]);

    const { error } = await client.auth.resetPasswordForEmail('alice@example.com');

    expect(error?.code).toBe('email_disabled');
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

  it('asks the server to end every session of the user', async () => {
    const { client, server, events } = clientWith([
      { status: 200, body: freshSession },
      { status: 204 },
    ]);
    await client.auth.signInWithPassword(credentials);

    await client.auth.signOut({ scope: 'global' });

    expect(server.sent[1]?.url.search).toBe('?scope=global');
    expect(events).toEqual(['SIGNED_IN', 'SIGNED_OUT']);
  });

  it('keeps this session when ending the others', async () => {
    const { client, server, events } = clientWith([
      { status: 200, body: freshSession },
      { status: 204 },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { error } = await client.auth.signOut({ scope: 'others' });

    expect(error).toBeNull();
    expect(server.sent[1]?.url.search).toBe('?scope=others');
    expect((await client.auth.getSession()).data?.access_token).toBe('alice-token');
    expect(events).toEqual(['SIGNED_IN']);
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
    const user = userBody();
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

describe('updating the user', () => {
  const updated = userBody({
    new_email: 'alice@new.example.com',
    user_metadata: { name: 'Alice' },
  });

  it('sends the changes with the access token', async () => {
    const { client, server } = clientWith([
      { status: 200, body: freshSession },
      { status: 200, body: updated },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { data } = await client.auth.updateUser({
      email: 'alice@new.example.com',
      data: { name: 'Alice' },
    });

    expect(data).toEqual(updated);
    expect(server.sent[1]?.method).toBe('PUT');
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/user');
    expect(server.sent[1]?.headers.authorization).toBe('Bearer alice-token');
    expect(server.sent[1]?.body).toEqual({
      email: 'alice@new.example.com',
      data: { name: 'Alice' },
    });
  });

  it('sends the page the link of an address change opens', async () => {
    const { client, server } = clientWith([
      { status: 200, body: freshSession },
      { status: 200, body: updated },
    ]);
    await client.auth.signInWithPassword(credentials);

    await client.auth.updateUser(
      { email: 'alice@new.example.com' },
      { redirectTo: 'https://app.example/settings' },
    );

    expect(server.sent[1]?.body).toEqual({
      email: 'alice@new.example.com',
      redirect_to: 'https://app.example/settings',
    });
  });

  it('sends the current password as the proof of a password change', async () => {
    const { client, server } = clientWith([
      { status: 200, body: freshSession },
      { status: 200, body: updated },
    ]);
    await client.auth.signInWithPassword(credentials);

    await client.auth.updateUser({
      password: 'a brand new long passphrase',
      currentPassword: 'correct horse battery staple',
    });

    expect(server.sent[1]?.body).toEqual({
      password: 'a brand new long passphrase',
      current_password: 'correct horse battery staple',
    });
  });

  it('sends the reauthentication code as nonce', async () => {
    const { client, server } = clientWith([
      { status: 200, body: freshSession },
      { status: 200, body: updated },
    ]);
    await client.auth.signInWithPassword(credentials);

    await client.auth.updateUser({ password: 'a brand new long passphrase', nonce: '042195' });

    expect(server.sent[1]?.body).toEqual({
      password: 'a brand new long passphrase',
      nonce: '042195',
    });
  });

  it("keeps the session's user current and announces it", async () => {
    const storage = memoryStorage();
    const { client, events } = clientWith(
      [
        { status: 200, body: freshSession },
        { status: 200, body: updated },
      ],
      storage,
    );
    await client.auth.signInWithPassword(credentials);

    await client.auth.updateUser({ data: { name: 'Alice' } });

    expect((await client.auth.getSession()).data?.user).toEqual(updated);
    expect(JSON.parse(storage.items.get('session') ?? 'null')).toMatchObject({ user: updated });
    expect(events).toEqual(['SIGNED_IN', 'USER_UPDATED']);
  });

  it('returns the refusal and leaves the session as it was', async () => {
    const { client, events } = clientWith([
      { status: 200, body: freshSession },
      {
        status: 429,
        body: { error: 'rate_limited', message: 'too soon', reason: 'email_sent_recently' },
      },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { error } = await client.auth.updateUser({ email: 'alice@new.example.com' });

    expect(error?.details.reason).toBe('email_sent_recently');
    expect((await client.auth.getSession()).data?.user).toEqual(freshSession.user);
    expect(events).toEqual(['SIGNED_IN']);
  });

  it('fails without a session', async () => {
    const { client } = clientWith([]);

    const { error } = await client.auth.updateUser({ data: { name: 'Alice' } });

    expect(error?.code).toBe('not_signed_in');
  });
});

describe('reauthenticating', () => {
  it('asks the server to email a code to the signed-in user', async () => {
    const { client, server } = clientWith([{ status: 200, body: freshSession }, { status: 202 }]);
    await client.auth.signInWithPassword(credentials);

    const { data, error } = await client.auth.reauthenticate();

    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(server.sent[1]?.method).toBe('POST');
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/reauthenticate');
    expect(server.sent[1]?.headers.authorization).toBe('Bearer alice-token');
  });

  it('returns the refusal', async () => {
    const { client } = clientWith([
      { status: 200, body: freshSession },
      {
        status: 429,
        body: { error: 'rate_limited', message: 'too soon', reason: 'email_sent_recently' },
      },
    ]);
    await client.auth.signInWithPassword(credentials);

    const { error } = await client.auth.reauthenticate();

    expect(error?.details.reason).toBe('email_sent_recently');
  });

  it('fails without a session', async () => {
    const { client } = clientWith([]);

    const { error } = await client.auth.reauthenticate();

    expect(error?.code).toBe('not_signed_in');
  });
});

describe('reading the settings', () => {
  it('reports sign-up as open when the server is older than the setting', async () => {
    const { client } = clientWith([
      {
        status: 200,
        body: {
          providers: ['email'],
          email_enabled: true,
          email_confirmation_required: false,
          mfa_enabled: false,
          anonymous_sign_in_enabled: false,
        },
      },
    ]);

    const { data } = await client.auth.getSettings();

    expect(data?.signup_enabled).toBe(true);
  });

  it('needs no session', async () => {
    const settings = {
      providers: ['email', 'github'],
      signup_enabled: true,
      email_enabled: true,
      email_confirmation_required: false,
      mfa_enabled: true,
      anonymous_sign_in_enabled: false,
    };
    const { client, server } = clientWith([{ status: 200, body: settings }]);

    const { data } = await client.auth.getSettings();

    expect(data).toEqual(settings);
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/settings');
    expect(server.sent[0]?.headers.authorization).toBe('Bearer public-key');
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

describe('sharing the session between tabs', () => {
  // Renewed by another tab: valid 15 minutes after the clock has moved past the first token.
  const renewedLaterSession = sessionBody('renewed-token', 'renewed-refresh', nowInSeconds + 1800);

  /** Two clients on the same storage and server, as two tabs of one browser. */
  async function twoTabsSignedIn(answers: FakeAnswer[]) {
    const storage = memoryStorage({ session: JSON.stringify(freshSession) });
    const server = fakeFetch(...answers);
    const [first, second] = [0, 1].map(() =>
      createClient({
        url: 'https://demo.example.test',
        apiKey: 'public-key',
        fetch: server.fetch,
        storage,
        storageKey: 'session',
      }),
    );
    if (first === undefined || second === undefined) {
      throw new Error('two clients expected');
    }
    const secondEvents: AuthEvent[] = [];
    second.auth.onAuthStateChange((event) => secondEvents.push(event));
    // Both tabs read the stored session, then its access token nears its expiry.
    await first.auth.getSession();
    await second.auth.getSession();
    vi.setSystemTime(now.getTime() + 890_000);
    return { first, second, server, storage, secondEvents };
  }

  it('takes the session another tab has renewed instead of reusing its refresh token', async () => {
    const { first, second, server, secondEvents } = await twoTabsSignedIn([
      { status: 200, body: renewedLaterSession },
    ]);
    await first.auth.getSession();

    const { data } = await second.auth.getSession();

    expect(data?.access_token).toBe('renewed-token');
    expect(server.sent).toHaveLength(1);
    expect(secondEvents).toEqual(['TOKEN_REFRESHED']);
  });

  it('renews only once when two tabs need a new token at the same time', async () => {
    const { first, second, server } = await twoTabsSignedIn([
      { status: 200, body: renewedLaterSession },
    ]);

    const results = await Promise.all([first.auth.getSession(), second.auth.getSession()]);

    expect(results.map((result) => result.data?.access_token)).toEqual([
      'renewed-token',
      'renewed-token',
    ]);
    expect(server.sent).toHaveLength(1);
  });

  it('signs out a tab whose session another tab has ended', async () => {
    const { first, second, server, secondEvents } = await twoTabsSignedIn([
      { status: 200, body: renewedLaterSession },
      { status: 204 },
    ]);
    await first.auth.signOut();

    const { error } = await second.auth.getSession();

    expect(error?.code).toBe('not_signed_in');
    expect(server.sent.map((request) => request.url.pathname)).toEqual([
      '/auth/v1/token',
      '/auth/v1/logout',
    ]);
    expect(secondEvents).toEqual(['SIGNED_OUT']);
  });

  it('still renews the token where the runtime has no Web Locks', async () => {
    vi.stubGlobal('navigator', {});
    const storage = memoryStorage({ session: JSON.stringify(expiringSession) });
    const { client } = clientWith([{ status: 200, body: renewedSession }], storage);

    const { data } = await client.auth.getSession();

    expect(data?.access_token).toBe('renewed-token');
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
