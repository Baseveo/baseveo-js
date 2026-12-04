/**
 * Runs the SDK against a real Baseveo stack (baseveo-infra's Compose file). Needs the `todos`
 * table from baseveo-infra's README and these variables:
 * BASEVEO_URL, BASEVEO_ANON_KEY and BASEVEO_SERVICE_ROLE_KEY.
 */
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createClient, type BaseveoClient } from './index.js';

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
const todo = z.object({ id: z.number(), owner: z.string(), title: z.string() });

async function signedUpClient(): Promise<BaseveoClient> {
  const client = createClient({ url, apiKey: anonKey });
  const { error } = await client.auth.signUp({
    email: `${randomUUID()}@integration.test`,
    password,
  });
  expect(error).toBeNull();
  return client;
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
