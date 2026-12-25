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
  type RequestOptions,
  type Result,
  type Upload,
} from './http.js';
import type { Send } from './rest.js';

const bucketSchema = z.object({
  id: z.string(),
  public: z.boolean(),
  /** The largest file the bucket takes, in bytes; `null` for the server's own limit. */
  file_size_limit: z.number().nullable(),
  /** Media types the bucket takes, such as `image/png` or `image/*`; `null` for any. */
  allowed_mime_types: z.array(z.string()).nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const storedObjectSchema = z.object({
  bucket: z.string(),
  name: z.string(),
  size: z.number(),
  content_type: z.string(),
  /** Served with the file from a public bucket. */
  cache_control: z.string(),
  /** The JSON object attached at upload. */
  user_metadata: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  updated_at: z.string(),
});

const filePageSchema = z.object({
  objects: z.array(storedObjectSchema),
  /** What `after` takes to read the next page; `null` on the last one. */
  next_after: z.string().nullable(),
});

const signedUrlSchema = z.object({ signed_url: z.string() });

const signedUrlsSchema = z.array(
  z.union([
    z.object({ name: z.string(), signed_url: z.string() }),
    z.object({ name: z.string(), error: z.string() }),
  ]),
);

const signedUploadSchema = z.object({ signed_url: z.string(), token: z.string() });

/** A bucket: a group of files with one visibility. */
export type Bucket = z.output<typeof bucketSchema>;

/** The description of a stored file. */
export type StoredObject = z.output<typeof storedObjectSchema>;

/** A page of files, and where the next one starts. */
export type FilePage = z.output<typeof filePageSchema>;

/** File contents to upload. */
export type FileBody = Blob | BufferSource | string;

/** Sends a request on behalf of the signed-in user and returns the file it answers with. */
export type Download = (request: Request) => Promise<Result<Blob>>;

/** How a file is described when stored. */
export interface FileOptions extends RequestOptions {
  /** Media type; by default the Blob's own type, `text/plain` for a string, else binary. */
  contentType?: string;
  /** `Cache-Control` of public downloads, `max-age=3600` by default. */
  cacheControl?: string;
  /** JSON object attached to the file, at most 4 KiB. */
  metadata?: Record<string, unknown>;
}

/** Options of an upload. */
export interface UploadOptions extends FileOptions {
  /** Replace the file if it exists, instead of failing with `already_exists`. */
  upsert?: boolean;
}

/** Limits of a bucket. */
export interface BucketOptions extends RequestOptions {
  public?: boolean;
  /** The largest file accepted, in bytes; `null` removes the limit. */
  fileSizeLimit?: number | null;
  /** Accepted media types, such as `image/png` or `image/*`; `null` accepts any. */
  allowedMimeTypes?: string[] | null;
}

/** Where `move` and `copy` put the file. */
export interface TransferOptions extends RequestOptions {
  /** Another bucket; the same one by default. */
  destinationBucket?: string;
}

/** A link to one of several files, or why it could not be made. */
export type SignedUrlEntry = { path: string; signedUrl: string } | { path: string; error: string };

/** A link that uploads one file, once, within two hours, and the token it carries. */
export interface SignedUpload {
  signedUrl: string;
  token: string;
  path: string;
}

/** Options of a listing. */
export interface ListOptions extends RequestOptions {
  /** Keep the files whose path starts with it, such as `alice/`. */
  prefix?: string;
  /** At most this many files, 100 by default and 1000 at most. */
  limit?: number;
  offset?: number;
}

/** What files are sorted by. */
export type FileSort = 'name' | 'size' | 'created_at' | 'updated_at';

/** Options of a page of files. */
export interface ListPageOptions extends RequestOptions {
  /** Keep the files whose path starts with it, such as `alice/`. */
  prefix?: string;
  /**
   * Keep the files whose path holds this text after the `prefix`. Every character is literal;
   * case does not count, accents do.
   */
  search?: string;
  /** `name` by default. Files with the same size or date go by name. */
  sort?: FileSort;
  /** `asc` by default. */
  order?: 'asc' | 'desc';
  /** At most this many files, 100 by default and 1000 at most. */
  limit?: number;
  /**
   * The `next_after` of the previous page, read with the same `prefix`, `search`, `sort` and
   * `order`. `null` or nothing for the first page.
   */
  after?: string | null;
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
  async createBucket(id: string, options: BucketOptions = {}): Promise<Result<Bucket>> {
    const response = await this.#send({
      method: 'POST',
      path: '/storage/v1/bucket',
      body: {
        id,
        public: options.public ?? false,
        file_size_limit: options.fileSizeLimit ?? null,
        allowed_mime_types: options.allowedMimeTypes ?? null,
      },
      limits: options,
    });
    return response.error === null
      ? parseWith(bucketSchema, response.data)
      : failure(response.error);
  }

  /** Reads a bucket. */
  async getBucket(id: string, options: RequestOptions = {}): Promise<Result<Bucket>> {
    const response = await this.#send({ method: 'GET', path: bucketPath(id), limits: options });
    return response.error === null
      ? parseWith(bucketSchema, response.data)
      : failure(response.error);
  }

  /** Changes the settings given and keeps the others. Needs the service role key by default. */
  async updateBucket(id: string, options: BucketOptions): Promise<Result<Bucket>> {
    const response = await this.#send({
      method: 'PUT',
      path: bucketPath(id),
      body: {
        public: options.public,
        file_size_limit: options.fileSizeLimit,
        allowed_mime_types: options.allowedMimeTypes,
      },
      limits: options,
    });
    return response.error === null
      ? parseWith(bucketSchema, response.data)
      : failure(response.error);
  }

  /**
   * Deletes every file of the bucket the caller may delete, and says how many. Run it again
   * after a failure: what was deleted stays deleted.
   */
  async emptyBucket(
    id: string,
    options: RequestOptions = {},
  ): Promise<Result<{ deleted: number }>> {
    const response = await this.#send({
      method: 'POST',
      path: `${bucketPath(id)}/empty`,
      limits: options,
    });
    return response.error === null
      ? parseWith(z.object({ deleted: z.number() }), response.data)
      : failure(response.error);
  }

  /** Lists the buckets. */
  async listBuckets(options: RequestOptions = {}): Promise<Result<Bucket[]>> {
    const response = await this.#send({
      method: 'GET',
      path: '/storage/v1/bucket',
      limits: options,
    });
    return response.error === null
      ? parseWith(z.array(bucketSchema), response.data)
      : failure(response.error);
  }

  /** Deletes an empty bucket. Needs the service role key by default. */
  async deleteBucket(id: string, options: RequestOptions = {}): Promise<Result<null>> {
    const response = await this.#send({ method: 'DELETE', path: bucketPath(id), limits: options });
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
    const response = await this.#send({
      method: 'POST',
      path: location.data,
      upload: uploadOf(body, options),
      transfer: true,
      headers: {
        ...fileHeaders(options),
        ...(options.upsert === true ? { 'X-Upsert': 'true' } : {}),
      },
      limits: options,
    });
    return response.error === null
      ? parseWith(storedObjectSchema, response.data)
      : failure(response.error);
  }

  /** Describes the file at `path` without downloading it. */
  async info(path: string, options: RequestOptions = {}): Promise<Result<StoredObject>> {
    const location = this.#location('info', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({ method: 'GET', path: location.data, limits: options });
    return response.error === null
      ? parseWith(storedObjectSchema, response.data)
      : failure(response.error);
  }

  /**
   * Renames the file at `from` to `to`, in this bucket or `destinationBucket`. Needs the right to
   * update its row.
   */
  async move(
    from: string,
    to: string,
    options: TransferOptions = {},
  ): Promise<Result<StoredObject>> {
    return this.#transfer('/storage/v1/move', from, to, options);
  }

  /** Copies the file at `from` to `to`; the copy has its own contents. */
  async copy(
    from: string,
    to: string,
    options: TransferOptions = {},
  ): Promise<Result<StoredObject>> {
    return this.#transfer('/storage/v1/copy', from, to, options);
  }

  /**
   * Link that serves the file to anyone for `expiresIn` seconds (7 days at most), as long as it
   * is not replaced or deleted. The caller must be able to read the file. With `download`, the
   * browser saves the file, under that name if it is a string.
   */
  async createSignedUrl(
    path: string,
    expiresIn: number,
    options: { download?: boolean | string } & RequestOptions = {},
  ): Promise<Result<{ signedUrl: string }>> {
    const location = this.#location('sign', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({
      method: 'POST',
      path: location.data,
      body: { expires_in: expiresIn },
      limits: options,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const signed = parseWith(signedUrlSchema, response.data);
    return signed.error === null
      ? success({ signedUrl: this.#absolute(signed.data.signed_url, options.download) })
      : failure(signed.error);
  }

  /** Links to several files at once; a file the caller cannot read gets an `error` instead. */
  async createSignedUrls(
    paths: string[],
    expiresIn: number,
    options: RequestOptions = {},
  ): Promise<Result<SignedUrlEntry[]>> {
    const response = await this.#send({
      method: 'POST',
      path: `/storage/v1/sign/${encodeURIComponent(this.#bucket)}`,
      body: { names: paths, expires_in: expiresIn },
      limits: options,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const signed = parseWith(signedUrlsSchema, response.data);
    if (signed.error !== null) {
      return failure(signed.error);
    }
    return success(
      signed.data.map((entry) =>
        'signed_url' in entry
          ? { path: entry.name, signedUrl: this.#absolute(entry.signed_url, undefined) }
          : { path: entry.name, error: entry.error },
      ),
    );
  }

  /**
   * Link that uploads one file at `path`, once, within two hours. The upload runs as the caller
   * of this method, so policies decide when the file arrives. Hand the link or the token to the
   * client that sends the file.
   */
  async createSignedUploadUrl(
    path: string,
    options: { upsert?: boolean } & RequestOptions = {},
  ): Promise<Result<SignedUpload>> {
    const location = this.#location('upload/sign', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({
      method: 'POST',
      path: location.data,
      body: { upsert: options.upsert ?? false },
      limits: options,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const signed = parseWith(signedUploadSchema, response.data);
    return signed.error === null
      ? success({
          signedUrl: this.#absolute(signed.data.signed_url, undefined),
          token: signed.data.token,
          path,
        })
      : failure(signed.error);
  }

  /** Uploads `body` at `path` with a token from `createSignedUploadUrl`. */
  async uploadToSignedUrl(
    path: string,
    token: string,
    body: FileBody,
    options: FileOptions = {},
  ): Promise<Result<StoredObject>> {
    const location = this.#location('upload/sign', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({
      method: 'PUT',
      path: location.data,
      query: new URLSearchParams({ token }),
      upload: uploadOf(body, options),
      transfer: true,
      headers: fileHeaders(options),
      limits: options,
    });
    return response.error === null
      ? parseWith(storedObjectSchema, response.data)
      : failure(response.error);
  }

  /** Reads the file at `path`. */
  async download(path: string, options: RequestOptions = {}): Promise<Result<Blob>> {
    const location = this.#location('object', path);
    if (location.error !== null) {
      return failure(location.error);
    }
    return this.#download({ method: 'GET', path: location.data, transfer: true, limits: options });
  }

  /**
   * Deletes the file at `path` and returns its description. Given up to 1000 paths, deletes
   * those the caller may delete and returns theirs; the others are left without an error.
   */
  async remove(path: string, options?: RequestOptions): Promise<Result<StoredObject>>;
  async remove(paths: string[], options?: RequestOptions): Promise<Result<StoredObject[]>>;
  async remove(
    target: string | string[],
    options: RequestOptions = {},
  ): Promise<Result<StoredObject | StoredObject[]>> {
    if (Array.isArray(target)) {
      const response = await this.#send({
        method: 'DELETE',
        path: `/storage/v1/object/${encodeURIComponent(this.#bucket)}`,
        body: { names: target },
        limits: options,
      });
      return response.error === null
        ? parseWith(z.array(storedObjectSchema), response.data)
        : failure(response.error);
    }
    const location = this.#location('object', target);
    if (location.error !== null) {
      return failure(location.error);
    }
    const response = await this.#send({ method: 'DELETE', path: location.data, limits: options });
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
      limits: options,
    });
    return response.error === null
      ? parseWith(z.array(storedObjectSchema), response.data)
      : failure(response.error);
  }

  /**
   * Searches and sorts the files the caller may see, page by page. A file is neither repeated
   * nor skipped because others come or go between two pages; one whose own sort value changes may be.
   */
  async listPage(options: ListPageOptions = {}): Promise<Result<FilePage>> {
    // Always sent: without any of the page's own parameters, the server answers with an array.
    const query = new URLSearchParams({ sort: options.sort ?? 'name' });
    for (const name of ['prefix', 'search', 'order', 'limit', 'after'] as const) {
      const value = options[name];
      if (value !== undefined && value !== null) {
        query.set(name, String(value));
      }
    }
    const response = await this.#send({
      method: 'GET',
      path: `/storage/v1/list/${encodeURIComponent(this.#bucket)}`,
      query,
      limits: options,
    });
    return response.error === null
      ? parseWith(filePageSchema, response.data)
      : failure(response.error);
  }

  /**
   * URL that serves the file without a key, for links and `<img>` tags. It only works in a
   * public bucket; nothing is checked here.
   */
  getPublicUrl(path: string, options: { download?: boolean | string } = {}): Result<string> {
    const location = this.#location('public', path);
    return location.error === null
      ? success(withDownload(this.#url + location.data, options.download))
      : failure(location.error);
  }

  async #transfer(
    route: string,
    from: string,
    to: string,
    options: TransferOptions,
  ): Promise<Result<StoredObject>> {
    const response = await this.#send({
      method: 'POST',
      path: route,
      body: {
        bucket: this.#bucket,
        from,
        to,
        ...(options.destinationBucket === undefined
          ? {}
          : { to_bucket: options.destinationBucket }),
      },
      limits: options,
    });
    return response.error === null
      ? parseWith(storedObjectSchema, response.data)
      : failure(response.error);
  }

  /** Turns a link the server gives, relative to `/storage/v1`, into a full URL. */
  #absolute(relative: string, download: boolean | string | undefined): string {
    return withDownload(`${this.#url}/storage/v1${relative}`, download);
  }

  /**
   * Path of the file under `/storage/v1`. Each segment is escaped, and `.` or `..` segments are
   * refused: the URL parser would resolve them and reach another file or another service.
   */
  #location(
    route: 'object' | 'public' | 'info' | 'sign' | 'upload/sign',
    path: string,
  ): Result<string> {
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

function bucketPath(id: string): string {
  return `/storage/v1/bucket/${encodeURIComponent(id)}`;
}

function uploadOf(body: FileBody, options: FileOptions): Upload {
  return { content: body, contentType: options.contentType ?? contentTypeOf(body) };
}

/** Headers that describe an uploaded file. */
function fileHeaders(options: FileOptions): Record<string, string> {
  return {
    ...(options.cacheControl === undefined ? {} : { 'Cache-Control': options.cacheControl }),
    ...(options.metadata === undefined ? {} : { 'X-Metadata': asciiJSON(options.metadata) }),
  };
}

/**
 * JSON with every character outside ASCII escaped as \uXXXX, since header values cannot carry
 * them reliably.
 */
function asciiJSON(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Adds `download` to a URL: the browser then saves the file, under `download` if it is a name. */
function withDownload(url: string, download: boolean | string | undefined): string {
  if (download === undefined || download === false) {
    return url;
  }
  const separator = url.includes('?') ? '&' : '?';
  return download === true
    ? `${url}${separator}download`
    : `${url}${separator}download=${encodeURIComponent(download)}`;
}

function contentTypeOf(body: FileBody): string {
  if (body instanceof Blob && body.type !== '') {
    return body.type;
  }
  return typeof body === 'string' ? 'text/plain;charset=UTF-8' : 'application/octet-stream';
}
