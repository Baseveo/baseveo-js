import { describe, expect, it } from 'vitest';

import { createClient } from './client.js';
import { fakeFetch, type FakeAnswer } from './test-support/fake-fetch.js';

const stored = {
  bucket: 'photos',
  name: 'alice/cat.jpg',
  size: 3,
  content_type: 'image/jpeg',
  created_at: '2026-12-04T10:00:00Z',
  updated_at: '2026-12-04T10:00:00Z',
};

function clientWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.baseveo.dev',
    apiKey: 'public-key',
    fetch: server.fetch,
  });
  return { client, server };
}

describe('uploading', () => {
  it('sends the contents as they are, with their type', async () => {
    const { client, server } = clientWith({ status: 201, body: stored });
    const photo = new Blob(['jpg'], { type: 'image/jpeg' });

    const { data } = await client.storage.from('photos').upload('alice/cat.jpg', photo);

    expect(data).toEqual(stored);
    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/object/photos/alice/cat.jpg');
    expect(server.sent[0]?.headers['content-type']).toBe('image/jpeg');
    expect(server.sent[0]?.rawBody).toBe(photo);
  });

  it('guesses the type of text and of bytes without one', async () => {
    const { client, server } = clientWith(
      { status: 201, body: stored },
      { status: 201, body: stored },
    );

    await client.storage.from('notes').upload('a.txt', 'hello');
    await client.storage.from('notes').upload('a.bin', new Uint8Array([1, 2]));

    expect(server.sent.map((request) => request.headers['content-type'])).toEqual([
      'text/plain;charset=UTF-8',
      'application/octet-stream',
    ]);
  });

  it('asks to replace an existing file only with upsert', async () => {
    const { client, server } = clientWith({ status: 200, body: stored });

    await client.storage
      .from('photos')
      .upload('cat.jpg', 'x', { upsert: true, contentType: 'image/jpeg' });

    expect(server.sent[0]?.headers['x-upsert']).toBe('true');
    expect(server.sent[0]?.headers['content-type']).toBe('image/jpeg');
  });

  it('escapes each segment of the path', async () => {
    const { client, server } = clientWith({ status: 201, body: stored });

    await client.storage.from('photos').upload('alice/été #1?.jpg', 'x');

    expect(server.sent[0]?.url.pathname).toBe(
      '/storage/v1/object/photos/alice/%C3%A9t%C3%A9%20%231%3F.jpg',
    );
  });

  it.each(['../rest/v1/todos', 'alice/./cat.jpg', 'alice//cat.jpg', '/cat.jpg', ''])(
    'refuses the path %j without sending anything',
    async (path) => {
      const { client, server } = clientWith();

      const { error } = await client.storage.from('photos').upload(path, 'x');

      expect(error?.code).toBe('invalid_input');
      expect(server.sent).toHaveLength(0);
    },
  );

  it("returns the service's refusal", async () => {
    const { client } = clientWith({
      status: 409,
      body: { error: 'already_exists', message: 'already exists' },
    });

    const { error } = await client.storage.from('photos').upload('cat.jpg', 'x');

    expect(error?.status).toBe(409);
    expect(error?.code).toBe('already_exists');
  });
});

describe('downloading', () => {
  it('returns the contents as a Blob', async () => {
    const { client } = clientWith({ status: 200, file: 'jpg bytes', contentType: 'image/jpeg' });

    const { data } = await client.storage.from('photos').download('alice/cat.jpg');

    expect(await data?.text()).toBe('jpg bytes');
    expect(data?.type).toBe('image/jpeg');
  });

  it('returns the refusal instead of the error page', async () => {
    const { client } = clientWith({
      status: 404,
      body: { error: 'not_found', message: 'object not found' },
    });

    const { data, error } = await client.storage.from('photos').download('bob/cat.jpg');

    expect(data).toBeNull();
    expect(error?.code).toBe('not_found');
  });

  it('reports an error page that is not JSON by its status', async () => {
    const { client } = clientWith({
      status: 502,
      file: '<html>Bad gateway</html>',
      contentType: 'text/html',
    });

    const { error } = await client.storage.from('photos').download('cat.jpg');

    expect(error?.code).toBe('http_502');
  });

  it('reports a lost connection as a network error', async () => {
    const { client } = clientWith({ networkError: 'offline' });

    const { error } = await client.storage.from('photos').download('cat.jpg');

    expect(error?.code).toBe('network_error');
  });
});

describe('managing files', () => {
  it('deletes a file and returns its description', async () => {
    const { client, server } = clientWith({ status: 200, body: stored });

    const { data } = await client.storage.from('photos').remove('alice/cat.jpg');

    expect(data).toEqual(stored);
    expect(server.sent[0]?.method).toBe('DELETE');
  });

  it('lists files with a prefix and a page', async () => {
    const { client, server } = clientWith({ status: 200, body: [stored] });

    const { data } = await client.storage
      .from('photos')
      .list({ prefix: 'alice/', limit: 10, offset: 20 });

    expect(data).toEqual([stored]);
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/list/photos');
    expect(server.sent[0]?.url.searchParams.toString()).toBe('prefix=alice%2F&limit=10&offset=20');
  });

  it('reports a listing that does not match the expected shape', async () => {
    const { client } = clientWith({ status: 200, body: [{ name: 'cat.jpg' }] });

    const { error } = await client.storage.from('photos').list();

    expect(error?.code).toBe('invalid_response');
  });

  it('builds the public URL of a file', () => {
    const { client } = clientWith();

    const { data } = client.storage.from('logos').getPublicUrl('brand/logo.svg');

    expect(data).toBe('https://demo.baseveo.dev/storage/v1/public/logos/brand/logo.svg');
  });
});

describe('signing URLs', () => {
  it('asks for a lifetime and returns the full URL', async () => {
    const { client, server } = clientWith({
      status: 200,
      body: {
        signed_path: '/signed/photos/alice/cat.jpg?token=1796378460.c2lnbmF0dXJl',
        expires_at: '2026-12-04T11:00:00Z',
      },
    });

    const { data } = await client.storage.from('photos').createSignedUrl('alice/cat.jpg', 3600);

    expect(data).toEqual({
      signed_url:
        'https://demo.baseveo.dev/storage/v1/signed/photos/alice/cat.jpg?token=1796378460.c2lnbmF0dXJl',
      expires_at: '2026-12-04T11:00:00Z',
    });
    expect(server.sent[0]?.method).toBe('POST');
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/sign/photos/alice/cat.jpg');
    expect(server.sent[0]?.body).toEqual({ expires_in: 3600 });
  });

  it('refuses a signed path that leaves the storage API', async () => {
    const { client } = clientWith({
      status: 200,
      body: { signed_path: '//evil.example/x', expires_at: '2026-12-04T11:00:00Z' },
    });

    const { error } = await client.storage.from('photos').createSignedUrl('cat.jpg', 60);

    expect(error?.code).toBe('invalid_response');
  });

  it("returns the service's refusal", async () => {
    const { client } = clientWith({
      status: 404,
      body: { error: 'not_found', message: 'object not found' },
    });

    const { data, error } = await client.storage.from('photos').createSignedUrl('bob/cat.jpg', 60);

    expect(data).toBeNull();
    expect(error?.code).toBe('not_found');
  });

  it('refuses a path with a .. segment without sending anything', async () => {
    const { client, server } = clientWith();

    const { error } = await client.storage.from('photos').createSignedUrl('../cat.jpg', 60);

    expect(error?.code).toBe('invalid_input');
    expect(server.sent).toHaveLength(0);
  });
});

describe('managing buckets', () => {
  it('creates a private bucket unless asked otherwise', async () => {
    const bucket = { id: 'photos', public: false, created_at: '2026-12-04T10:00:00Z' };
    const { client, server } = clientWith({ status: 201, body: bucket });

    const { data } = await client.storage.createBucket('photos');

    expect(data).toEqual(bucket);
    expect(server.sent[0]?.body).toEqual({ id: 'photos', public: false });
  });

  it('lists and deletes buckets', async () => {
    const { client, server } = clientWith({ status: 200, body: [] }, { status: 204 });

    const listed = await client.storage.listBuckets();
    const deleted = await client.storage.deleteBucket('photos');

    expect(listed.data).toEqual([]);
    expect(deleted).toEqual({ data: null, error: null });
    expect(server.sent[1]?.url.pathname).toBe('/storage/v1/bucket/photos');
  });
});
