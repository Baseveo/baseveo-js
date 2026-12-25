import { describe, expect, it } from 'vitest';

import { createClient } from './client.js';
import { fakeFetch, type FakeAnswer } from './test-support/fake-fetch.js';

const stored = {
  bucket: 'photos',
  name: 'alice/cat.jpg',
  size: 3,
  content_type: 'image/jpeg',
  cache_control: 'max-age=3600',
  user_metadata: {},
  created_at: '2026-12-04T10:00:00Z',
  updated_at: '2026-12-04T10:00:00Z',
};

const photosBucket = {
  id: 'photos',
  public: false,
  file_size_limit: null,
  allowed_mime_types: null,
  created_at: '2026-12-04T10:00:00Z',
  updated_at: '2026-12-04T10:00:00Z',
};

function clientWith(...answers: FakeAnswer[]) {
  const server = fakeFetch(...answers);
  const client = createClient({
    url: 'https://demo.example.test',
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

  it('keeps the request of a plain listing without options', async () => {
    const { client, server } = clientWith({ status: 200, body: [] });

    await client.storage.from('photos').list();

    expect(server.sent[0]?.url.search).toBe('');
  });

  it('builds the public URL of a file', () => {
    const { client } = clientWith();

    const { data } = client.storage.from('logos').getPublicUrl('brand/logo.svg');

    expect(data).toBe('https://demo.example.test/storage/v1/public/logos/brand/logo.svg');
  });
});

describe('searching and sorting files', () => {
  it('asks for a page by name without options', async () => {
    const { client, server } = clientWith({
      status: 200,
      body: { objects: [stored], next_after: null },
    });

    const { data } = await client.storage.from('photos').listPage();

    expect(data).toEqual({ objects: [stored], next_after: null });
    expect(server.sent[0]?.method).toBe('GET');
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/list/photos');
    expect(server.sent[0]?.url.search).toBe('?sort=name');
  });

  it('sends every option', async () => {
    const { client, server } = clientWith({ status: 200, body: { objects: [], next_after: null } });

    await client.storage.from('photos').listPage({
      prefix: 'alice/',
      search: 'cat',
      sort: 'size',
      order: 'desc',
      limit: 50,
      after: 'cursor',
    });

    expect(Object.fromEntries(server.sent[0]?.url.searchParams ?? [])).toEqual({
      prefix: 'alice/',
      search: 'cat',
      sort: 'size',
      order: 'desc',
      limit: '50',
      after: 'cursor',
    });
  });

  it.each(['Été 東京 🐈', 'e\u0301te\u0301', '100%_*.a&sort=size#?+/=', ' '])(
    'sends the text %j as it is',
    async (text) => {
      const { client, server } = clientWith({
        status: 200,
        body: { objects: [], next_after: null },
      });

      await client.storage.from('photos').listPage({ prefix: text, search: text });

      const sent = new URL(server.sent[0]?.url.href ?? '').searchParams;
      expect([...sent]).toEqual([
        ['sort', 'name'],
        ['prefix', text],
        ['search', text],
      ]);
    },
  );

  it('reads the next page from the end of the previous one', async () => {
    const second = { ...stored, name: 'alice/dog.jpg' };
    const { client, server } = clientWith(
      { status: 200, body: { objects: [stored], next_after: 'a+b/c=' } },
      { status: 200, body: { objects: [second], next_after: null } },
    );
    const names: string[] = [];

    let after: string | null = null;
    do {
      const { data } = await client.storage.from('photos').listPage({ limit: 1, after });
      names.push(...(data?.objects ?? []).map((object) => object.name));
      after = data?.next_after ?? null;
    } while (after !== null);

    expect(names).toEqual(['alice/cat.jpg', 'alice/dog.jpg']);
    expect(server.sent.map((request) => request.url.searchParams.get('after'))).toEqual([
      null,
      'a+b/c=',
    ]);
  });

  it('returns the refusal of the server', async () => {
    const { client } = clientWith({
      status: 400,
      body: {
        error: 'invalid_input',
        message: 'after does not belong to this list',
        reason: 'invalid_cursor',
        parameter: 'after',
      },
    });

    const { data, error } = await client.storage.from('photos').listPage({ after: 'wrong' });

    expect(data).toBeNull();
    expect(error?.code).toBe('invalid_input');
    expect(error?.status).toBe(400);
    expect(error?.details).toMatchObject({ reason: 'invalid_cursor', parameter: 'after' });
  });

  it('reports a server that does not know pages, and a lost connection', async () => {
    const { client } = clientWith({ status: 200, body: [stored] }, { networkError: 'offline' });
    const photos = client.storage.from('photos');

    const older = await photos.listPage({ search: 'cat' });
    const offline = await photos.listPage({ search: 'cat' });

    expect(older.error?.code).toBe('invalid_response');
    expect(offline.error?.code).toBe('network_error');
  });
});

describe('managing buckets', () => {
  it('creates a private bucket unless asked otherwise', async () => {
    const { client, server } = clientWith({ status: 201, body: photosBucket });

    const { data } = await client.storage.createBucket('photos');

    expect(data).toEqual(photosBucket);
    expect(server.sent[0]?.body).toEqual({
      id: 'photos',
      public: false,
      file_size_limit: null,
      allowed_mime_types: null,
    });
  });

  it('creates a bucket with limits', async () => {
    const { client, server } = clientWith({ status: 201, body: photosBucket });

    await client.storage.createBucket('photos', {
      fileSizeLimit: 1_000_000,
      allowedMimeTypes: ['image/*'],
    });

    expect(server.sent[0]?.body).toMatchObject({
      file_size_limit: 1_000_000,
      allowed_mime_types: ['image/*'],
    });
  });

  it('sends only the settings to change, null removing a limit', async () => {
    const { client, server } = clientWith({ status: 200, body: photosBucket });

    await client.storage.updateBucket('photos', { fileSizeLimit: null });

    expect(server.sent[0]?.method).toBe('PUT');
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/bucket/photos');
    expect(server.sent[0]?.body).toEqual({ file_size_limit: null });
  });

  it('reads one bucket and empties it', async () => {
    const { client, server } = clientWith(
      { status: 200, body: photosBucket },
      { status: 200, body: { deleted: 3 } },
    );

    const read = await client.storage.getBucket('photos');
    const emptied = await client.storage.emptyBucket('photos');

    expect(read.data).toEqual(photosBucket);
    expect(emptied.data).toEqual({ deleted: 3 });
    expect(server.sent[1]?.url.pathname).toBe('/storage/v1/bucket/photos/empty');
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

describe('describing files', () => {
  it('sends the cache policy and the metadata, escaping what is not ASCII', async () => {
    const { client, server } = clientWith({ status: 201, body: stored });

    await client.storage.from('photos').upload('cat.jpg', 'x', {
      cacheControl: 'max-age=60',
      metadata: { alt: 'Chat noir à moustaches' },
    });

    expect(server.sent[0]?.headers['cache-control']).toBe('max-age=60');
    expect(server.sent[0]?.headers['x-metadata']).toBe('{"alt":"Chat noir \\u00e0 moustaches"}');
    expect(JSON.parse(server.sent[0]?.headers['x-metadata'] ?? '')).toEqual({
      alt: 'Chat noir à moustaches',
    });
  });

  it('reads the description of a file without its contents', async () => {
    const { client, server } = clientWith({ status: 200, body: stored });

    const { data } = await client.storage.from('photos').info('alice/cat.jpg');

    expect(data).toEqual(stored);
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/info/photos/alice/cat.jpg');
  });
});

describe('moving and copying', () => {
  it('moves into another bucket', async () => {
    const { client, server } = clientWith({ status: 200, body: stored });

    await client.storage
      .from('drafts')
      .move('cat.jpg', 'alice/cat.jpg', { destinationBucket: 'photos' });

    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/move');
    expect(server.sent[0]?.body).toEqual({
      bucket: 'drafts',
      from: 'cat.jpg',
      to: 'alice/cat.jpg',
      to_bucket: 'photos',
    });
  });

  it('copies within the bucket', async () => {
    const { client, server } = clientWith({ status: 201, body: stored });

    await client.storage.from('photos').copy('cat.jpg', 'cat-2.jpg');

    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/copy');
    expect(server.sent[0]?.body).toEqual({ bucket: 'photos', from: 'cat.jpg', to: 'cat-2.jpg' });
  });

  it('deletes several files at once', async () => {
    const { client, server } = clientWith({ status: 200, body: [stored] });

    const { data } = await client.storage.from('photos').remove(['alice/cat.jpg', 'missing.jpg']);

    expect(data).toEqual([stored]);
    expect(server.sent[0]?.method).toBe('DELETE');
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/object/photos');
    expect(server.sent[0]?.body).toEqual({ names: ['alice/cat.jpg', 'missing.jpg'] });
  });
});

describe('signed URLs', () => {
  it('turns the link the server signs into a full URL', async () => {
    const { client, server } = clientWith({
      status: 200,
      body: { signed_url: '/sign/photos/alice/cat.jpg?token=abc' },
    });

    const { data } = await client.storage
      .from('photos')
      .createSignedUrl('alice/cat.jpg', 3600, { download: 'chat.jpg' });

    expect(data?.signedUrl).toBe(
      'https://demo.example.test/storage/v1/sign/photos/alice/cat.jpg?token=abc&download=chat.jpg',
    );
    expect(server.sent[0]?.url.pathname).toBe('/storage/v1/sign/photos/alice/cat.jpg');
    expect(server.sent[0]?.body).toEqual({ expires_in: 3600 });
  });

  it('signs several files and keeps the refusal of each', async () => {
    const { client, server } = clientWith({
      status: 200,
      body: [
        { name: 'a.jpg', signed_url: '/sign/photos/a.jpg?token=a' },
        { name: 'b.jpg', error: 'not_found' },
      ],
    });

    const { data } = await client.storage.from('photos').createSignedUrls(['a.jpg', 'b.jpg'], 60);

    expect(data).toEqual([
      {
        path: 'a.jpg',
        signedUrl: 'https://demo.example.test/storage/v1/sign/photos/a.jpg?token=a',
      },
      { path: 'b.jpg', error: 'not_found' },
    ]);
    expect(server.sent[0]?.body).toEqual({ names: ['a.jpg', 'b.jpg'], expires_in: 60 });
  });

  it('prepares an upload and sends the file with its token', async () => {
    const { client, server } = clientWith(
      {
        status: 200,
        body: { signed_url: '/upload/sign/photos/cat.jpg?token=t0k3n', token: 't0k3n' },
      },
      { status: 201, body: stored },
    );
    const photos = client.storage.from('photos');

    const signed = await photos.createSignedUploadUrl('cat.jpg', { upsert: true });
    const uploaded = await photos.uploadToSignedUrl('cat.jpg', 't0k3n', 'jpg', {
      contentType: 'image/jpeg',
    });

    expect(signed.data).toEqual({
      signedUrl: 'https://demo.example.test/storage/v1/upload/sign/photos/cat.jpg?token=t0k3n',
      token: 't0k3n',
      path: 'cat.jpg',
    });
    expect(server.sent[0]?.body).toEqual({ upsert: true });
    expect(uploaded.data).toEqual(stored);
    expect(server.sent[1]?.method).toBe('PUT');
    expect(server.sent[1]?.url.pathname).toBe('/storage/v1/upload/sign/photos/cat.jpg');
    expect(server.sent[1]?.url.search).toBe('?token=t0k3n');
    expect(server.sent[1]?.headers['content-type']).toBe('image/jpeg');
  });

  it('adds download to a public URL', () => {
    const { client } = clientWith();

    const { data } = client.storage.from('logos').getPublicUrl('logo.svg', { download: true });

    expect(data).toBe('https://demo.example.test/storage/v1/public/logos/logo.svg?download');
  });
});
