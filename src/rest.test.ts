import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createClient } from './client.js';
import { fakeFetch, type FakeAnswer } from './test-support/fake-fetch.js';

function clientWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.example.test',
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

  it('escapes the quotes of a list value, and its backslashes once quoted', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client
      .from('todos')
      .select()
      .in('title', ['say "hi"', 'C:\\, D:\\', 'a\\b'])
      .not('note', 'in', ['"']);

    const sent = server.sent[0]?.url.searchParams;
    expect(sent?.get('title')).toBe('in.("say \\"hi\\"","C:\\\\, D:\\\\",a\\b)');
    expect(sent?.get('note')).toBe('not.in.("\\"")');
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

describe('combining filters and reading relations', () => {
  it('writes or groups and the parameters of an embedded relation', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client
      .from('posts')
      .select('title,comments(body)')
      .or('id.lt.3,and(title.eq.a,id.gt.8)')
      .eq('comments.approved', true)
      .or('body.ilike.*nice*,id.eq.1', { referencedTable: 'comments' })
      .order('id', { ascending: false, referencedTable: 'comments' })
      .range(0, 4, { referencedTable: 'comments' });

    expect(sentQuery(server)).toBe(
      '?select=title,comments(body)&or=(id.lt.3,and(title.eq.a,id.gt.8))&comments.approved=eq.true' +
        '&comments.or=(body.ilike.*nice*,id.eq.1)&comments.order=id.desc&comments.offset=0&comments.limit=5',
    );
  });

  it('turns a range into offset and limit', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('todos').select().range(20, 29);

    expect(sentQuery(server)).toBe('?select=*&offset=20&limit=10');
  });
});

describe('counting rows', () => {
  it('asks for a count and reads it from Content-Range', async () => {
    const { client, server } = clientWith({
      status: 200,
      body: [{ id: 1 }],
      headers: { 'Content-Range': '0-0/134' },
    });

    const { data, count } = await client.from('todos').select('id', { count: 'exact' }).limit(1);

    expect(server.sent[0]?.headers.prefer).toBe('count=exact');
    expect(data).toEqual([{ id: 1 }]);
    expect(count).toBe(134);
  });

  it('gives no count when none was asked for', async () => {
    const { client } = clientWith({ status: 200, body: [], headers: { 'Content-Range': '*/*' } });

    const { count } = await client.from('todos').select();

    expect(count).toBeNull();
  });
});

describe('single rows', () => {
  it('asks for an object and returns it', async () => {
    const { client, server } = clientWith({ status: 200, body: { id: 1 } });

    const { data } = await client.from('todos').select().eq('id', 1).single();

    expect(server.sent[0]?.headers.accept).toBe('application/vnd.baseveo.object+json');
    expect(data).toEqual({ id: 1 });
  });

  it('reports a missing row to single', async () => {
    const { client } = clientWith({
      status: 404,
      body: { error: 'not_found', reason: 'no_rows', message: 'no row matches the request' },
    });

    const { error } = await client.from('todos').select().eq('id', 9).single();

    expect(error?.details.reason).toBe('no_rows');
  });

  it('turns a missing row into null for maybeSingle', async () => {
    const { client } = clientWith({
      status: 404,
      body: { error: 'not_found', reason: 'no_rows', message: 'no row matches the request' },
    });

    const result = await client.from('todos').select().eq('id', 9).maybeSingle();

    expect(result).toEqual({ data: null, error: null, count: null });
  });

  it('keeps other errors for maybeSingle', async () => {
    const { client } = clientWith({
      status: 406,
      body: {
        error: 'not_acceptable',
        reason: 'multiple_rows',
        message: 'several rows match the request',
      },
    });

    const { error } = await client.from('todos').select().maybeSingle();

    expect(error?.details.reason).toBe('multiple_rows');
  });
});

describe('upserts and minimal writes', () => {
  it('upserts on chosen columns', async () => {
    const { client, server } = clientWith({ status: 201, body: [] });

    await client
      .from('members')
      .upsert({ email: 'a@example.com', name: 'A' }, { onConflict: 'email' });

    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.headers.prefer).toBe('resolution=merge-duplicates');
    expect(sentQuery(server)).toBe('?on_conflict=email');
  });

  it('ignores existing rows and asks for nothing back', async () => {
    const { client, server } = clientWith({ status: 201 });

    const { data } = await client
      .from('members')
      .upsert([{ email: 'a@example.com' }], { ignoreDuplicates: true, returning: 'minimal' });

    expect(server.sent[0]?.headers.prefer).toBe('resolution=ignore-duplicates, return=minimal');
    expect(data).toEqual([]);
  });

  it('deletes without reading the rows back', async () => {
    const { client, server } = clientWith({ status: 204 });

    const { data, error } = await client.from('todos').delete({ returning: 'minimal' }).eq('id', 1);

    expect(server.sent[0]?.headers.prefer).toBe('return=minimal');
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});

describe('replacing a row', () => {
  it('sends the whole row with PUT, named by its key', async () => {
    const { client, server } = clientWith({ status: 200, body: [{ key: 'theme', value: 'dark' }] });

    const { data } = await client
      .from('settings')
      .replace({ key: 'theme', value: 'dark' })
      .eq('key', 'theme');

    expect(server.sent[0]?.method).toBe('PUT');
    expect(server.sent[0]?.body).toEqual({ key: 'theme', value: 'dark' });
    expect(sentQuery(server)).toBe('?key=eq.theme');
    expect(data).toEqual([{ key: 'theme', value: 'dark' }]);
  });
});
