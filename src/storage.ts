/**
 * Files in buckets, through `baseveo-storage` under `/storage/v1`. Who may read or write a file
 * is decided by Postgres policies on `storage.objects`, not here.
 * @module
 */
import { z } from 'zod';

import {
  BaseveoError,
  failure,
  parseWith,
  success,
  type Request,
  type Result,
  type Upload,
} from './http.js';
import type { Send } from './rest.js';

const bucketSchema = z.object({
  id: z.string(),
  public: z.boolean(),
  created_at: z.string(),
});

const storedObjectSchema = z.object({
  bucket: z.string(),
  name: z.string(),
  size: z.number(),
  content_type: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

const signedPathSchema = z.object({
  // A path under /storage/v1, never another origin: it is appended to the project URL.
  signed_path: z.string().startsWith('/signed/'),
  expires_at: z.string(),
});

/** A bucket: a group of files with one visibility. */
export type Bucket = z.output<typeof bucketSchema>;

/** A URL that downloads one file without a key until `expires_at`. */
export interface SignedUrl {
  /** Full URL, to put in a link or an `<img>` tag. Whoever has it can read the file. */
  signed_url: string;
  /** When the URL stops working, as an ISO 8601 date. */
  expires_at: string;
}

/** The description of a stored file. */
export type StoredObject = z.output<typeof storedObjectSchema>;

/** File contents to upload. */
export type FileBody = Blob | BufferSource | string;

/** Sends a request on behalf of the signed-in user and returns the file it answers with. */
export type Download = (request: Request) => Promise<Result<Blob>>;

/** Options of an upload. */
export interface UploadOptions {
  /** Media type; by default the Blob's own type, `text/plain` for a string, else binary. */
  contentType?: string;
  /** Replace the file if it exists, instead of failing with `already_exists`. */
  upsert?: boolean;
}

/** Options of a listing. */
export interface ListOptions {
  /** Keep the files whose path starts with it, such as `alice/`. */
  prefix?: string;
  /** At most this many files, 100 by default and 1000 at most. */
  limit?: number;
  offset?: number;
}

/** Manages buckets and opens one of them. */
export class StorageClient {
  readonly #url: string;
  readonly #send: Send;
  readonly #download: Download;

  constructor(url: string, send: Send, download: Download) {
    this.#url = url;
    this.#send = send;
    this.#download = download;
  }

  /** Works with the files of `bucket`. */
  from(bucket: string): BucketClient {
    return new BucketClient(this.#url, bucket, this.#send, this.#download);
  }

  /** Creates a bucket. Needs the service role key by default. */
  async createBucket(id: string, options: { public?: boolean } = {}): Promise<Result<Bucket>> {
    const response = await this.#send({
      method: 'POST',
      path: '/storage/v1/bucket',
      body: { id, public: options.public ?? false },
    });
    return response.error === null
      ? parseWith(bucketSchema, response.data)
      : failure(response.error);
  }

  /** Lists the buckets. */
  async listBuckets(): Promise<Result<Bucket[]>> {
    const response = await this.#send({ method: 'GET', path: '/storage/v1/bucket' });
    return response.error === null
      ? parseWith(z.array(bucketSchema), response.data)
      : failure(response.error);
  }

  /** Deletes an empty bucket. Needs the service role key by default. */
  async deleteBucket(id: string): Promise<Result<null>> {
    const response = await this.#send({
      method: 'DELETE',
      path: `/storage/v1/bucket/${encodeURIComponent(id)}`,
    });
    return response.error === null ? success(null) : failure(response.error);
  }
}

/** The files of one bucket, addressed by paths such as `alice/photo.png`. */
export class BucketClient {
  readonly #url: string;
  readonly #bucket: string;
  readonly #send: Send;
  readonly #download: Download;

  constructor(url: string, bucket: string, send: Send, download: Download) {
    this.#url = url;
    this.#bucket = bucket;
    this.#send = send;
    this.#download = download;
  }

  /** Stores `body` at `path`. */
  async upload(
    path: string,
    body: FileBody,
    options: UploadOptions = {},
  ): Promise<Result<StoredObject>> {
    const location = this.#location('object', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const upload: Upload = {
      content: body,
      contentType: options.contentType ?? contentTypeOf(body),
    };
    const response = await this.#send({
      method: 'POST',
      path: location.data,
      upload,
      ...(options.upsert === true ? { headers: { 'X-Upsert': 'true' } } : {}),
    });
    return response.error === null
      ? parseWith(storedObjectSchema, response.data)
      : failure(response.error);
  }

  /** Reads the file at `path`. */
  async download(path: string): Promise<Result<Blob>> {
    const location = this.#location('object', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    return this.#download({ method: 'GET', path: location.data });
  }

  /** Deletes the file at `path` and returns its description. */
  async remove(path: string): Promise<Result<StoredObject>> {
    const location = this.#location('object', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({ method: 'DELETE', path: location.data });
    return response.error === null
      ? parseWith(storedObjectSchema, response.data)
      : failure(response.error);
  }

  /** Lists the files the caller may see, by path. */
  async list(options: ListOptions = {}): Promise<Result<StoredObject[]>> {
    const query = new URLSearchParams();
    if (options.prefix !== undefined) {
      query.set('prefix', options.prefix);
    }
    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }
    if (options.offset !== undefined) {
      query.set('offset', String(options.offset));
    }
    const response = await this.#send({
      method: 'GET',
      path: `/storage/v1/list/${encodeURIComponent(this.#bucket)}`,
      query,
    });
    return response.error === null
      ? parseWith(z.array(storedObjectSchema), response.data)
      : failure(response.error);
  }

  /**
   * URL that serves the file without a key, for links and `<img>` tags. It only works in a
   * public bucket; nothing is checked here.
   */
  getPublicUrl(path: string): Result<string> {
    const location = this.#location('public', path);
    return location.error === null ? success(this.#url + location.data) : failure(location.error);
  }

  /**
   * URL that serves the file at `path` without a key for `expiresIn` seconds (1 to 604800, a
   * week), for links and `<img>` tags in a private bucket. The service signs it only if the
   * caller may read the file now; whoever holds the URL can then read it until it expires.
   */
  async createSignedUrl(path: string, expiresIn: number): Promise<Result<SignedUrl>> {
    const location = this.#location('sign', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({
      method: 'POST',
      path: location.data,
      body: { expires_in: expiresIn },
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const signed = parseWith(signedPathSchema, response.data);
    return signed.error === null
      ? success({
          signed_url: `${this.#url}/storage/v1${signed.data.signed_path}`,
          expires_at: signed.data.expires_at,
        })
      : failure(signed.error);
  }

  /**
   * Path of the file under `/storage/v1`. Each segment is escaped, and `.` or `..` segments are
   * refused: the URL parser would resolve them and reach another file or another service.
   */
  #location(route: 'object' | 'public' | 'sign', path: string): Result<string> {
    const segments = path.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      return failure(
        new BaseveoError(
          0,
          'invalid_input',
          `path ${JSON.stringify(path)} has an empty, . or .. segment`,
        ),
      );
    }
    const escaped = segments.map((segment) => encodeURIComponent(segment)).join('/');
    return success(`/storage/v1/${route}/${encodeURIComponent(this.#bucket)}/${escaped}`);
  }
}

function contentTypeOf(body: FileBody): string {
  if (body instanceof Blob && body.type !== '') {
    return body.type;
  }
  return typeof body === 'string' ? 'text/plain;charset=UTF-8' : 'application/octet-stream';
}
