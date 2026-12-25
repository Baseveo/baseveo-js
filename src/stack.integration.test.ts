/**
 * Runs the SDK against a real Baseveo stack (baseveo-infra's Compose file). Needs the `todos`
 * table from baseveo-infra's README and these variables:
 * BASEVEO_URL, BASEVEO_ANON_KEY and BASEVEO_SERVICE_ROLE_KEY. The second-factor and anonymous
 * tests run only on a stack with MFA_ENCRYPTION_KEY and ANONYMOUS_SIGN_IN_ENABLED=true.
 */
import { createHmac, randomUUID } from 'node:crypto';

import { chromium } from 'playwright-core';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  createClient,
  escapeLike,
  FunctionError,
  type BaseveoClient,
  type BroadcastMessage,
  type ChannelStatus,
  type RealtimeChannel,
  type ListPageOptions,
} from './index.js';
import { openNodeSocket } from './test-support/node-socket.js';

function requiredVariable(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set to run the integration tests`);
  }
  return value;
}

const url = requiredVariable('BASEVEO_URL');
const anonKey = requiredVariable('BASEVEO_ANON_KEY');
const serviceRoleKey = requiredVariable('BASEVEO_SERVICE_ROLE_KEY');
const password = 'correct horse battery';
// Only the published v0.10.0 fixture predates the bigint contract in Baseveo/baseveo-rest#17.
const legacyStack = process.env.BASEVEO_TEST_STACK_VERSION === 'v0.10.0';
const todo = z.object({
  id: legacyStack ? z.number().int().positive() : z.string(),
  owner: z.string(),
  title: z.string(),
});

async function signedUpClient(): Promise<BaseveoClient> {
  const client = realtimeClient(anonKey);
  const { error } = await client.auth.signUp({
    email: `${randomUUID()}@integration.test`,
    password,
  });
  expect(error).toBeNull();
  return client;
}

// The functions of .github/e2e/functions, on a stack that runs edge functions.
if (process.env.BASEVEO_TEST_FUNCTIONS) {
  describe('edge functions', () => {
    const rows = z.array(z.object({ owner: z.string(), title: z.string() }));

    it('act as their caller: two accounts see their own rows only', async () => {
      const alice = await signedUpClient();
      const bob = await signedUpClient();

      const hers = await alice.functions.invoke('todos', rows, { body: { titles: ['a', 'b'] } });
      const his = await bob.functions.invoke('todos', rows, { body: { titles: ['c'] } });

      expect(hers.error).toBeNull();
      expect(hers.data?.map((row) => row.title).sort()).toEqual(['a', 'b']);
      expect(his.data?.map((row) => row.title)).toEqual(['c']);
      expect(his.data?.[0]?.owner).toBe((await bob.auth.getSession()).data?.user.id);
    });

    it('refuse a visitor, and say their own errors', async () => {
      const visitor = createClient({ url, apiKey: anonKey });
      const alice = await signedUpClient();

      const refused = await visitor.functions.invoke('todos', { body: { titles: [] } });
      const wrong = await alice.functions.invoke('todos', { body: { titles: [] } });
      const missing = await alice.functions.invoke('missing');

      expect(refused.error).toMatchObject({ status: 401, details: { reason: 'missing_token' } });
      expect(refused.error).not.toBeInstanceOf(FunctionError);
      expect(wrong.error).toBeInstanceOf(FunctionError);
      expect(wrong.error).toMatchObject({ status: 422, code: 'no_title' });
      expect(missing.error).toMatchObject({ status: 404, code: 'function_not_found' });
    });

    it('stream their answer', async () => {
      const visitor = createClient({ url, apiKey: anonKey });

      const { data, error } = await visitor.functions.stream('ticks');
      const start = performance.now();
      const parts: string[] = [];
      for await (const part of data?.body ?? []) {
        parts.push(new TextDecoder().decode(part));
      }

      expect(error).toBeNull();
      expect(parts).toEqual(['data: 1\n\n', 'data: 2\n\n']);
      expect(performance.now() - start).toBeGreaterThan(500);
    });

    it('run in the background, for the eyes of their caller only', async () => {
      const alice = await signedUpClient();
      const bob = await signedUpClient();

      const { data, error } = await alice.functions.enqueue('report', { body: { month: 3 } });
      const id = data?.id ?? '';

      expect(error).toBeNull();
      await vi.waitFor(
        async () => {
          const call = await alice.functions.execution(id);
          expect(call.data).toMatchObject({
            status: 'succeeded',
            response_status: 204,
            version: 1,
          });
        },
        { timeout: 10_000, interval: 200 },
      );
      expect((await bob.functions.execution(id)).error?.status).toBe(404);
      const later = await alice.functions.enqueue('report', { runAt: new Date() });
      expect(later.error?.status).toBeGreaterThanOrEqual(400);
    });
  });
}

// Only the disposable source stack includes Studio and publishes todos to Realtime.
const studio = process.env.BASEVEO_STUDIO_URL;
if (studio) {
  it('delivers private inserts to their owners and shows both rows in Studio', async () => {
    const alice = await signedUpClient();
    const bob = await signedUpClient();
    const first = randomUUID();
    const second = randomUUID();
    const seen: string[] = [];
    const statuses: string[] = [];
    const browser = await chromium.launch({ channel: 'chrome' });
    try {
      bob.realtime.subscribe(
        { table: 'todos', event: 'INSERT' },
        {
          onStatus: ({ status }) => statuses.push(status),
          onChange: ({ record }) => {
            if (record) seen.push(record.title);
          },
        },
        // Only the title: the test reads nothing else, and the key's JSON form belongs to
        // Realtime (Baseveo/baseveo-realtime#19).
        z.object({ title: z.string() }),
      );
      await vi.waitFor(
        () => {
          expect(statuses).toEqual(['subscribed']);
        },
        { timeout: 5000 },
      );

      // Bob's own insert follows Alice's in the WAL. Wait for it before checking
      // isolation so a slow or disconnected subscriber cannot pass the test.
      expect((await alice.from('todos').insert({ title: first })).error).toBeNull();
      expect((await bob.from('todos').insert({ title: second })).error).toBeNull();
      await vi.waitFor(
        () => {
          expect(seen).toEqual([second]);
        },
        { timeout: 5000 },
      );
      expect(statuses).toEqual(['subscribed']);

      const page = await browser.newPage();
      const catalog = page.waitForResponse(
        (response) =>
          response.url() === studio + '/api/meta/v1/schemas/public/tables' && response.ok(),
      );
      await Promise.all([catalog, page.goto(studio + '/tables/public/todos')]);
      for (const title of [first, second]) {
        await page.getByText(title, { exact: true }).waitFor({ state: 'visible' });
      }
    } finally {
      bob.realtime.disconnect();
      await browser.close();
    }
  }, 45000);

  it('edits in Studio only the row of a key beyond 2^53, not its neighbour', async () => {
    // 2^53 and 2^53 + 1: the same JavaScript number, so a key read as a number would edit
    // the wrong row. The payments table comes from .github/e2e/exact-numbers.sql.
    const admin = createClient({ url, apiKey: serviceRoleKey });
    const owner = randomUUID();
    const keys = ['9007199254740992', '9007199254740993'];
    const inserted = await admin
      .from('payments')
      .insert(keys.map((id) => ({ id, owner, amount: '1.00', quantity: 1 })));
    expect(inserted.error).toBeNull();
    const browser = await chromium.launch({ channel: 'chrome' });
    try {
      const page = await browser.newPage();
      await page.goto(studio + '/tables/public/payments');
      const row = page.getByRole('row').filter({ hasText: '9007199254740993' });
      await row.getByRole('button', { name: 'Edit' }).click();
      await page.getByLabel(/^amount/).fill('19.90');
      await page.getByRole('button', { name: 'Keep changes' }).click();
      const pending = page.getByRole('group', { name: 'Unsaved changes' });
      await pending.getByRole('button', { name: 'Save changes' }).click();
      await pending.waitFor({ state: 'hidden' });

      const { data } = await admin
        .from('payments')
        .select('id,amount,quantity')
        .in('id', keys)
        .order('id');
      expect(data).toEqual([
        { id: '9007199254740992', amount: '1.00', quantity: 1 },
        { id: '9007199254740993', amount: '19.90', quantity: 1 },
      ]);
    } finally {
      await browser.close();
    }
  }, 45000);
}

describe('the SDK against a running stack', () => {
  let alice: BaseveoClient;
  let bob: BaseveoClient;
  // Unique per run, so earlier runs' rows do not change what this one sees.
  const title = `milk ${randomUUID()}`;

  beforeAll(async () => {
    alice = await signedUpClient();
    bob = await signedUpClient();
  });

  it("writes and reads a user's own rows", async () => {
    const inserted = await alice.from('todos', todo).insert({ title }).select('id,owner,title');
    const read = await alice.from('todos', todo).select('id,owner,title').eq('title', title);

    expect(inserted.error).toBeNull();
    expect(read.data).toEqual(inserted.data);
  });

  it("hides a user's rows from other users", async () => {
    const { data } = await bob.from('todos').select().eq('title', title);

    expect(data).toEqual([]);
  });

  it('counts, combines filters and reads single rows', async () => {
    const other = `eggs ${randomUUID()}`;
    expect(
      (await alice.from('todos').insert({ title: other }, { returning: 'minimal' })).error,
    ).toBeNull();

    const counted = await alice
      .from('todos')
      .select('title', { count: 'exact' })
      .or(`title.eq."${title}",title.eq."${other}"`)
      .range(0, 0);
    const single = await alice.from('todos').select('title').eq('title', other).single();
    const missing = await alice.from('todos').select().eq('title', 'nothing').maybeSingle();
    const several = await alice.from('todos').select().in('title', [title, other]).single();

    expect(counted.data).toHaveLength(1);
    expect(counted.count).toBe(2);
    expect(single.data).toEqual({ title: other });
    expect(missing).toEqual({ data: null, error: null, count: null });
    expect(several.error?.details.reason).toBe('multiple_rows');
  });

  it('matches quotes, stars, percents and backslashes as they are', async () => {
    const marker = randomUUID();
    const special = `${marker} say "hi", 100% a*b\\c`;
    const similar = `${marker} say "hi", 1000 a-b\\c`;
    expect(
      (await alice.from('todos').insert([{ title: special }, { title: similar }])).error,
    ).toBeNull();

    const listed = await alice.from('todos').select('title').in('title', [special]);
    const matched = await alice
      .from('todos')
      .select('title')
      .like('title', `${marker}*${escapeLike('100% a*b\\c')}`);
    const anyOf = await alice
      .from('todos')
      .select('title')
      .ilikeAnyOf('title', [`${marker}*${escapeLike('A*B\\')}*`]);

    expect(listed.data).toEqual([{ title: special }]);
    expect(matched.data).toEqual([{ title: special }]);
    expect(anyOf.data).toEqual([{ title: special }]);
  });

  it('filters with patterns, regular expressions and full-text search', async () => {
    const marker = randomUUID().replaceAll('-', '');
    const titles = [`oat milk ${marker}`, `rice ${marker}`];
    expect(
      (await alice.from('todos').insert(titles.map((text) => ({ title: text })))).error,
    ).toBeNull();

    const anyOf = await alice
      .from('todos')
      .select('title')
      .ilikeAnyOf('title', [`*MILK ${marker}`, `nothing`]);
    const regex = await alice.from('todos').select('title').regexMatch('title', `^rice ${marker}$`);
    const search = await alice
      .from('todos')
      .select('title')
      .textSearch('title', `oat ${marker}`, { type: 'plain', config: 'english' });
    const cast = await alice
      .from('todos')
      .select('id::text')
      .eq('title', `rice ${marker}`)
      .single();
    const otherSchema = await alice.schema('not_exposed').from('todos').select();

    expect(anyOf.data).toEqual([{ title: titles[0] }]);
    expect(regex.data).toEqual([{ title: titles[1] }]);
    expect(search.data).toEqual([{ title: titles[0] }]);
    expect(typeof cast.data?.id).toBe('string');
    expect(otherSchema.error?.details.reason).toBe('unknown_schema');
  });

  it('refuses the table to anonymous callers', async () => {
    const anonymous = createClient({ url, apiKey: anonKey });

    const { error } = await anonymous.from('todos').select();

    expect(error?.status).toBe(403);
  });

  it('shows every row to the service role', async () => {
    const service = createClient({ url, apiKey: serviceRoleKey });

    const { data } = await service.from('todos').select('title').eq('title', title);

    expect(data).toEqual([{ title }]);
  });

  it('keeps working after the session is renewed', async () => {
    const renewed = await alice.auth.refreshSession();
    const user = await alice.auth.getUser();

    expect(renewed.error).toBeNull();
    expect(user.data?.id).toBe(renewed.data?.user.id);
  });

  it('updates and deletes filtered rows', async () => {
    const updated = await alice
      .from('todos')
      .update({ title: `${title} done` })
      .eq('title', title);
    const deleted = await alice.from('todos').delete().eq('title', `${title} done`);

    expect(updated.data).toHaveLength(1);
    expect(deleted.data).toHaveLength(1);
  });

  it('forgets the session on sign-out', async () => {
    const { error } = await alice.auth.signOut();

    expect(error).toBeNull();
    expect((await alice.auth.getSession()).data).toBeNull();
  });
});

describe('accounts against a running stack', () => {
  const service = createClient({ url, apiKey: serviceRoleKey });

  async function signUpWith(data: Record<string, unknown>) {
    const email = `${randomUUID()}@integration.test`;
    const client = createClient({ url, apiKey: anonKey });
    const { data: session, error } = await client.auth.signUp({ email, password, data });
    expect(error).toBeNull();
    return { client, email, id: session?.user.id ?? '' };
  }

  it('keeps sign-up data and merges updates into it', async () => {
    const { client } = await signUpWith({ name: 'Carol', lang: 'fr' });

    const updated = await client.auth.updateUser({ data: { lang: null, theme: 'dark' } });

    expect(updated.error).toBeNull();
    expect(updated.data?.user_metadata).toEqual({ name: 'Carol', theme: 'dark' });
    expect(updated.data?.app_metadata).toEqual({ provider: 'email', providers: ['email'] });
  });

  it('carries app_metadata set by the service role into the renewed session', async () => {
    const { client, id } = await signUpWith({});
    const set = await service.auth.admin.updateUserById(id, { appMetadata: { plan: 'pro' } });

    const renewed = await client.auth.refreshSession();

    expect(set.error).toBeNull();
    expect(renewed.data?.user.app_metadata).toMatchObject({ plan: 'pro' });
  });

  it('tells which ways to sign in are open', async () => {
    const { data } = await createClient({ url, apiKey: anonKey }).auth.getSettings();

    expect(data?.providers).toContain('email');
  });

  it('refuses an email change when the server sends no email', async () => {
    const { client } = await signUpWith({});

    const { error } = await client.auth.updateUser({ email: `${randomUUID()}@integration.test` });

    expect(error?.code).toBe('email_disabled');
  });

  it('ends the other sessions and keeps this one', async () => {
    const { client, email } = await signUpWith({});
    const other = createClient({ url, apiKey: anonKey });
    expect((await other.auth.signInWithPassword({ email, password })).error).toBeNull();

    const { error } = await client.auth.signOut({ scope: 'others' });

    expect(error).toBeNull();
    expect((await client.auth.refreshSession()).error).toBeNull();
    expect((await other.auth.refreshSession()).error?.code).toBe('invalid_grant');
  });

  it('refuses a banned user until the ban is lifted', async () => {
    const { email, id } = await signUpWith({});
    const signIn = () =>
      createClient({ url, apiKey: anonKey }).auth.signInWithPassword({ email, password });

    await service.auth.admin.updateUserById(id, { banDuration: '1h' });
    const banned = await signIn();
    await service.auth.admin.updateUserById(id, { banDuration: 'none' });
    const lifted = await signIn();

    expect(banned.error?.code).toBe('user_banned');
    expect(lifted.error).toBeNull();
  });

  it('keeps a softly deleted account for the administrator only', async () => {
    const { email, id } = await signUpWith({});

    const deleted = await service.auth.admin.deleteUser(id, { soft: true });
    const kept = await service.auth.admin.getUserById(id);
    const listed = await service.auth.admin.listUsers({ email });

    expect(deleted.error).toBeNull();
    expect(kept.data?.deleted_at).not.toBeNull();
    expect(kept.data?.email).toBe(`${id}@deleted.invalid`);
    expect(listed.data).toEqual({ users: [], total: 0 });
    expect((await service.auth.admin.deleteUser(id)).error).toBeNull();
  });
});

describe('storage against a running stack', () => {
  const service = createClient({ url, apiKey: serviceRoleKey });
  // Unique per run, since buckets outlive the test when an assertion fails before cleanup.
  const bucket = `sdk-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    const { error } = await service.storage.createBucket(bucket, { public: true });
    expect(error).toBeNull();
  });

  it('uploads, downloads and lists a file', async () => {
    const uploaded = await service.storage
      .from(bucket)
      .upload('docs/hello.txt', 'bonjour', { contentType: 'text/plain' });
    const downloaded = await service.storage.from(bucket).download('docs/hello.txt');
    const listed = await service.storage.from(bucket).list({ prefix: 'docs/' });

    expect(uploaded.data?.size).toBe(7);
    expect(await downloaded.data?.text()).toBe('bonjour');
    expect(listed.data?.map((object) => object.name)).toEqual(['docs/hello.txt']);
  });

  it('searches and sorts files page by page', async () => {
    const files = service.storage.from(bucket);
    const contents = {
      'pages/a.txt': '333',
      'pages/Été.txt': '1',
      'pages/été 100%.txt': '22',
      'pages/ete.txt': '4444',
      'pages/sub/ÉTÉ.txt': '22',
    };
    for (const [path, body] of Object.entries(contents)) {
      expect((await files.upload(path, body)).error).toBeNull();
    }
    const read = async (options: ListPageOptions) => {
      const names: string[] = [];
      let after: string | null = null;
      do {
        const { data, error } = await files.listPage({ prefix: 'pages/', ...options, after });
        expect(error).toBeNull();
        names.push(...(data?.objects ?? []).map((object) => object.name));
        after = data?.next_after ?? null;
      } while (after !== null);
      return names;
    };

    const bySize = await read({ sort: 'size', order: 'desc', limit: 1 });
    const found = await read({ search: 'été', sort: 'size', limit: 2 });
    const literal = await read({ search: '0%' });
    const byName = await read({ limit: 2 });
    const plain = await files.list({ prefix: 'pages/' });
    const refused = await files.listPage({ after: 'wrong' });

    // The two files of 2 bytes go by name, whose order is the database's.
    const twins = byName.filter((name) => contents[name as keyof typeof contents] === '22');
    expect(twins).toHaveLength(2);
    expect(bySize).toEqual([
      'pages/ete.txt',
      'pages/a.txt',
      ...[...twins].reverse(),
      'pages/Été.txt',
    ]);
    expect(found).toEqual(['pages/Été.txt', ...twins]);
    expect(literal).toEqual(['pages/été 100%.txt']);
    expect(byName).toEqual(plain.data?.map((object) => object.name));
    expect(refused.error?.details).toMatchObject({ reason: 'invalid_cursor' });
  });

  it('serves files of a public bucket from their public URL without a key', async () => {
    const { data: publicUrl } = service.storage.from(bucket).getPublicUrl('docs/hello.txt');

    const response = await fetch(publicUrl ?? '');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('bonjour');
  });

  it('refuses uploads from anonymous callers without a policy', async () => {
    const anonymous = createClient({ url, apiKey: anonKey });

    const { error } = await anonymous.storage.from(bucket).upload('intruder.txt', 'x');

    expect(error?.status).toBe(403);
  });

  it('serves a signed URL without a key until the file is replaced', async () => {
    const files = service.storage.from(bucket);
    const { data: signed } = await files.createSignedUrl('docs/hello.txt', 60);

    const before = await fetch(signed?.signedUrl ?? '');
    await files.upload('docs/hello.txt', 'salut', { contentType: 'text/plain', upsert: true });
    const after = await fetch(signed?.signedUrl ?? '');

    expect(await before.text()).toBe('bonjour');
    expect(after.status).toBe(404);
  });

  it('lets anyone holding a signed upload URL send the file once', async () => {
    const { data: signed } = await service.storage
      .from(bucket)
      .createSignedUploadUrl('uploads/from-browser.txt');

    const first = await fetch(signed?.signedUrl ?? '', { method: 'PUT', body: 'hi' });
    const second = await fetch(signed?.signedUrl ?? '', { method: 'PUT', body: 'again' });

    expect(first.status).toBe(201);
    expect(second.status).toBe(400);
  });

  it('keeps the metadata of a file and moves, copies and deletes files in batches', async () => {
    const files = service.storage.from(bucket);
    await files.upload('a.txt', 'a', { metadata: { auteur: 'Zoé' } });

    const moved = await files.move('a.txt', 'b.txt');
    const copied = await files.copy('b.txt', 'c.txt');
    const info = await files.info('c.txt');
    const removed = await files.remove(['b.txt', 'c.txt', 'missing.txt']);

    expect(moved.data?.name).toBe('b.txt');
    expect(copied.error).toBeNull();
    expect(info.data?.user_metadata).toEqual({ auteur: 'Zoé' });
    expect(removed.data?.map((object) => object.name).sort()).toEqual(['b.txt', 'c.txt']);
  });

  it("refuses what the bucket's limits do not allow", async () => {
    await service.storage.updateBucket(bucket, {
      fileSizeLimit: 4,
      allowedMimeTypes: ['text/plain'],
    });
    const files = service.storage.from(bucket);

    const tooLarge = await files.upload('big.txt', '12345', { contentType: 'text/plain' });
    const wrongType = await files.upload('page.html', '<p>', { contentType: 'text/html' });
    const lifted = await service.storage.updateBucket(bucket, {
      fileSizeLimit: null,
      allowedMimeTypes: null,
    });

    expect(tooLarge.error?.code).toBe('file_too_large');
    expect(wrongType.error?.details.reason).toBe('content_type_not_allowed');
    expect(lifted.data?.file_size_limit).toBeNull();
  });

  it('empties the bucket, then deletes it', async () => {
    const emptied = await service.storage.emptyBucket(bucket);
    const deleted = await service.storage.deleteBucket(bucket);

    expect(emptied.data?.deleted).toBeGreaterThan(0);
    expect(deleted.error).toBeNull();
  });
});

/** Joins channel and returns the first news about it: joined, or why not. */
function firstStatus(channel: RealtimeChannel): Promise<ChannelStatus> {
  return new Promise((resolve) => {
    channel.subscribe(resolve);
  });
}

/**
 * A client whose realtime connection sends the API key in a header: outside a browser, the SDK
 * refuses to put it in the URL.
 */
function realtimeClient(apiKey: string): BaseveoClient {
  return createClient({ url, apiKey, openSocket: openNodeSocket });
}

describe('channels against a running stack', () => {
  it('relays broadcasts and presence between two clients', async () => {
    const topic = `room:${randomUUID()}`;
    const first = realtimeClient(anonKey);
    const second = realtimeClient(anonKey);
    const received: BroadcastMessage[] = [];
    const sender = first.realtime.channel(topic, { ack: true, presenceKey: 'first' });
    const receiver = second.realtime
      .channel(topic)
      .on('broadcast', { event: 'typing' }, (message) => received.push(message));
    await firstStatus(receiver);
    await firstStatus(sender);

    const tracked = await sender.track({ status: 'online' });
    const sent = await sender.send({ event: 'typing', payload: { who: 'first' } });

    expect(tracked.error).toBeNull();
    expect(sent.error).toBeNull();
    await vi.waitFor(() => {
      expect(received).toEqual([{ event: 'typing', payload: { who: 'first' } }]);
      expect(receiver.presenceState().first?.[0]?.payload).toEqual({ status: 'online' });
    });
    first.realtime.disconnect();
    second.realtime.disconnect();
  });

  it('keeps a private channel without a policy closed, except to service_role', async () => {
    const topic = `private:${randomUUID()}`;
    const anonymous = realtimeClient(anonKey);
    const service = realtimeClient(serviceRoleKey);

    const refused = await firstStatus(anonymous.realtime.channel(topic, { private: true }));
    const accepted = await firstStatus(service.realtime.channel(topic, { private: true }));

    expect(refused.status === 'closed' && refused.error.details.reason).toBe(
      'channel_access_denied',
    );
    expect(accepted).toEqual({ status: 'joined' });
    service.realtime.disconnect();
  });
});

/** Decodes an unpadded base32 secret, as the auth service gives it. */
function base32Bytes(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  }
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((byte) => parseInt(byte, 2)));
}

/** The code an authenticator app would show now, as RFC 6238 computes it. */
function currentTOTPCode(secret: string): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', base32Bytes(secret)).update(counter).digest();
  const offset = (digest.at(-1) ?? 0) & 15;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

// These need MFA_ENCRYPTION_KEY and ANONYMOUS_SIGN_IN_ENABLED=true on the stack: a test whose
// feature is off is skipped rather than failed, since both are off by default.
describe('second factors and anonymous users against a running stack', () => {
  let mfaEnabled = false;
  let anonymousSignInEnabled = false;

  beforeAll(async () => {
    const { data } = await createClient({ url, apiKey: anonKey }).auth.getSettings();
    mfaEnabled = data?.mfa_enabled ?? false;
    anonymousSignInEnabled = data?.anonymous_sign_in_enabled ?? false;
  });

  it('raises the session to aal2 with a TOTP code', async (context) => {
    context.skip(!mfaEnabled, 'MFA_ENCRYPTION_KEY is not set on the stack');
    const client = await signedUpClient();
    const enrolment = await client.auth.mfa.enroll({ friendlyName: 'Phone' });
    const factorId = enrolment.data?.id ?? '';

    const verified = await client.auth.mfa.challengeAndVerify({
      factorId,
      code: currentTOTPCode(enrolment.data?.totp.secret ?? ''),
    });

    expect(verified.error).toBeNull();
    expect((await client.auth.mfa.getAuthenticatorAssuranceLevel()).data).toMatchObject({
      currentLevel: 'aal2',
      nextLevel: 'aal2',
    });
    expect((await client.auth.mfa.listFactors()).data?.totp.map((factor) => factor.id)).toEqual([
      factorId,
    ]);
  });

  it('refuses a wrong code and keeps the session at aal1', async (context) => {
    context.skip(!mfaEnabled, 'MFA_ENCRYPTION_KEY is not set on the stack');
    const client = await signedUpClient();
    const enrolment = await client.auth.mfa.enroll();
    const rightCode = currentTOTPCode(enrolment.data?.totp.secret ?? '');

    const { error } = await client.auth.mfa.challengeAndVerify({
      factorId: enrolment.data?.id ?? '',
      code: rightCode === '000000' ? '111111' : '000000',
    });

    expect(error?.details.reason).toBe('invalid_code');
    expect((await client.auth.mfa.getAuthenticatorAssuranceLevel()).data?.currentLevel).toBe(
      'aal1',
    );
  });

  it('opens a session for an anonymous user', async (context) => {
    context.skip(!anonymousSignInEnabled, 'ANONYMOUS_SIGN_IN_ENABLED is not true on the stack');
    const client = createClient({ url, apiKey: anonKey });

    const { data, error } = await client.auth.signInAnonymously({ data: { cart: 3 } });

    expect(error).toBeNull();
    expect(data?.user).toMatchObject({ is_anonymous: true, email: null });
    expect(data?.user.user_metadata).toEqual({ cart: 3 });
  });

  it('lists anonymous users to the service role', async (context) => {
    context.skip(!anonymousSignInEnabled, 'ANONYMOUS_SIGN_IN_ENABLED is not true on the stack');
    const signedIn = await createClient({ url, apiKey: anonKey }).auth.signInAnonymously();
    const service = createClient({ url, apiKey: serviceRoleKey });

    const { data } = await service.auth.admin.listUsers({ anonymous: true, perPage: 1000 });

    expect(data?.users.map((user) => user.id)).toContain(signedIn.data?.user.id);
  });
});
