import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBaseveoServer, privateHeaders } from './server.js';
import { browser, credential, settings, signedIn } from './test-support/browser.js';

const sessionCookie = '__Host-baseveo-session';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('createBaseveoServer', () => {
  it.each([
    ['no trusted origin', { trustedOrigins: [] }],
    ['a trusted origin with a path', { trustedOrigins: ['https://app.example.test/'] }],
    ['an unprotected origin', { trustedOrigins: ['http://app.example.test'] }],
    ['an address that only looks local', { trustedOrigins: ['http://localhost.example.test'] }],
    ['production and localhost', { trustedOrigins: ['https://a.test', 'http://localhost:3000'] }],
    ['a short application key', { applicationKey: 'short' }],
    ['an empty API key', { apiKey: '' }],
    ['a gateway without a scheme', { url: 'api.example.test' }],
  ])('refuses %s', (_case, change) => {
    expect(() => createBaseveoServer({ ...settings, ...change })).toThrow();
  });

  it('never shows the application key', () => {
    const wrong = `${settings.applicationKey} with spaces`;

    expect(() => createBaseveoServer({ ...settings, applicationKey: wrong })).toThrow(
      expect.not.objectContaining({ message: expect.stringContaining(wrong) as string }) as Error,
    );
    expect(inspect(createBaseveoServer(settings), { depth: 9, showHidden: true })).not.toContain(
      settings.applicationKey,
    );
  });

  it('refuses to load in a browser', async () => {
    vi.stubGlobal('document', {});
    vi.resetModules();

    await expect(import('./index.js')).rejects.toThrow('runs on the server only');
  });
});

describe('an edge function', () => {
  it('is called as the visitor, through the internal address', async () => {
    const { visit, jar, sent } = browser(
      { internalUrl: 'http://gateway:8000' },
      { status: 200, body: { sent: true }, headers: { 'Content-Type': 'application/json' } },
    );
    jar.set(sessionCookie, credential('a'));

    const { data } = await visit().functions.invoke('send-invite', { body: { to: 'b' } });

    expect(data).toEqual({ sent: true });
    expect(sent[0]?.url.href).toBe('http://gateway:8000/functions/v1/send-invite');
    expect(sent[0]?.headers).toMatchObject({
      authorization: `Bearer ${credential('a')}`,
      'baseveo-application-key': settings.applicationKey,
    });
  });

  it('is not called for another site', async () => {
    const { visit, sent } = browser({});

    const { error } = await visit({ origin: 'https://evil.example.test' }).functions.invoke('a');

    expect(error).not.toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('a request for rows', () => {
  it('carries the session, the application and the visitor, and is never cached', async () => {
    const { visit, jar, sent, init } = browser({}, { status: 200, body: [{ id: 1 }] });
    jar.set(sessionCookie, credential('a'));

    const { data } = await visit({ method: 'GET', clientIp: '203.0.113.7' }).from('todos').select();

    expect(data).toEqual([{ id: 1 }]);
    expect(sent[0]?.url.href).toMatch(/^https:\/\/api\.example\.test\/rest\/v1\/todos/);
    expect(sent[0]?.headers).toMatchObject({
      apikey: 'anon-key',
      authorization: `Bearer ${credential('a')}`,
      'baseveo-application-key': settings.applicationKey,
      'baseveo-client-ip': '203.0.113.7',
    });
    expect(init[0]).toMatchObject({ cache: 'no-store', redirect: 'error' });
  });

  it('has no Authorization header for a visitor who is not signed in', async () => {
    const { visit, sent } = browser({}, { status: 200, body: [] });

    await visit({ method: 'GET' }).from('todos').select();

    expect(sent[0]?.headers).not.toHaveProperty('authorization');
    expect(sent[0]?.headers).not.toHaveProperty('baseveo-client-ip');
  });

  it('goes through the internal address, and signs files for the public one', async () => {
    const { visit, sent } = browser(
      { internalUrl: 'http://gateway:8000/' },
      { status: 200, body: [] },
    );
    const client = visit({ method: 'GET' });

    await client.from('todos').select();

    expect(sent[0]?.url.origin).toBe('http://gateway:8000');
    expect(client.storage.from('avatars').getPublicUrl('a.png').data).toMatch(
      /^https:\/\/api\.example\.test\//,
    );
  });

  it('is never sent as a visitor when the cookie cannot be read', async () => {
    const { visit, jar, sent } = browser({});
    jar.set(sessionCookie, 'not-a-session');

    const rows = await visit({ method: 'GET' }).from('todos').select();
    const user = await visit({ method: 'GET' }).auth.getUser();

    expect(rows.error).toMatchObject({ status: 401, code: 'invalid_session' });
    expect(user.error).toMatchObject({ status: 401, code: 'invalid_session' });
    expect(sent).toHaveLength(0);
  });

  it.each([
    [401, 'invalid_session'],
    [503, 'session_check_unavailable'],
  ])('keeps the cookie on a %i, and is sent once', async (status, code) => {
    const { visit, jar, sent, written } = browser(
      {},
      { status, body: { error: code, message: 'refused' } },
    );
    jar.set(sessionCookie, credential('a'));

    const { data, error } = await visit().from('todos').insert({ title: 'one' });

    expect(data).toBeNull();
    expect(error?.code).toBe(code);
    expect(sent).toHaveLength(1);
    expect(written).toEqual([]);
  });

  it.each([
    ['another site', 'https://evil.example.test'],
    ['a sibling subdomain', 'https://other.app.example.test'],
    ['the same host in http', 'http://app.example.test'],
    ['another port', 'https://app.example.test:8443'],
    ['a sandboxed page', 'null'],
    ['nobody', null],
  ])('is refused in a POST from %s', async (_case, origin) => {
    const { visit, jar, sent } = browser({});
    jar.set(sessionCookie, credential('a'));
    const client = visit({ origin });

    const results = [
      await client.from('todos').insert({ title: 'one' }),
      await client.storage.from('files').remove(['a.png']),
      await client.auth.signInWithPassword({ email: 'a@example.test', password: 'x' }),
      await client.auth.updateUser({ data: { a: 1 } }),
      await client.auth.signOut(),
      await client.auth.mfa.enroll(),
      await client.auth.getUser(),
    ];

    expect(results.map(({ error }) => error?.code)).toEqual(results.map(() => 'untrusted_origin'));
    expect(sent).toHaveLength(0);
  });
});

describe('concurrent requests', () => {
  it('keep their own session, and none writes over a newer cookie', async () => {
    const reads = 100;
    const { visit, jar, sent, written } = browser(
      {},
      ...Array.from({ length: reads / 2 }, () => ({ status: 200, body: [] })),
      { status: 200, body: signedIn('b') },
      ...Array.from({ length: reads / 2 }, () => ({
        status: 401,
        body: { error: 'invalid_session', message: 'over', reason: 'session_revoked' },
      })),
    );
    jar.set(sessionCookie, credential('a'));
    const old = Array.from({ length: reads }, () => visit({ method: 'GET' }));

    const early = old.slice(0, reads / 2).map((client) => client.from('todos').select());
    await Promise.all(early);
    await visit().auth.signInWithPassword({ email: 'a@example.test', password: 'x' });
    await Promise.all(old.slice(reads / 2).map((client) => client.from('todos').select()));

    expect(jar.get(sessionCookie)).toBe(credential('b'));
    expect(written).toHaveLength(1);
    const bearers = sent.map(({ headers }) => headers['authorization']);
    expect(bearers.filter((bearer) => bearer === `Bearer ${credential('a')}`)).toHaveLength(reads);
  });
});

describe('realtimeTokenResponse', () => {
  const token = { token: 'realtime-only', expires_at: '2027-01-01T00:05:00Z' };

  it('gives the token to the page, in an answer no cache keeps', async () => {
    const { visit, jar } = browser({}, { status: 200, body: token });
    jar.set(sessionCookie, credential('a'));

    const response = await visit().realtimeTokenResponse();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(privateHeaders['Cache-Control']);
    expect(await response.json()).toEqual(token);
  });

  it('answers null to a visitor, without asking Baseveo', async () => {
    const { visit, sent } = browser({});

    const response = await visit().realtimeTokenResponse();

    expect(await response.json()).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['another site', { origin: 'https://evil.example.test' }, 403],
    ['an ended session', {}, 401],
    ['a gateway that does not answer', {}, 503],
  ])('answers an error to %s', async (_case, options, status) => {
    const answers = {
      401: { status: 401, body: { error: 'invalid_session', message: 'over' } },
      503: { networkError: 'refused' },
      403: { status: 200, body: token },
    }[status];
    const { visit, jar } = browser({}, ...(answers === undefined ? [] : [answers]));
    jar.set(sessionCookie, credential('a'));

    const response = await visit(options).realtimeTokenResponse();

    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(credential('a'));
  });
});
