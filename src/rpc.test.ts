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

const addTodo = {
  name: 'add_todo',
  arguments: z.object({ title: z.string() }),
  returns: z.object({ id: z.number(), title: z.string() }),
};

describe('calling a function', () => {
  it('posts the named arguments to the function path', async () => {
    const { client, server } = clientWith({ status: 200, body: { id: 1, title: 'milk' } });

    await client.rpc('add_todo', { title: 'milk' });

    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.url.pathname).toBe('/rest/v1/rpc/add_todo');
    expect(server.sent[0]?.body).toEqual({ title: 'milk' });
  });

  it('sends an empty object for a function without arguments', async () => {
    const { client, server } = clientWith({ status: 200, body: null });

    await client.rpc('nothing');

    expect(server.sent[0]?.body).toEqual({});
  });

  it('escapes the function name in the path', async () => {
    const { client, server } = clientWith({ status: 200, body: null });

    await client.rpc('odd/name');

    expect(server.sent[0]?.url.pathname).toBe('/rest/v1/rpc/odd%2Fname');
  });

  it('returns the result as it came without a schema', async () => {
    const { client } = clientWith({ status: 200, body: [1, 2] });

    const { data } = await client.rpc('numbers');

    expect(data).toEqual([1, 2]);
  });

  it('checks the result against a given schema', async () => {
    const { client } = clientWith({ status: 200, body: 'not a number' });

    const { error } = await client.rpc('double', { value: 2 }, z.number());

    expect(error?.code).toBe('invalid_response');
  });

  it('types and checks the result with a generated definition', async () => {
    const { client, server } = clientWith({ status: 200, body: { id: 1, title: 'milk' } });

    const { data } = await client.rpc(addTodo, { title: 'milk' });

    expect(server.sent[0]?.url.pathname).toBe('/rest/v1/rpc/add_todo');
    expect(data).toEqual({ id: 1, title: 'milk' });
  });

  it('reports the error the service answered with', async () => {
    const { client } = clientWith({
      status: 400,
      body: { error: 'invalid_input', message: 'title is required' },
    });

    const { error } = await client.rpc(addTodo, { title: '' });

    expect(error?.status).toBe(400);
    expect(error?.message).toBe('title is required');
  });
});
