import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createClient } from './client.js';
import { escapeLike } from './rest.js';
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

/** The query string as the service receives it, decoded for readability: + stands for a space. */
function sentQuery(server: ReturnType<typeof fakeFetch>, index = 0): string {
  return decodeURIComponent((server.sent[index]?.url.search ?? '').replaceAll('+', ' '));
}

describe('advanced filters', () => {
  it.each([
    [
      'contains an array',
      (query: Query) => query.contains('tags', ['cat', 'big dog']),
      'tags=cs.{cat,"big dog"}',
    ],
    [
      'contains a JSON document',
      (query: Query) => query.contains('data', { a: 1 }),
      'data=cs.{"a":1}',
    ],
    [
      'contained by a range',
      (query: Query) => query.containedBy('period', '[1,5)'),
      'period=cd.[1,5)',
    ],
    ['overlaps', (query: Query) => query.overlaps('tags', ['a', null]), 'tags=ov.{a,NULL}'],
    [
      'strictly after a range',
      (query: Query) => query.rangeGt('period', '[1,5)'),
      'period=sr.[1,5)',
    ],
    [
      'not left of a range',
      (query: Query) => query.rangeGte('period', '[1,5)'),
      'period=nxl.[1,5)',
    ],
    [
      'strictly before a range',
      (query: Query) => query.rangeLt('period', '[1,5)'),
      'period=sl.[1,5)',
    ],
    [
      'not right of a range',
      (query: Query) => query.rangeLte('period', '[1,5)'),
      'period=nxr.[1,5)',
    ],
    [
      'adjacent to a range',
      (query: Query) => query.rangeAdjacent('period', '[5,9)'),
      'period=adj.[5,9)',
    ],
    [
      'regular expression',
      (query: Query) => query.regexMatch('title', '^milk'),
      'title=match.^milk',
    ],
    [
      'case-insensitive regular expression',
      (query: Query) => query.regexIMatch('title', 'milk$'),
      'title=imatch.milk$',
    ],
    ['distinct from', (query: Query) => query.isDistinct('priority', 3), 'priority=isdistinct.3'],
    ['full text', (query: Query) => query.textSearch('body', 'cat & dog'), 'body=fts.cat & dog'],
    [
      'web search with a configuration',
      (query: Query) =>
        query.textSearch('body', 'chat noir', { type: 'websearch', config: 'french' }),
      'body=wfts(french).chat noir',
    ],
    [
      'like any',
      (query: Query) => query.likeAnyOf('title', ['a*', 'b*']),
      'title=like(any).{a*,b*}',
    ],
    [
      'ilike all',
      (query: Query) => query.ilikeAllOf('title', ['*a*', 'x,y']),
      'title=ilike(all).{*a*,"x,y"}',
    ],
    [
      'a pattern as it is given',
      (query: Query) => query.like('title', '*100%\\*'),
      'title=like.*100%\\*',
    ],
    [
      'a search term with special characters',
      (query: Query) => query.ilike('title', `*${escapeLike('a*b\\c_%')}*`),
      'title=ilike.*a\\*b\\\\c_%*',
    ],
    [
      'an escaped term in a list of patterns',
      (query: Query) => query.likeAnyOf('title', [`${escapeLike('a*')}*`]),
      'title=like(any).{"a\\\\**"}',
    ],
    [
      'a quote in an array element',
      (query: Query) => query.contains('tags', ['say "hi"']),
      'tags=cs.{"say \\"hi\\""}',
    ],
    [
      'raw filter',
      (query: Query) => query.filter('tags', 'not.cs', '{urgent}'),
      'tags=not.cs.{urgent}',
    ],
    ['JSON path', (query: Query) => query.eq('data->>name', 'cat'), 'data->>name=eq.cat'],
  ])('writes %s the way the service reads it', async (_name, apply, expected) => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await apply(client.from('things'));

    expect(sentQuery(server)).toBe(`?${expected}`);
  });
});

type Query = ReturnType<ReturnType<typeof createClient>['from']>;

describe('choosing a schema', () => {
  it('names the schema of a read in Accept-Profile', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.schema('api').from('todos').select();

    expect(server.sent[0]?.headers['accept-profile']).toBe('api');
    expect(server.sent[0]?.headers['content-profile']).toBeUndefined();
  });

  it('names the schema of a write in Content-Profile', async () => {
    const { client, server } = clientWith({ status: 201, body: [] });

    await client.schema('api').from('todos').insert({ title: 'milk' });

    expect(server.sent[0]?.headers['content-profile']).toBe('api');
  });

  it('names the schema of a call in Content-Profile', async () => {
    const { client, server } = clientWith({ status: 200, body: 1 });

    await client.schema('api').rpc('one');

    expect(server.sent[0]?.headers['content-profile']).toBe('api');
  });

  it('sends no profile for the default schema', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.from('todos').select();

    expect(server.sent[0]?.headers['accept-profile']).toBeUndefined();
  });
});

describe('reading the rows of a function', () => {
  const todo = z.object({ id: z.number(), title: z.string() });

  it('calls with GET, arguments in the query string, when asked', async () => {
    const { client, server } = clientWith({ status: 200, body: 6 });

    const { data } = await client.rpc('total', { numbers: [1, 2, 3], label: 'x' }, { get: true });

    expect(server.sent[0]?.method).toBe('GET');
    expect(sentQuery(server)).toBe('?numbers=1&numbers=2&numbers=3&label=x');
    expect(data).toBe(6);
  });

  it('filters, orders and counts the rows a function returns', async () => {
    const { client, server } = clientWith({
      status: 200,
      body: [{ id: 2, title: 'milk' }],
      headers: { 'Content-Range': '0-0/7' },
    });

    const { data, count } = await client
      .rpc('search', { term: 'milk' }, z.array(todo), { count: 'exact' })
      .select('id,title')
      .gt('id', 1)
      .order('id', { ascending: false })
      .limit(1);

    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.body).toEqual({ term: 'milk' });
    expect(server.sent[0]?.headers.prefer).toBe('count=exact');
    expect(sentQuery(server)).toBe('?select=id,title&id=gt.1&order=id.desc&limit=1');
    expect(data).toEqual([{ id: 2, title: 'milk' }]);
    expect(count).toBe(7);
  });

  it('asks for a single row of a function as an object', async () => {
    const { client, server } = clientWith({ status: 200, body: { id: 2, title: 'milk' } });

    const { data } = await client
      .rpc('search', { term: 'milk' }, z.array(todo))
      .eq('id', 2)
      .single();

    expect(server.sent[0]?.headers.accept).toBe('application/vnd.baseveo.object+json');
    expect(data).toEqual({ id: 2, title: 'milk' });
  });
});
