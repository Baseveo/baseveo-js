import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createClient } from './client.js';
import { fakeFetch, type FakeAnswer } from './test-support/fake-fetch.js';

function clientWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.baseveo.dev',
    apiKey: 'public-key',
    fetch: server.fetch,
  });
  return { client, server };
}

/** The query string as the service receives it, decoded for readability. */
function sentQuery(server: ReturnType<typeof fakeFetch>, index = 0): string {
  return decodeURIComponent(server.sent[index]?.url.search ?? '');
}

describe('reading rows', () => {
  it('writes columns, filters, order and pagination the way the service reads them', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client
      .from('todos')
      .select('id,title')
      .eq('done', false)
      .gte('id', 10)
      .lt('id', 20)
      .ilike('title', '%milk%')
      .is('due', null)
      .order('id', { ascending: false, nullsFirst: false })
      .order('title')
      .limit(5)
      .offset(10);

    expect(server.sent[0]?.method).toBe('GET');
    expect(server.sent[0]?.url.pathname).toBe('/rest/v1/todos');
    expect(sentQuery(server)).toBe(
      '?select=id,title&done=eq.false&id=gte.10&id=lt.20&title=ilike.%milk%&due=is.null&order=id.desc.nullslast,title.asc&limit=5&offset=10',
    );
  });

  it('returns the rows', async () => {
    const { client } = clientWith({ status: 200, body: [{ id: 1, title: 'milk' }] });

    const { data } = await client.from('todos').select();

    expect(data).toEqual([{ id: 1, title: 'milk' }]);
  });

  it('checks and types rows against a schema', async () => {
    const todo = z.object({ id: z.number(), title: z.string() });
    const { client } = clientWith({ status: 200, body: [{ id: 1, title: 'milk' }] });

    const { data } = await client.from('todos', todo).select('id,title');

    expect(data?.[0]?.title).toBe('milk');
  });

  it('reports rows that do not match the schema instead of returning them', async () => {
    const todo = z.object({ id: z.number(), title: z.string() });
    const { client } = clientWith({ status: 200, body: [{ id: '1', title: 'milk' }] });

    const { data, error } = await client.from('todos', todo).select();

    expect(data).toBeNull();
    expect(error?.code).toBe('invalid_response');
  });

  it('returns the refusal of the service', async () => {
    const { client } = clientWith({
      status: 403,
      body: { error: 'permission_denied', message: 'permission denied for table todos' },
    });

    const { error } = await client.from('todos').select();

    expect(error?.status).toBe(403);
    expect(error?.code).toBe('permission_denied');
  });
});

describe('list and negated filters', () => {
  it('quotes list values that hold a comma', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('todos').select().in('title', ['milk', 'eggs, large', 3]);

    expect(server.sent[0]?.url.searchParams.get('title')).toBe('in.(milk,"eggs, large",3)');
  });

  it('refuses a list value with a double quote without sending anything', async () => {
    const { client, server } = clientWith();

    const { error } = await client.from('todos').select().in('title', ['say "hi"']);

    expect(error?.code).toBe('invalid_query');
    expect(server.sent).toHaveLength(0);
  });

  it('negates comparisons, is and lists', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client
      .from('todos')
      .select()
      .not('done', 'is', true)
      .not('id', 'in', [1, 2])
      .not('title', 'eq', 'milk');

    expect(sentQuery(server)).toBe('?select=*&done=not.is.true&id=not.in.(1,2)&title=not.eq.milk');
  });

  it('encodes values that would break the query string', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('todos').select().eq('title', 'a&b=c');

    expect(server.sent[0]?.url.searchParams.get('title')).toBe('eq.a&b=c');
  });
});

describe('writing rows', () => {
  it('inserts rows with POST and returns them', async () => {
    const { client, server } = clientWith({ status: 201, body: [{ id: 1, title: 'milk' }] });

    const { data } = await client
      .from('todos')
      .insert([{ title: 'milk' }])
      .select('id,title');

    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.body).toEqual([{ title: 'milk' }]);
    expect(sentQuery(server)).toBe('?select=id,title');
    expect(data).toEqual([{ id: 1, title: 'milk' }]);
  });

  it('updates the filtered rows with PATCH', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('todos').update({ done: true }).eq('id', 4);

    expect(server.sent[0]?.method).toBe('PATCH');
    expect(server.sent[0]?.body).toEqual({ done: true });
    expect(sentQuery(server)).toBe('?id=eq.4');
  });

  it('deletes the filtered rows with DELETE and no body', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('todos').delete().eq('id', 4);

    expect(server.sent[0]?.method).toBe('DELETE');
    expect(server.sent[0]?.body).toBeUndefined();
  });

  it('escapes the table name in the path', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('../auth/v1/user').select();

    expect(server.sent[0]?.url.pathname).toBe('/rest/v1/..%2Fauth%2Fv1%2Fuser');
  });
});
