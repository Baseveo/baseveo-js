import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

import { createClient } from './client.js';
import { fakeFetch, sessionBody } from './test-support/fake-fetch.js';

const farFuture = 4_102_444_800; // 2100-01-01, so the session never needs a refresh here.

describe('createClient', () => {
  it('drops the trailing slash from the project URL', () => {
    const options = { url: 'https://demo.example.test/', apiKey: 'public-key' };

    const client = createClient(options);

    expect(client.url).toBe('https://demo.example.test');
  });

  it('rejects a project URL that is not a URL', () => {
    const options = { url: 'not a url', apiKey: 'public-key' };

    const create = () => createClient(options);

    expect(create).toThrow(ZodError);
  });

  it('rejects an empty API key', () => {
    const options = { url: 'https://demo.example.test', apiKey: '' };

    const create = () => createClient(options);

    expect(create).toThrow(ZodError);
  });
});

describe('table requests', () => {
  it('run with the API key when nobody is signed in', async () => {
    const server = fakeFetch({ status: 200, body: [] });
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: server.fetch,
    });

    await client.from('todos').select();

    expect(server.sent[0]?.headers).toMatchObject({
      apikey: 'public-key',
      authorization: 'Bearer public-key',
    });
  });

  it("run with the signed-in user's access token", async () => {
    const server = fakeFetch(
      { status: 200, body: sessionBody('alice-token', 'alice-refresh', farFuture) },
      { status: 200, body: [] },
    );
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: server.fetch,
    });
    await client.auth.signInWithPassword({ email: 'alice@example.com', password: 'correct horse' });

    await client.from('todos').select();

    expect(server.sent[1]?.headers).toMatchObject({
      apikey: 'public-key',
      authorization: 'Bearer alice-token',
    });
  });

  it('are not sent anonymously when the session cannot be renewed', async () => {
    const server = fakeFetch(
      { status: 200, body: sessionBody('alice-token', 'alice-refresh', 0) },
      { networkError: 'offline' },
    );
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'public-key',
      fetch: server.fetch,
    });
    await client.auth.signInWithPassword({ email: 'alice@example.com', password: 'correct horse' });

    const { error } = await client.from('todos').select();

    expect(error?.code).toBe('network_error');
    expect(server.sent.map((request) => request.url.pathname)).toEqual([
      '/auth/v1/token',
      '/auth/v1/token',
    ]);
  });
});

describe('realtime', () => {
  it('gives the API key to openSocket as the apikey header', () => {
    const headers: Record<string, string>[] = [];
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'service-role-key',
      openSocket: (_url, _handlers, socketHeaders) => {
        headers.push(socketHeaders);
        return { send: vi.fn(), close: vi.fn() };
      },
    });

    client.realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });

    expect(headers).toEqual([{ apikey: 'service-role-key' }]);
  });

  it('takes its tokens from the application when realtimeTokenUrl names a route', async () => {
    const asked: string[] = [];
    const sent: unknown[] = [];
    let open = (): void => undefined;
    const client = createClient({
      url: 'https://demo.example.test',
      apiKey: 'anon-key',
      realtimeTokenUrl: '/realtime-token',
      fetch: (input) => {
        asked.push(input);
        return Promise.resolve(
          Response.json({ token: 'realtime-only', expires_at: '2100-01-01T00:00:00Z' }),
        );
      },
      openSocket: (_url, handlers) => {
        open = () => {
          handlers.open();
        };
        return { send: (data) => sent.push(JSON.parse(data)), close: vi.fn() };
      },
    });

    client.realtime.subscribe({ table: 'notes' }, { onChange: vi.fn() });
    open();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    client.realtime.disconnect();

    expect(asked).toEqual(['/realtime-token']);
    expect(sent[0]).toEqual({ type: 'auth', access_token: 'realtime-only' });
  });
});
