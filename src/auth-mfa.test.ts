import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthEvent } from './auth.js';
import { createClient } from './client.js';
import { fakeFetch, sessionBody, userBody, type FakeAnswer } from './test-support/fake-fetch.js';

const now = new Date('2026-12-04T10:00:00Z');
const nowInSeconds = now.getTime() / 1000;

/** An access token whose payload holds claims; the signature is not checked by the SDK. */
function tokenWith(claims: Record<string, unknown>): string {
  const payload = btoa(JSON.stringify(claims))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  return `header.${payload}.signature`;
}

const aal1Token = tokenWith({ aal: 'aal1', amr: [{ method: 'password', timestamp: 100 }] });
const aal2Token = tokenWith({
  aal: 'aal2',
  amr: [
    { method: 'password', timestamp: 100 },
    { method: 'totp', timestamp: 200 },
  ],
});

const verifiedFactor = {
  id: 'factor-1',
  friendly_name: 'Phone',
  factor_type: 'totp',
  status: 'verified',
  created_at: '2026-12-04T10:00:00Z',
  updated_at: '2026-12-04T10:00:00Z',
};

function sessionWith(accessToken: string, factors: unknown[] = []) {
  return {
    ...sessionBody(accessToken, 'refresh', nowInSeconds + 900),
    user: userBody({ factors }),
  };
}

/** A client signed in with `session`, answering the next requests with `answers`. */
async function signedInWith(session: unknown, ...answers: FakeAnswer[]) {
  const server = fakeFetch({ status: 200, body: session }, ...answers);
  const client = createClient({
    url: 'https://demo.example.test',
    apiKey: 'public-key',
    fetch: server.fetch,
  });
  await client.auth.signInWithPassword({ email: 'alice@example.com', password: 'secret' });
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

describe('enrolling a factor', () => {
  it('sends a TOTP enrolment with the access token', async () => {
    const enrolment = {
      id: 'factor-1',
      factor_type: 'totp',
      friendly_name: 'Phone',
      totp: { secret: 'ABC', uri: 'otpauth://totp/x', qr_code: 'data:image/svg+xml;base64,x' },
    };
    const { client, server } = await signedInWith(sessionWith(aal1Token), {
      status: 200,
      body: enrolment,
    });

    const { data } = await client.auth.mfa.enroll({ friendlyName: 'Phone', issuer: 'My App' });

    expect(data).toEqual(enrolment);
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/factors');
    expect(server.sent[1]?.headers.authorization).toBe(`Bearer ${aal1Token}`);
    expect(server.sent[1]?.body).toEqual({
      factor_type: 'totp',
      friendly_name: 'Phone',
      issuer: 'My App',
    });
  });

  it('needs a signed-in user', async () => {
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: fakeFetch().fetch,
    });

    const { error } = await client.auth.mfa.enroll();

    expect(error?.code).toBe('not_signed_in');
  });
});

describe('verifying a code', () => {
  it('replaces the session with the aal2 one', async () => {
    const raised = sessionWith(aal2Token, [verifiedFactor]);
    const { client, server, events } = await signedInWith(sessionWith(aal1Token), {
      status: 200,
      body: raised,
    });

    await client.auth.mfa.verify({
      factorId: 'factor-1',
      challengeId: 'challenge-1',
      code: '123456',
    });

    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/factors/factor-1/verify');
    expect(server.sent[1]?.body).toEqual({ challenge_id: 'challenge-1', code: '123456' });
    expect((await client.auth.getSession()).data?.access_token).toBe(aal2Token);
    expect(events).toEqual(['MFA_CHALLENGE_VERIFIED']);
  });

  it('keeps the session after a wrong code', async () => {
    const { client } = await signedInWith(sessionWith(aal1Token), {
      status: 400,
      body: { error: 'mfa_verification_failed', reason: 'invalid_code', message: 'wrong code' },
    });

    const { error } = await client.auth.mfa.verify({
      factorId: 'factor-1',
      challengeId: 'challenge-1',
      code: '000000',
    });

    expect(error?.details.reason).toBe('invalid_code');
    expect((await client.auth.getSession()).data?.access_token).toBe(aal1Token);
  });

  it('opens the challenge first with challengeAndVerify', async () => {
    const { client, server } = await signedInWith(
      sessionWith(aal1Token),
      { status: 200, body: { id: 'challenge-1', expires_at: nowInSeconds + 300 } },
      { status: 200, body: sessionWith(aal2Token, [verifiedFactor]) },
    );

    const { data } = await client.auth.mfa.challengeAndVerify({
      factorId: 'factor-1',
      code: '123456',
    });

    expect(data?.access_token).toBe(aal2Token);
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/factors/factor-1/challenge');
    expect(server.sent[2]?.body).toEqual({ challenge_id: 'challenge-1', code: '123456' });
  });
});

describe('removing a factor', () => {
  it('forgets the factor in the kept user', async () => {
    const { client, server } = await signedInWith(sessionWith(aal2Token, [verifiedFactor]), {
      status: 204,
    });

    await client.auth.mfa.unenroll({ factorId: 'factor-1' });

    expect(server.sent[1]?.method).toBe('DELETE');
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/factors/factor-1');
    expect((await client.auth.mfa.listFactors()).data).toEqual({ all: [], totp: [] });
  });
});

describe('the assurance level', () => {
  it('asks for a code when the user has a verified factor and the session is aal1', async () => {
    const { client } = await signedInWith(sessionWith(aal1Token, [verifiedFactor]));

    const { data } = await client.auth.mfa.getAuthenticatorAssuranceLevel();

    expect(data).toEqual({
      currentLevel: 'aal1',
      nextLevel: 'aal2',
      currentAuthenticationMethods: [{ method: 'password', timestamp: 100 }],
    });
  });

  it('stays aal1 for a user without a verified factor', async () => {
    const { client } = await signedInWith(sessionWith(aal1Token));

    const { data } = await client.auth.mfa.getAuthenticatorAssuranceLevel();

    expect(data?.nextLevel).toBe('aal1');
  });

  it('is null when nobody is signed in', async () => {
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: fakeFetch().fetch,
    });

    const { data } = await client.auth.mfa.getAuthenticatorAssuranceLevel();

    expect(data).toEqual({ currentLevel: null, nextLevel: null, currentAuthenticationMethods: [] });
  });

  it('lists only verified TOTP factors as usable', async () => {
    const unverified = { ...verifiedFactor, id: 'factor-2', status: 'unverified' };
    const { client } = await signedInWith(sessionWith(aal1Token, [verifiedFactor, unverified]));

    const { data } = await client.auth.mfa.listFactors();

    expect(data?.totp.map((factor) => factor.id)).toEqual(['factor-1']);
    expect(data?.all).toHaveLength(2);
  });
});

describe('signing in anonymously', () => {
  it('opens a session for a user without address', async () => {
    const anonymous = {
      ...sessionBody('anonymous-token', 'refresh', nowInSeconds + 900),
      user: userBody({ email: null, is_anonymous: true }),
    };
    const server = fakeFetch({ status: 201, body: anonymous });
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: server.fetch,
    });

    const { data } = await client.auth.signInAnonymously({ data: { cart: 3 } });

    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/anonymous');
    expect(server.sent[0]?.body).toEqual({ data: { cart: 3 } });
    expect(data?.user.is_anonymous).toBe(true);
    expect(data?.user.email).toBeNull();
  });

  it('reads a user from a server that predates anonymous users', async () => {
    const legacyUser: Record<string, unknown> = userBody();
    delete legacyUser.is_anonymous;
    delete legacyUser.factors;
    const server = fakeFetch({
      status: 200,
      body: { ...sessionBody('token', 'refresh', nowInSeconds + 900), user: legacyUser },
    });
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: server.fetch,
    });

    const { data } = await client.auth.signInWithPassword({ email: 'a@b.c', password: 'x' });

    expect(data?.user.is_anonymous).toBe(false);
    expect(data?.user.factors).toEqual([]);
  });
});

describe('administering factors and anonymous users', () => {
  it('removes the factor of a user', async () => {
    const server = fakeFetch({ status: 204 });
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'service-key',
      fetch: server.fetch,
    });

    await client.auth.admin.deleteFactor({ userId: 'alice-id', factorId: 'factor-1' });

    expect(server.sent[0]?.method).toBe('DELETE');
    expect(server.sent[0]?.url.pathname).toBe('/auth/v1/admin/users/alice-id/factors/factor-1');
  });

  it('lists only anonymous users', async () => {
    const server = fakeFetch({ status: 200, body: { users: [], total: 0 } });
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'service-key',
      fetch: server.fetch,
    });

    await client.auth.admin.listUsers({ anonymous: true });

    expect(server.sent[0]?.url.search).toBe('?anonymous=true');
  });
});

describe('recovery codes', () => {
  const aal2RecoveryToken = tokenWith({
    aal: 'aal2',
    amr: [
      { method: 'password', timestamp: 100 },
      { method: 'recovery_code', timestamp: 200 },
    ],
  });

  it('generates codes with the access token', async () => {
    const codes = Array.from({ length: 10 }, (_, index) => `0000${String(index)}-aaaaa`);
    const { client, server } = await signedInWith(sessionWith(aal2Token, [verifiedFactor]), {
      status: 200,
      body: { codes },
    });

    const { data } = await client.auth.mfa.generateRecoveryCodes();

    expect(data).toEqual({ codes });
    expect(server.sent[1]?.method).toBe('POST');
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/recovery-codes');
    expect(server.sent[1]?.headers.authorization).toBe(`Bearer ${aal2Token}`);
  });

  it('reports a user without a verified factor', async () => {
    const { client } = await signedInWith(sessionWith(aal1Token), {
      status: 422,
      body: { error: 'no_verified_factor', message: 'recovery codes need a verified factor first' },
    });

    const { error } = await client.auth.mfa.generateRecoveryCodes();

    expect(error?.code).toBe('no_verified_factor');
  });

  it('reads how many codes remain', async () => {
    const status = { remaining: 9, created_at: '2026-12-04T10:00:00Z' };
    const { client, server } = await signedInWith(sessionWith(aal2Token, [verifiedFactor]), {
      status: 200,
      body: status,
    });

    const { data } = await client.auth.mfa.getRecoveryCodesStatus();

    expect(data).toEqual(status);
    expect(server.sent[1]?.method).toBe('GET');
    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/recovery-codes');
  });

  it('replaces the session with the aal2 one after a right code', async () => {
    const { client, server, events } = await signedInWith(
      sessionWith(aal1Token, [verifiedFactor]),
      { status: 200, body: sessionWith(aal2RecoveryToken, [verifiedFactor]) },
    );

    await client.auth.mfa.verifyRecoveryCode({ code: '7k2mq-x9df4' });

    expect(server.sent[1]?.url.pathname).toBe('/auth/v1/recovery-codes/verify');
    expect(server.sent[1]?.body).toEqual({ code: '7k2mq-x9df4' });
    expect((await client.auth.getSession()).data?.access_token).toBe(aal2RecoveryToken);
    expect(events).toEqual(['MFA_CHALLENGE_VERIFIED']);
  });

  it('keeps the session after a wrong code', async () => {
    const { client } = await signedInWith(sessionWith(aal1Token, [verifiedFactor]), {
      status: 400,
      body: {
        error: 'mfa_verification_failed',
        reason: 'invalid_code',
        message: 'wrong or already used recovery code',
      },
    });

    const { error } = await client.auth.mfa.verifyRecoveryCode({ code: '00000-00000' });

    expect(error?.details.reason).toBe('invalid_code');
    expect((await client.auth.getSession()).data?.access_token).toBe(aal1Token);
  });
});
