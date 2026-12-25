import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createClient } from './client.js';
import { BaseveoError, FunctionError, type Fetch } from './http.js';
import { fakeFetch, sessionBody, type FakeAnswer } from './test-support/fake-fetch.js';

const json = { 'Content-Type': 'application/json', 'Baseveo-Function-Version': '3' };
const settings = { url: 'https://demo.example.test', apiKey: 'public-key' };

function clientWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  return { client: createClient({ ...settings, fetch: server.fetch }), server };
}

/** A client whose server gives one Response, for the answers that fakeFetch cannot make. */
function clientOf(answer: (init: RequestInit) => Response) {
  const fetch = vi.fn<Fetch>((_input, init) => Promise.resolve(answer(init)));
  return { client: createClient({ ...settings, fetch }), fetch };
}

describe('invoke', () => {
  it('posts a JSON body to the function and returns its decoded answer', async () => {
    const { client, server } = clientWith({ status: 200, body: { ok: true }, headers: json });

    const { data, error } = await client.functions.invoke('send-invite', { body: { to: 'bob' } });

    expect(error).toBeNull();
    expect(data).toEqual({ ok: true });
    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.url.href).toBe('https://demo.example.test/functions/v1/send-invite');
    expect(server.sent[0]?.body).toEqual({ to: 'bob' });
    expect(server.sent[0]?.headers).toMatchObject({ apikey: 'public-key' });
  });

  it('sends the method, path, query and headers that it is given', async () => {
    const { client, server } = clientWith({ status: 200, body: null });

    await client.functions.invoke('orders', {
      method: 'GET',
      path: '/a b/50%?',
      query: { page: 2, all: true },
      headers: { 'X-Tenant': 'acme' },
    });

    expect(server.sent[0]?.method).toBe('GET');
    expect(server.sent[0]?.url.href).toBe(
      'https://demo.example.test/functions/v1/orders/a%20b/50%25%3F?page=2&all=true',
    );
    expect(server.sent[0]?.headers['x-tenant']).toBe('acme');
    expect(server.sent[0]?.rawBody).toBeUndefined();
  });

  it.each([
    ['text', 'hello', 'text/plain;charset=UTF-8'],
    ['a file', new Blob(['a'], { type: 'image/png' }), 'image/png'],
    ['a file without type', new Blob(['a']), 'application/octet-stream'],
    ['bytes', new Uint8Array([1]), 'application/octet-stream'],
    ['a JSON text', [1], 'application/json'],
    // fetch writes these two itself, with the boundary of the form.
    ['a form', new FormData(), undefined],
    ['fields', new URLSearchParams({ a: '1' }), undefined],
  ])('sends %s with its type', async (_case, body, contentType) => {
    const { client, server } = clientWith({ status: 200, body: null });

    await client.functions.invoke('upload', { body });

    expect(server.sent[0]?.headers['content-type']).toBe(contentType);
    expect(server.sent[0]?.rawBody).toEqual(contentType === 'application/json' ? '[1]' : body);
  });

  it('lets the caller name the type of a text', async () => {
    const { client, server } = clientWith({ status: 200, body: null });

    await client.functions.invoke('import', {
      body: 'a,b',
      headers: { 'content-type': 'text/csv' },
    });

    expect(server.sent[0]?.headers['content-type']).toBe('text/csv');
  });

  it.each([
    ['text', 'text/plain;charset=UTF-8', 'hello', 'hello'],
    ['problem+json', 'application/problem+json', '{"a":1}', { a: 1 }],
    ['null', 'application/json', 'null', null],
    ['nothing', 'text/html', '', null],
  ])('reads %s after its type', async (_case, type, body, want) => {
    const { client } = clientOf(() => new Response(body, { headers: { 'Content-Type': type } }));

    const { data, error } = await client.functions.invoke('a');

    expect(error).toBeNull();
    expect(data).toEqual(want);
  });

  it('gives any other content as a Blob, unchanged', async () => {
    const { client } = clientWith({ status: 200, file: '%PDF', contentType: 'application/pdf' });

    const { data } = await client.functions.invoke('invoice');

    expect(data).toBeInstanceOf(Blob);
    expect(await (data as Blob).text()).toBe('%PDF');
  });

  it('checks the answer against a schema', async () => {
    const schema = z.object({ total: z.number() });
    const { client } = clientWith(
      { status: 200, body: { total: 3 }, headers: json },
      { status: 200, body: { total: '3' }, headers: json },
    );

    const right = await client.functions.invoke('total', schema);
    const wrong = await client.functions.invoke('total', schema, { method: 'GET' });

    expect(right.data?.total).toBe(3);
    expect(wrong.error?.code).toBe('invalid_response');
  });

  it('reports JSON that cannot be read', async () => {
    const { client } = clientOf(() => new Response('{"a":', { headers: json }));

    const { error } = await client.functions.invoke('a');

    expect(error).toMatchObject({ status: 200, code: 'invalid_response' });
  });

  it('gives the answer of a function that chose an error', async () => {
    const { client } = clientWith(
      { status: 422, body: { issues: ['title'] }, headers: json },
      { status: 409, body: { error: 'taken', message: 'name taken' }, headers: json },
    );

    const free = await client.functions.invoke('a');
    const named = await client.functions.invoke('a');

    expect(free.error).toBeInstanceOf(FunctionError);
    expect(free.error).toMatchObject({
      status: 422,
      code: 'http_422',
      body: { issues: ['title'] },
    });
    expect(named.error).toMatchObject({ status: 409, code: 'taken', message: 'name taken' });
  });

  it.each([
    [500, 'function_error', json],
    [429, 'function_busy', json],
    [504, 'function_timeout', json],
    [401, 'invalid_token', { 'Content-Type': 'application/json' }],
    [404, 'service_disabled', { 'Content-Type': 'application/json' }],
  ])(
    'tells the %i %s of the platform from the errors of the function',
    async (status, code, headers) => {
      const { client, server } = clientWith({
        status,
        body: { error: code, message: 'refused' },
        headers: { ...headers, 'X-Request-Id': 'r1' },
      });

      const { error } = await client.functions.invoke('a');

      expect(error).toBeInstanceOf(BaseveoError);
      expect(error).not.toBeInstanceOf(FunctionError);
      expect(error).toMatchObject({ status, code, requestId: 'r1' });
      expect(server.sent).toHaveLength(1);
    },
  );

  it('sends a call once, even when the connection fails', async () => {
    const { client, server } = clientWith({ networkError: 'reset' });

    const { error } = await client.functions.invoke('pay');

    expect(error?.code).toBe('network_error');
    expect(server.sent).toHaveLength(1);
  });

  it.each([
    ['a reserved name', 'admin', {}],
    ['a path as a name', '../rest', {}],
    ['a name in capitals', 'Hello', {}],
    ['a path that goes up', 'a', { path: '/../admin/secrets' }],
    ['another identity', 'a', { headers: { authorization: 'Bearer x' } }],
    ['another key', 'a', { headers: { APIKEY: 'x' } }],
    ['a header of the platform', 'a', { headers: { 'Baseveo-Client-IP': '1.2.3.4' } }],
    ['a hidden asynchronous call', 'a', { headers: { prefer: 'respond-async' } }],
    ['a GET with a body', 'a', { method: 'GET' as const, body: {} }],
    ['a stream', 'a', { body: new ReadableStream() }],
    ['a body that is not JSON', 'a', { body: { big: 1n } }],
    ['a function as body', 'a', { body: () => 1 }],
  ])('refuses %s before sending', async (_case, name, options) => {
    const { client, server } = clientWith();

    const { error } = await client.functions.invoke(name, options);

    expect(error?.code).toBe('invalid_input');
    expect(server.sent).toHaveLength(0);
  });
});

describe('the caller', () => {
  const expired = Math.floor(Date.now() / 1000) - 60;
  const signIn = { status: 200, body: sessionBody('old', 'refresh', expired) };

  it('is the signed-in user, whose session is renewed once for calls at the same time', async () => {
    const { client, server } = clientWith(
      signIn,
      { status: 200, body: sessionBody('new', 'refresh-2', expired + 3600) },
      { status: 200, body: null },
      { status: 200, body: null },
    );
    await client.auth.signInWithPassword({ email: 'a@example.test', password: 'x' });

    await Promise.all([client.functions.invoke('a'), client.functions.invoke('b')]);

    const paths = server.sent.map((request) => request.url.pathname);
    expect(paths.filter((path) => path.startsWith('/auth/v1'))).toHaveLength(2);
    expect(server.sent[2]?.headers.authorization).toBe('Bearer new');
    expect(server.sent[3]?.headers.authorization).toBe('Bearer new');
  });

  it('never becomes a visitor when the session cannot be renewed', async () => {
    const { client, server } = clientWith(signIn, { networkError: 'offline' });
    await client.auth.signInWithPassword({ email: 'a@example.test', password: 'x' });

    const { error } = await client.functions.invoke('a');

    expect(error?.code).toBe('network_error');
    expect(server.sent.some((request) => request.url.pathname.startsWith('/functions'))).toBe(
      false,
    );
  });

  it('is the one of the given token, for every service', async () => {
    const server = fakeFetch({ status: 200, body: [] }, { status: 200, body: null });
    const client = createClient({ ...settings, fetch: server.fetch, accessToken: 'caller' });

    await client.from('todos').select();
    await client.functions.invoke('a');

    expect(server.sent.map((request) => request.headers.authorization)).toEqual([
      'Bearer caller',
      'Bearer caller',
    ]);
  });
});

describe('stream', () => {
  function endless(init: RequestInit): Response {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: 1\n\n'));
        init.signal?.addEventListener('abort', () => {
          controller.error(init.signal?.reason);
        });
      },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  }

  it('gives the answer before its end, and the signal stops the reading', async () => {
    const { client } = clientOf(endless);
    const controller = new AbortController();

    const { data } = await client.functions.stream('chat', {
      signal: controller.signal,
      timeout: 50,
    });
    const reader = data?.body?.getReader();
    const first = await reader?.read();
    // The timeout is about the start of the answer: it does not cut one that goes on.
    await new Promise((resolve) => setTimeout(resolve, 80));
    const second = reader?.read();
    controller.abort(new Error('enough'));

    expect(new TextDecoder().decode(first?.value)).toBe('data: 1\n\n');
    await expect(second).rejects.toThrow('enough');
  });

  it('does not start with a signal that has already aborted', async () => {
    const { client, fetch } = clientOf(endless);

    const { error } = await client.functions.stream('chat', { signal: AbortSignal.abort() });

    expect(error?.code).toBe('aborted');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads the error of a function that refuses', async () => {
    const { client } = clientWith({
      status: 402,
      body: { error: 'no_credit', message: 'buy more' },
      headers: json,
    });

    const { error } = await client.functions.stream('chat');

    expect(error).toMatchObject({ status: 402, code: 'no_credit' });
  });
});

describe('enqueue', () => {
  it('asks for a call in the background, now or later', async () => {
    const queued = { status: 202, body: { id: 'e1', status: 'queued' }, headers: json };
    const { client, server } = clientWith(queued, queued);

    const { data } = await client.functions.enqueue('report', { body: { month: 3 } });
    await client.functions.enqueue('report', { runAt: new Date('2027-01-31T08:00:00.500Z') });

    expect(data).toEqual({ id: 'e1', status: 'queued' });
    expect(server.sent[0]?.headers.prefer).toBe('respond-async');
    expect(server.sent[0]?.headers).not.toHaveProperty('baseveo-run-at');
    expect(server.sent[1]?.headers['baseveo-run-at']).toBe('2027-01-31T08:00:00Z');
  });

  it('refuses a date that is not one', async () => {
    const { client, server } = clientWith();

    const { error } = await client.functions.enqueue('report', { runAt: new Date('soon') });

    expect(error?.code).toBe('invalid_input');
    expect(server.sent).toHaveLength(0);
  });

  it('tells what became of the call', async () => {
    const execution = {
      id: 'e1',
      function: 'report',
      status: 'failed',
      version: 3,
      error: 'function_timeout',
      response_status: null,
      created_at: '2027-01-01T00:00:00Z',
      finished_at: '2027-01-01T00:00:10Z',
    };
    const { client, server } = clientWith({ status: 200, body: execution, headers: json });

    const { data } = await client.functions.execution('e1');
    const { error } = await client.functions.execution('..');

    expect(data).toEqual(execution);
    expect(error?.code).toBe('invalid_input');
    expect(server.sent.map((request) => request.url.pathname)).toEqual([
      '/functions/v1/executions/e1',
    ]);
  });
});
