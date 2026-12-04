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

/** What a single call to the gateway needs. */
export interface Request {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path under the project URL, starting with a slash, such as `/rest/v1/todos`. */
  path: string;
  query?: URLSearchParams;
  /** Sent as JSON when present. */
  body?: unknown;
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
    const query = request.query?.toString() ?? '';
    const target = this.#url + request.path + (query === '' ? '' : `?${query}`);
    const headers: Record<string, string> = {
      apikey: this.#apiKey,
      Authorization: `Bearer ${request.accessToken ?? this.#apiKey}`,
    };
    const init: RequestInit = { method: request.method, headers };
    if (request.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(request.body);
    }

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(target, init);
      text = await response.text();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return failure(new BaseveoError(0, 'network_error', `could not reach Baseveo: ${reason}`));
    }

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

    if (!response.ok) {
      const parsed = errorBodySchema.safeParse(body);
      return failure(
        parsed.success
          ? new BaseveoError(response.status, parsed.data.error, parsed.data.message)
          : new BaseveoError(response.status, `http_${String(response.status)}`, text),
      );
    }
    return success(body);
  }
}
