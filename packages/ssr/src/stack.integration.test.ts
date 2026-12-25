/**
 * Runs the example application against a real Baseveo stack, as two instances that share
 * nothing. Needs the `todos` table of `.github/integration/todos.sql`, published to realtime
 * (`.github/e2e/realtime.sql`), and these variables: BASEVEO_URL, BASEVEO_ANON_KEY,
 * BASEVEO_SERVICE_ROLE_KEY, BASEVEO_APPLICATION_KEY and BASEVEO_OTHER_APPLICATION_KEY, the keys
 * of two applications in SSR_APPLICATION_KEYS.
 */
import { randomUUID } from 'node:crypto';

import { createClient, type SubscriptionStatus } from '@baseveo/baseveo-js';
import { expect, it, vi } from 'vitest';

import { openNodeSocket } from '../../../src/test-support/node-socket.js';
import { createApplication, type Handle } from '../example/src/app.js';

function requiredVariable(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set to run the integration tests`);
  }
  return value;
}

const origin = 'https://app.example.test';
const sessionCookie = '__Host-baseveo-session';
const settings = {
  url: requiredVariable('BASEVEO_URL'),
  apiKey: requiredVariable('BASEVEO_ANON_KEY'),
  applicationKey: requiredVariable('BASEVEO_APPLICATION_KEY'),
  trustedOrigins: [origin],
};
const instances = [createApplication(settings, origin), createApplication(settings, origin)];
const otherApplication = createApplication(
  { ...settings, applicationKey: requiredVariable('BASEVEO_OTHER_APPLICATION_KEY') },
  origin,
);
const password = 'correct horse battery staple';

/** A browser: its cookies, and requests that reach each instance in turn. */
class Browser {
  readonly cookies = new Map<string, string>();
  #requests = 0;

  async send(
    method: string,
    path: string,
    form?: Record<string, string>,
    options: { origin?: string; to?: Handle } = {},
  ): Promise<{ status: number; location: string | null; body: string }> {
    this.#requests += 1;
    const handle = options.to ?? instances[this.#requests % instances.length] ?? otherApplication;
    const headers = new Headers({
      Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    });
    if (method !== 'GET') {
      headers.set('Origin', options.origin ?? origin);
    }
    const response = await handle(
      new Request(origin + path, {
        method,
        headers,
        ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
      }),
      '203.0.113.7',
    );
    for (const cookie of response.headers.getSetCookie()) {
      const [, name = '', value = ''] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      if (cookie.includes('Max-Age=0')) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    const body = await response.text();
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(body).not.toMatch(/bvs_|eyJ.*refresh/);
    expect(body).not.toContain(settings.applicationKey);
    return { status: response.status, location: response.headers.get('Location'), body };
  }

  get session(): string | undefined {
    return this.cookies.get(sessionCookie);
  }
}

async function signedUp(): Promise<{ browser: Browser; email: string }> {
  const browser = new Browser();
  const email = `${randomUUID()}@ssr.test`;
  const { status, body } = await browser.send('POST', '/sign-up', { email, password });
  expect(body).toBe('');
  expect(status).toBe(303);
  return { browser, email };
}

it('keeps two users apart on the same instances', async () => {
  const people = await Promise.all([signedUp(), signedUp()]);
  for (const { browser, email } of people) {
    const added = await browser.send('POST', '/todos', { title: `of ${email}` });
    expect(added.status).toBe(303);
  }

  const pages = await Promise.all(
    Array.from({ length: 100 }, async (_, index) => {
      const mine = people[index % 2];
      const theirs = people[(index + 1) % 2];
      const { body } = (await mine?.browser.send('GET', '/')) ?? { body: '' };
      return { body, mine: mine?.email ?? '', theirs: theirs?.email ?? '' };
    }),
  );

  for (const { body, mine, theirs } of pages) {
    expect(body).toContain(`of ${mine}`);
    expect(body).not.toContain(theirs);
  }
});

it('keeps the session through reloads without ever writing the cookie again', async () => {
  const { browser, email } = await signedUp();
  const { session } = browser;

  for (let reload = 0; reload < 4; reload += 1) {
    expect((await browser.send('GET', '/')).body).toContain(email);
  }

  expect(browser.session).toBe(session);
});

it('ends the session everywhere at sign-out, for a copy of the cookie too', async () => {
  const { browser } = await signedUp();
  const copy = new Browser();
  copy.cookies.set(sessionCookie, browser.session ?? '');

  expect((await browser.send('POST', '/sign-out')).status).toBe(303);

  expect(browser.session).toBeUndefined();
  expect((await copy.send('GET', '/')).body).toContain('Sign in');
  expect((await copy.send('POST', '/todos', { title: 'late' })).body).toContain('invalid_session');
  expect(copy.session).toBeDefined();
  expect((await copy.send('POST', '/sign-out')).status).toBe(303);
  expect(copy.session).toBeUndefined();
});

it('refuses the session of another application, a forged cookie and another origin', async () => {
  const { browser } = await signedUp();
  const forged = new Browser();
  forged.cookies.set(sessionCookie, `bvs_${'A'.repeat(43)}`);

  const elsewhere = await browser.send('POST', '/todos', { title: 'x' }, { to: otherApplication });
  const guessed = await forged.send('POST', '/todos', { title: 'x' });
  const crossSite = await browser.send(
    'POST',
    '/todos',
    { title: 'x' },
    { origin: 'https://evil.test' },
  );

  expect(elsewhere.body).toContain('invalid_session');
  expect(guessed.body).toContain('invalid_session');
  expect([crossSite.status, crossSite.body]).toEqual([
    403,
    expect.stringContaining('untrusted_origin'),
  ]);
});

it('replaces the session with the password, and stops the old one', async () => {
  const { browser, email } = await signedUp();
  const thief = new Browser();
  thief.cookies.set(sessionCookie, browser.session ?? '');

  const changed = await browser.send('POST', '/password', {
    password: `${password} 2`,
    current_password: password,
  });

  expect(changed.status).toBe(303);
  expect(browser.session).not.toBe(thief.session);
  expect((await browser.send('GET', '/')).body).toContain(email);
  expect((await thief.send('GET', '/')).body).toContain('Sign in');
});

it('uses an email link only once its button is pressed', async () => {
  const { email } = await signedUp();
  const admin = createClient({
    ...settings,
    apiKey: requiredVariable('BASEVEO_SERVICE_ROLE_KEY'),
  }).auth.admin;
  const link = await admin.generateLink({ type: 'magiclink', email });
  const query = new URL(link.data?.action_link ?? '').search;
  const browser = new Browser();

  const opened = await browser.send('GET', `/auth/confirm${query}`);
  const session = browser.session;
  const token = new URLSearchParams(query).get('token') ?? '';
  const pressed = await browser.send('POST', '/auth/confirm', { type: 'magiclink', token });

  expect(opened.body).toContain('Continue');
  expect(session).toBeUndefined();
  expect(pressed.status).toBe(303);
  expect((await browser.send('GET', '/')).body).toContain(email);
});

it('refuses an OAuth return that this browser did not start', async () => {
  const browser = new Browser();

  const { status, body } = await browser.send('GET', '/auth/callback?code=of-someone-else');

  expect([status, body]).toEqual([400, expect.stringContaining('missing_oauth_attempt')]);
});

it('gives the page live changes of its own rows, until sign-out', async () => {
  const alice = await signedUp();
  const bob = await signedUp();
  const seen: unknown[] = [];
  const statuses: SubscriptionStatus[] = [];
  const page = createClient({
    url: settings.url,
    apiKey: settings.apiKey,
    realtimeTokenUrl: '/realtime-token',
    openSocket: openNodeSocket,
    fetch: async (path, init) => {
      const { status, body } = await alice.browser.send(init.method ?? 'GET', path);
      return new Response(body, { status });
    },
  });
  page.realtime.subscribe(
    { table: 'todos', event: 'INSERT' },
    {
      onChange: ({ record }) => seen.push(record?.['title']),
      onStatus: (status) => statuses.push(status),
    },
  );
  try {
    await vi.waitFor(() => {
      expect(statuses).toContainEqual({ status: 'subscribed' });
    }, 10_000);

    await bob.browser.send('POST', '/todos', { title: 'of bob' });
    await alice.browser.send('POST', '/todos', { title: 'of alice' });
    await vi.waitFor(() => {
      expect(seen).toEqual(['of alice']);
    }, 10_000);

    // Another browser of Alice ends the session: this page still has its cookie.
    const elsewhere = new Browser();
    elsewhere.cookies.set(sessionCookie, alice.browser.session ?? '');
    await elsewhere.send('POST', '/sign-out');
    await vi.waitFor(() => {
      const last = statuses.at(-1);
      expect(last?.status === 'error' && last.error.code).toBe('invalid_session');
    }, 10_000);
  } finally {
    page.realtime.disconnect();
  }
}, 40_000);
