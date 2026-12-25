import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { userBody } from '../../../src/test-support/fake-fetch.js';
import { browser, credential, settings, signedIn } from './test-support/browser.js';

const sessionCookie = '__Host-baseveo-session';
const attemptCookie = '__Host-baseveo-oauth';
const alice = { email: 'alice@example.test', password: 'correct horse battery' };
const refusal = (status: number, error: string, reason?: string) => ({
  status,
  body: { error, message: 'refused', ...(reason === undefined ? {} : { reason }) },
});

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a sign-in', () => {
  it('puts the session in a protected cookie, and gives only the user', async () => {
    const { visit, written } = browser({}, { status: 200, body: signedIn('a') });

    const result = await visit().auth.signInWithPassword(alice);

    expect(written).toEqual([
      {
        name: sessionCookie,
        value: credential('a'),
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 30 * 24 * 3600,
      },
    ]);
    expect(result.data?.email).toBe('alice@example.com');
    expect(JSON.stringify(result)).not.toContain('bvs_');
  });

  it('uses a cookie without Secure on localhost only', async () => {
    const { visit, written } = browser(
      { trustedOrigins: ['http://localhost:3000'] },
      { status: 200, body: signedIn('a') },
    );

    await visit({ origin: 'http://localhost:3000' }).auth.signInWithPassword(alice);

    expect(written[0]).toMatchObject({ name: 'baseveo-session', secure: false, httpOnly: true });
  });

  it('never depends on the cookie the browser had, and replaces it', async () => {
    const { visit, jar, sent } = browser({}, { status: 200, body: signedIn('b') });
    jar.set(sessionCookie, credential('a'));

    await visit().auth.signInWithPassword(alice);

    expect(sent[0]?.headers).not.toHaveProperty('authorization');
    expect(jar.get(sessionCookie)).toBe(credential('b'));
  });

  it('is used by the rest of the same request', async () => {
    const { visit, sent } = browser(
      {},
      { status: 200, body: signedIn('a') },
      { status: 200, body: [] },
    );
    const client = visit();

    await client.auth.signInWithPassword(alice);
    await client.from('todos').select();

    expect(sent[1]?.headers['authorization']).toBe(`Bearer ${credential('a')}`);
  });

  it('is refused when the answer holds tokens, as from an older Baseveo', async () => {
    const tokens = { access_token: 'x', refresh_token: 'y', user: userBody() };
    const { visit, written } = browser({}, { status: 200, body: tokens });

    const { error } = await visit().auth.signInWithPassword(alice);

    expect(error?.code).toBe('sessions_not_supported');
    expect(written).toEqual([]);
  });

  it.each([
    ['a credential of another form', { credential: 'x', expires_at: '2027-01-31T00:00:00Z' }],
    ['no end', { credential: credential('a') }],
  ])('is refused when the session has %s', async (_case, session) => {
    const { visit, written } = browser({}, { status: 200, body: { user: userBody(), session } });

    const { error } = await visit().auth.signInWithPassword(alice);

    expect(error?.code).toBe('invalid_response');
    expect(written).toEqual([]);
  });

  it('is refused before calling auth where the response takes no cookie', async () => {
    const { visit, sent } = browser({});
    const { auth } = visit({ readOnly: true });

    const results = [
      await auth.signInWithPassword(alice),
      await auth.signUp(alice),
      await auth.signInAnonymously(),
      await auth.verifyOtp({ type: 'magiclink', token: 't' }),
      await auth.signInWithOAuth({ provider: 'github', redirectTo: 'https://app.example.test/cb' }),
      await auth.finishOAuth(new URLSearchParams({ code: 'c' })),
      await auth.signOut(),
      await auth.updateUser({ password: 'x' }),
      await auth.mfa.challengeAndVerify({ factorId: 'f', code: '123456' }),
      await auth.mfa.verifyRecoveryCode({ code: 'c' }),
    ];

    expect(results.map(({ error }) => error?.code)).toEqual(results.map(() => 'read_only_cookies'));
    expect(sent).toHaveLength(0);
  });

  it('is refused in a GET, which a link can trigger', async () => {
    const { visit, sent } = browser({});
    const { auth } = visit({ method: 'GET' });

    const results = [
      await auth.signInWithPassword(alice),
      await auth.verifyOtp({ type: 'magiclink', token: 't' }),
      await auth.signOut(),
      await auth.updateUser({ data: {} }),
      await auth.reauthenticate(),
      await auth.resetPasswordForEmail('alice@example.test'),
      await auth.mfa.unenroll({ factorId: 'f' }),
    ];

    expect(results.map(({ error }) => error?.code)).toEqual(results.map(() => 'action_required'));
    expect(sent).toHaveLength(0);
  });

  it('closes the session it opened when the cookie cannot be written', async () => {
    const network = browser({}, { status: 200, body: signedIn('a') }, { status: 204 });
    const client = network.visit();
    vi.spyOn(network.written, 'push').mockImplementation(() => {
      throw new Error(`cannot set ${credential('a')}`);
    });

    const { error } = await client.auth.signInWithPassword(alice);

    expect(error?.code).toBe('cookie_write_failed');
    expect(error?.message).not.toContain('bvs_');
    expect(network.sent[1]?.url.pathname).toBe('/auth/v1/logout');
    expect(network.sent[1]?.headers['authorization']).toBe(`Bearer ${credential('a')}`);
  });

  it('gives no user while an address waits for its confirmation', async () => {
    const { visit, written } = browser(
      {},
      { status: 202, body: { confirmation_sent: true } },
      { status: 200, body: { message: 'confirm the other address' } },
    );

    const signUp = await visit().auth.signUp(alice);
    const change = await visit().auth.verifyOtp({ type: 'email_change', token: 't' });

    expect(signUp).toEqual({ data: null, error: null });
    expect(change).toEqual({ data: null, error: null });
    expect(written).toEqual([]);
  });
});

describe('the current session', () => {
  it('is checked by auth, with its level', async () => {
    const session = { aal: 'aal1', amr: [{ method: 'password', timestamp: 1 }] };
    const factors = [
      {
        id: 'f',
        friendly_name: '',
        factor_type: 'totp',
        status: 'verified',
        created_at: '',
        updated_at: '',
      },
    ];
    const answer = { status: 200, body: { user: userBody({ factors }), session } };
    const { visit, jar, sent } = browser({}, answer, answer);
    jar.set(sessionCookie, credential('a'));
    const { auth } = visit({ method: 'GET', readOnly: true });

    const user = await auth.getUser();
    const levels = await auth.mfa.getAuthenticatorAssuranceLevel();

    expect(user.data?.id).toBe('alice-id');
    expect(levels.data).toMatchObject({ currentLevel: 'aal1', nextLevel: 'aal2' });
    expect(sent.map(({ url }) => url.pathname)).toEqual(['/auth/v1/session', '/auth/v1/session']);
  });

  it('is null for a visitor, without calling auth', async () => {
    const { visit, sent } = browser({});

    expect(await visit({ method: 'GET' }).auth.getSession()).toEqual({ data: null, error: null });
    expect(sent).toHaveLength(0);
  });
});

describe('a sign-out', () => {
  it.each([
    ['ends the session', { status: 204 }],
    ['succeeds when it was already over', refusal(401, 'invalid_session', 'session_revoked')],
  ])('%s and deletes the cookie', async (_case, answer) => {
    const { visit, jar, written } = browser({}, answer);
    jar.set(sessionCookie, credential('a'));

    const result = await visit().auth.signOut();

    expect(result).toEqual({ data: null, error: null });
    expect(written).toEqual([
      expect.objectContaining({ name: sessionCookie, value: '', maxAge: 0, path: '/' }),
    ]);
  });

  it.each([refusal(503, 'session_check_unavailable'), { networkError: 'refused' }])(
    'keeps the cookie of a session that is still open',
    async (answer) => {
      const { visit, jar } = browser({}, answer);
      jar.set(sessionCookie, credential('a'));

      const { error } = await visit().auth.signOut();

      expect(error).not.toBeNull();
      expect(jar.get(sessionCookie)).toBe(credential('a'));
    },
  );

  it('of the other sessions keeps this one', async () => {
    const { visit, jar, sent } = browser({}, { status: 204 });
    jar.set(sessionCookie, credential('a'));

    const { error } = await visit().auth.signOut({ scope: 'others' });

    expect(error).toBeNull();
    expect(sent[0]?.url.search).toBe('?scope=others');
    expect(jar.get(sessionCookie)).toBe(credential('a'));
  });
});

describe('a new password', () => {
  it('replaces the cookie', async () => {
    const { visit, jar } = browser({}, { status: 200, body: signedIn('b') });
    jar.set(sessionCookie, credential('a'));

    const { data } = await visit().auth.updateUser({ password: 'new', currentPassword: 'old' });

    expect(data?.id).toBe('alice-id');
    expect(jar.get(sessionCookie)).toBe(credential('b'));
  });

  it('leaves the cookie alone when only the profile changes', async () => {
    const { visit, jar, written } = browser({}, { status: 200, body: userBody() });
    jar.set(sessionCookie, credential('a'));

    const { data } = await visit().auth.updateUser({ data: { name: 'Alice' } });

    expect(data?.id).toBe('alice-id');
    expect(written).toEqual([]);
  });

  it('needs a session', async () => {
    const { visit } = browser({});

    expect((await visit().auth.updateUser({ password: 'new' })).error?.code).toBe('not_signed_in');
  });
});

describe('a second factor', () => {
  it('replaces the cookie once the code is right', async () => {
    const { visit, jar, sent } = browser(
      {},
      { status: 200, body: { id: 'challenge', expires_at: 1 } },
      { status: 200, body: signedIn('b') },
    );
    jar.set(sessionCookie, credential('a'));

    const { data } = await visit().auth.mfa.challengeAndVerify({ factorId: 'f', code: '123456' });

    expect(data?.id).toBe('alice-id');
    expect(jar.get(sessionCookie)).toBe(credential('b'));
    expect(sent[1]?.body).toEqual({ challenge_id: 'challenge', code: '123456' });
  });

  it('leaves the cookie alone when the code is wrong', async () => {
    const { visit, jar, written } = browser({}, refusal(400, 'invalid_code'));
    jar.set(sessionCookie, credential('a'));

    const { error } = await visit().auth.mfa.verifyRecoveryCode({ code: 'wrong' });

    expect(error?.code).toBe('invalid_code');
    expect(written).toEqual([]);
  });
});

describe('OAuth', () => {
  const start = { provider: 'github', redirectTo: 'https://app.example.test/auth/callback' };

  it('starts with a verifier the browser cannot read, and finishes on the asked page', async () => {
    const { visit, jar, sent, written } = browser({}, { status: 200, body: signedIn('a') });

    const { data } = await visit().auth.signInWithOAuth({ ...start, returnTo: '/account?tab=1' });
    const finished = await visit({ method: 'GET', origin: null }).auth.finishOAuth(
      new URLSearchParams({ code: 'the-code' }),
    );

    const address = new URL(data?.url ?? '');
    expect(address.origin + address.pathname).toBe(`${settings.url}/auth/v1/authorize`);
    expect(address.searchParams.get('code_challenge_method')).toBe('S256');
    expect(written[0]).toMatchObject({
      name: attemptCookie,
      httpOnly: true,
      secure: true,
      maxAge: 600,
    });
    expect(sent[0]?.url.search).toBe('?grant_type=pkce');
    expect(sent[0]?.body).toMatchObject({ auth_code: 'the-code' });
    expect(data?.url).not.toContain((sent[0]?.body as { code_verifier: string }).code_verifier);
    expect(finished.data?.returnTo).toBe('/account?tab=1');
    expect([...jar.keys()]).toEqual([sessionCookie]);
  });

  it('refuses a return without the cookie of its attempt', async () => {
    const { visit, sent } = browser({});

    const { error } = await visit({ method: 'GET' }).auth.finishOAuth(
      new URLSearchParams({ code: 'of-someone-else' }),
    );

    expect(error?.code).toBe('missing_oauth_attempt');
    expect(sent).toHaveLength(0);
  });

  it('refuses the same return twice', async () => {
    const { visit } = browser({}, { status: 200, body: signedIn('a') });
    await visit().auth.signInWithOAuth(start);
    await visit({ method: 'GET' }).auth.finishOAuth(new URLSearchParams({ code: 'c' }));

    const again = await visit({ method: 'GET' }).auth.finishOAuth(
      new URLSearchParams({ code: 'c' }),
    );

    expect(again.error?.code).toBe('missing_oauth_attempt');
  });

  it.each([
    ['email_not_verified', 'email_not_verified'],
    ['<script>', 'missing_code'],
  ])('passes on the error of the provider when it is %s', async (written, code) => {
    const { visit } = browser({});
    await visit().auth.signInWithOAuth(start);

    const { error } = await visit({ method: 'GET' }).auth.finishOAuth(
      new URLSearchParams({ error: written }),
    );

    expect(error?.code).toBe(code);
  });

  it.each([
    { ...start, returnTo: 'https://evil.example.test' },
    { ...start, returnTo: '//evil.example.test' },
    { ...start, redirectTo: 'https://evil.example.test/callback' },
    { ...start, redirectTo: '/auth/callback' },
  ])('refuses to leave the application: %j', async (options) => {
    const { visit, written } = browser({});

    expect((await visit().auth.signInWithOAuth(options)).error?.code).toBe('invalid_input');
    expect(written).toEqual([]);
  });

  it('never trusts the page kept in the cookie', async () => {
    const { visit, jar } = browser({}, { status: 200, body: signedIn('a') });
    const forged = { verifier: 'v'.repeat(43), return_to: '//evil.example.test' };
    jar.set(attemptCookie, Buffer.from(JSON.stringify(forged)).toString('base64url'));

    const { data } = await visit({ method: 'GET' }).auth.finishOAuth(
      new URLSearchParams({ code: 'c' }),
    );

    expect(data?.returnTo).toBe('/');
  });
});

describe('emails', () => {
  it('are sent without the session of the browser', async () => {
    const { visit, jar, sent } = browser({}, { status: 202 }, { status: 202 }, { status: 202 });
    jar.set(sessionCookie, credential('a'));
    const { auth } = visit();

    await auth.signInWithOtp({ email: 'a@example.test' });
    await auth.resetPasswordForEmail('a@example.test');
    await auth.resend({ email: 'a@example.test' });

    expect(sent.map(({ url }) => url.pathname)).toEqual([
      '/auth/v1/otp',
      '/auth/v1/recover',
      '/auth/v1/resend',
    ]);
    expect(sent.every(({ headers }) => !('authorization' in headers))).toBe(true);
  });
});
