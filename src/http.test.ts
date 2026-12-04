import { describe, expect, it } from 'vitest';

import { BaseveoError, Transport } from './http.js';
import { fakeFetch } from './test-support/fake-fetch.js';

describe('Transport', () => {
  it('returns the decoded body of a successful answer', async () => {
    const server = fakeFetch({ status: 200, body: [{ id: 1 }] });
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', server.fetch);

    const result = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(result).toEqual({ data: [{ id: 1 }], error: null });
  });

  it('sends a body as JSON', async () => {
    const server = fakeFetch({ status: 201, body: [] });
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', server.fetch);

    await transport.send({ method: 'POST', path: '/rest/v1/todos', body: { title: 'milk' } });

    expect(server.sent[0]?.headers['content-type']).toBe('application/json');
    expect(server.sent[0]?.body).toEqual({ title: 'milk' });
  });

  it('returns null for an empty answer', async () => {
    const server = fakeFetch({ status: 204 });
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', server.fetch);

    const result = await transport.send({ method: 'POST', path: '/auth/v1/logout' });

    expect(result).toEqual({ data: null, error: null });
  });

  it("reports the server's error code and message", async () => {
    const server = fakeFetch({
      status: 403,
      body: { error: 'permission_denied', message: 'permission denied for table todos' },
    });
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error).toEqual(
      new BaseveoError(403, 'permission_denied', 'permission denied for table todos'),
    );
    expect(error?.status).toBe(403);
  });

  it('reports an error without the usual shape by its status', async () => {
    const server = fakeFetch({ status: 500, body: { unexpected: true } });
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error?.code).toBe('http_500');
  });

  it('reports an unreachable server as a network error instead of throwing', async () => {
    const server = fakeFetch({ networkError: 'fetch failed' });
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', server.fetch);

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error).toEqual(
      new BaseveoError(0, 'network_error', 'could not reach Baseveo: fetch failed'),
    );
  });

  it('reports an answer that is not JSON', async () => {
    const transport = new Transport('https://demo.baseveo.dev', 'public-key', () =>
      Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 })),
    );

    const { error } = await transport.send({ method: 'GET', path: '/rest/v1/todos' });

    expect(error).toEqual(new BaseveoError(502, 'invalid_response', 'the response is not JSON'));
  });
});
