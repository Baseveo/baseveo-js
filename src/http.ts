/**
 * Transport shared by every part of the client: one place that knows how to reach the gateway,
 * which headers it expects and how its errors look.
 * @module
 */
import { z } from 'zod';

/** An error returned by Baseveo, or raised by the client when it could not get an answer. */
export class BaseveoError extends Error {
  /** HTTP status of the response, or 0 when no response arrived. */
  readonly status: number;
  /** Stable machine-readable code, such as `invalid_grant` or `permission_denied`. */
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'BaseveoError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Outcome of a call: either data or an error, never both. Calls do not throw for errors that
 * come from the server or the network, so a single `if (error)` covers every failure.
 */
export type Result<T> = { data: T; error: null } | { data: null; error: BaseveoError };

/** The subset of `fetch` the client relies on, so tests and other runtimes can provide theirs. */
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** Builds a successful result. */
export function success<T>(data: T): Result<T> {
  return { data, error: null };
}

/** Builds a failed result. */
export function failure<T>(error: BaseveoError): Result<T> {
  return { data: null, error };
}

/**
 * Checks a response body against the shape the client expects. A mismatch means the server
 * and the client disagree on the API, which is reported instead of being passed on as data.
 */
export function parseWith<T>(schema: z.ZodType<T>, data: unknown): Result<T> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    return failure(
      new BaseveoError(
        0,
        'invalid_response',
        `unexpected response: ${z.prettifyError(parsed.error)}`,
      ),
    );
  }
  return success(parsed.data);
}

const errorBodySchema = z.object({ error: z.string(), message: z.string() });

/** File contents sent as they are, with their media type. */
export interface Upload {
  content: Blob | BufferSource | string;
  contentType: string;
}

/** What a single call to the gateway needs. */
export interface Request {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path under the project URL, starting with a slash, such as `/rest/v1/todos`. */
  path: string;
  query?: URLSearchParams;
  /** Sent as JSON when present. */
  body?: unknown;
  /** Sent as it is when present, instead of a JSON body. */
  upload?: Upload;
  /** Extra headers, such as `X-Upsert`. */
  headers?: Readonly<Record<string, string>>;
  /** User access token; the API key is used as bearer token without one. */
  accessToken?: string;
}

/** Sends requests to the gateway of one project. */
export class Transport {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #fetch: Fetch;

  constructor(url: string, apiKey: string, fetch: Fetch) {
    this.#url = url;
    this.#apiKey = apiKey;
    this.#fetch = fetch;
  }

  /** Sends a request and returns its decoded JSON body, or `null` for an empty answer. */
  async send(request: Request): Promise<Result<unknown>> {
    const exchanged = await this.#exchange(request, (response) => response.text());
    if (exchanged.error !== null) {
      return failure(exchanged.error);
    }
    const { response, content: text } = exchanged.data;

    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        // A proxy in front of the gateway may answer with HTML; report it as an unreadable answer.
        return failure(
          new BaseveoError(response.status, 'invalid_response', 'the response is not JSON'),
        );
      }
    }
    return response.ok ? success(body) : failure(errorFrom(response.status, body, text));
  }

  /** Sends a request whose successful answer is file contents, returned as a Blob. */
  async download(request: Request): Promise<Result<Blob>> {
    const exchanged = await this.#exchange(request, async (response) =>
      response.ok ? response.blob() : response.text(),
    );
    if (exchanged.error !== null) {
      return failure(exchanged.error);
    }
    const { response, content } = exchanged.data;
    if (content instanceof Blob) {
      return success(content);
    }
    return failure(errorFrom(response.status, parseJsonOrNull(content), content));
  }

  /** Sends the request and reads the answer with `read`, turning a failed connection into an error. */
  async #exchange<Content>(
    request: Request,
    read: (response: Response) => Promise<Content>,
  ): Promise<Result<{ response: Response; content: Content }>> {
    const query = request.query?.toString() ?? '';
    const target = this.#url + request.path + (query === '' ? '' : `?${query}`);
    const headers: Record<string, string> = {
      ...request.headers,
      apikey: this.#apiKey,
      Authorization: `Bearer ${request.accessToken ?? this.#apiKey}`,
    };
    const init: RequestInit = { method: request.method, headers };
    if (request.upload !== undefined) {
      headers['Content-Type'] = request.upload.contentType;
      init.body = request.upload.content;
    } else if (request.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(request.body);
    }

    try {
      const response = await this.#fetch(target, init);
      return success({ response, content: await read(response) });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return failure(new BaseveoError(0, 'network_error', `could not reach Baseveo: ${reason}`));
    }
  }
}

/** Reads the gateway's `{error, message}` answer, or names the error after its status. */
function errorFrom(status: number, body: unknown, text: string): BaseveoError {
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success
    ? new BaseveoError(status, parsed.data.error, parsed.data.message)
    : new BaseveoError(status, `http_${String(status)}`, text);
}

/** Decodes text as JSON, or returns null for anything else, such as an HTML error page. */
function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
