import { describe, expect, it } from 'vitest';

import { BaseveoError, Transport } from './http.js';
import { fakeFetch } from './test-support/fake-fetch.js';

describe('Transport', () => {
  it('returns the decoded body of a successful answer', async () => {
    const server = fakeFetch({ status: 200, body: [{ id: 1 }] });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const result = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(result).toEqual({ data: [{ id: 1 }], error: null });
  });

  it('sends a body as JSON', async () => {
    const server = fakeFetch({ status: 201, body: [] });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    await transport.send({ method: 'POST', path: '/rest/v1/todos', body: { title: 'milk' } });

    expect(server.sent[0]?.headers['content-type']).toBe('application/json');
    expect(server.sent[0]?.body).toEqual({ title: 'milk' });
  });

  it('returns null for an empty answer', async () => {
    const server = fakeFetch({ status: 204 });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const result = await transport.send({ method: 'POST', path: '/auth/v1/logout' });

    expect(result).toEqual({ data: null, error: null });
  });

  it("reports the server's error code and message", async () => {
    const server = fakeFetch({
      status: 403,
      body: { error: 'permission_denied', message: 'permission denied for table todos' },
    });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error).toEqual(
      new BaseveoError(403, 'permission_denied', 'permission denied for table todos'),
    );
    expect(error?.status).toBe(403);
  });

  it('keeps the details of a detailed error', async () => {
    const server = fakeFetch({
      status: 400,
      body: {
        error: 'invalid_query',
        reason: 'unknown_column',
        message: 'unknown column "titel"',
        parameter: 'select',
        position: 3,
        expected: ['id', 'title'],
        suggestion: 'title',
      },
    });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error?.code).toBe('invalid_query');
    expect(error?.details).toEqual({
      reason: 'unknown_column',
      parameter: 'select',
      position: 3,
      expected: ['id', 'title'],
      suggestion: 'title',
    });
  });

  it("names the Postgres SQLSTATE sqlState, since code is the error's own name", async () => {
    const server = fakeFetch({
      status: 409,
      body: {
        error: 'conflict',
        code: '23505',
        reason: 'unique_violation',
        message: 'duplicate key value violates unique constraint "todos_pkey"',
        detail: 'Key (id)=(1) already exists.',
        hint: 'use upsert',
        table: 'todos',
        column: 'id',
        constraint: 'todos_pkey',
        columns: ['id'],
      },
    });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'POST', path: '/rest/v1/todos', body: {} });

    expect(error?.code).toBe('conflict');
    expect(error?.details).toEqual({
      sqlState: '23505',
      reason: 'unique_violation',
      detail: 'Key (id)=(1) already exists.',
      hint: 'use upsert',
      table: 'todos',
      column: 'id',
      constraint: 'todos_pkey',
      columns: ['id'],
    });
  });

  it('drops a detail of the wrong type but keeps the error', async () => {
    const server = fakeFetch({
      status: 400,
      body: { error: 'invalid_input', message: 'bad', reason: 7, parameter: 'limit' },
    });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/storage/v1/list/a' });

    expect(error?.code).toBe('invalid_input');
    expect(error?.details).toEqual({ parameter: 'limit' });
  });

  it('gives errors without details an empty details object', async () => {
    const server = fakeFetch({ status: 404, body: { error: 'not_found', message: 'gone' } });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error?.details).toEqual({});
  });

  it("keeps the gateway's request ID, to find the request in the logs", async () => {
    const server = fakeFetch({
      status: 500,
      body: { error: 'internal_error', message: 'internal error' },
      headers: { 'X-Request-Id': 'QJ5W2ZLNOJ2GK43UNFXW4ZDBMV' },
    });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error?.requestId).toBe('QJ5W2ZLNOJ2GK43UNFXW4ZDBMV');
  });

  it('keeps the request ID of a failed download', async () => {
    const server = fakeFetch({
      status: 404,
      body: { error: 'not_found', message: 'object not found' },
      headers: { 'X-Request-Id': 'QJ5W2ZLNOJ2GK43UNFXW4ZDBMV' },
    });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.download({ method: 'GET', path: '/storage/v1/object/a/b' });

    expect(error?.requestId).toBe('QJ5W2ZLNOJ2GK43UNFXW4ZDBMV');
  });

  it('has no request ID when no answer arrived', async () => {
    const server = fakeFetch({ networkError: 'fetch failed' });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error?.requestId).toBeUndefined();
  });

  it('reports an error without the usual shape by its status', async () => {
    const server = fakeFetch({ status: 500, body: { unexpected: true } });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error?.code).toBe('http_500');
  });

  it('reports an unreachable server as a network error instead of throwing', async () => {
    const server = fakeFetch({ networkError: 'fetch failed' });
    const transport = new Transport('https://demo.example.test', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error).toEqual(
      new BaseveoError(0, 'network_error', 'could not reach Baseveo: fetch failed'),
    );
  });

  it('reports an answer that is not JSON', async () => {
    const transport = new Transport('https://demo.example.test', 'public-key', () =>
      Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 })),
    );

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error).toEqual(new BaseveoError(502, 'invalid_response', 'the response is not JSON'));
  });
});
