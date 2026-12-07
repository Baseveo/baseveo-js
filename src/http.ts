/**
 * Transport shared by every part of the client: one place that knows how to reach the gateway,
 * which headers it expects and how its errors look.
 * @module
 */
import { z } from 'zod';

/**
 * What the server says about an error beyond its code and message (decision 0016 of
 * baseveo-docs). Every field is present only when the server sent it; the services' READMEs list
 * which reasons each one gives.
 */
export interface ErrorDetails {
  /** The precise case, in snake_case, such as `unknown_column` or `token_expired`. */
  reason?: string;
  /** The part of the request at fault: a query parameter, a body field, a header or `body`. */
  parameter?: string;
  /** The 1-based character of the parameter, body or SQL script where reading failed. */
  position?: number;
  /** The values that would have been accepted. */
  expected?: readonly string[];
  /** The accepted value closest to what was sent. */
  suggestion?: string;
  /**
   * The SQLSTATE of a Postgres error, such as `23505`. The server sends it as `code`, which the
   * client already uses for the error's own name.
   */
  sqlState?: string;
  /** Postgres's detail, sent only to the service role or for a `RAISE EXCEPTION`. */
  detail?: string;
  hint?: string;
  table?: string;
  column?: string;
  constraint?: string;
  /** The columns of the constraint at fault. */
  columns?: readonly string[];
}

/** An error returned by Baseveo, or raised by the client when it could not get an answer. */
export class BaseveoError extends Error {
  /** HTTP status of the response, or 0 when no response arrived. */
  readonly status: number;
  /** Stable machine-readable code, such as `invalid_grant` or `permission_denied`. */
  readonly code: string;
  /** The server's details about the error; empty for errors raised by the client. */
  readonly details: ErrorDetails;
  /**
   * The ID the gateway gave the request, which finds it in the logs of every service: worth
   * reporting with an `internal_error`. Absent when no answer arrived.
   */
  readonly requestId?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    details: ErrorDetails = {},
    requestId?: string,
  ) {
    super(message);
    this.name = 'BaseveoError';
    this.status = status;
    this.code = code;
    this.details = details;
    if (requestId !== undefined) {
      this.requestId = requestId;
    }
  }
}

// A detail of an unexpected type is dropped rather than failing the whole error: the code and
// message still tell the caller what went wrong.
const lenientString = z.string().optional().catch(undefined);
const lenientStrings = z.array(z.string()).optional().catch(undefined);

const detailsSchema = z.object({
  reason: lenientString,
  parameter: lenientString,
  position: z.number().int().positive().optional().catch(undefined),
  expected: lenientStrings,
  suggestion: lenientString,
  detail: lenientString,
  hint: lenientString,
  table: lenientString,
  column: lenientString,
  constraint: lenientString,
  columns: lenientStrings,
});

/**
 * Reads the optional fields of an error body or realtime error message. `sqlState` is read from
 * `code` only when the caller says `code` holds one: in realtime messages it is the error's name.
 */
export function detailsFrom(body: unknown, codeIsSqlState: boolean): ErrorDetails {
  const parsed = detailsSchema.safeParse(body);
  if (!parsed.success) {
    return {};
  }
  const details: ErrorDetails = {};
  for (const [name, value] of Object.entries(parsed.data)) {
    if (value !== undefined) {
      Object.assign(details, { [name]: value });
    }
  }
  if (codeIsSqlState) {
    const sqlState = lenientString.parse(
      typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined,
    );
    if (sqlState !== undefined) {
      details.sqlState = sqlState;
    }
  }
  return details;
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

/** A decoded JSON answer with the rows range the REST service reports. */
export interface RowsReply {
  body: unknown;
  /** Such as `0-19/134`; null when the answer has none. */
  contentRange: string | null;
}

/** What a single call to the gateway needs. */
export interface Request {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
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
    const reply = await this.sendForRows(request);
    return reply.error === null ? success(reply.data.body) : failure(reply.error);
  }

  /** Sends a request like `send`, and also returns the `Content-Range` of the answer. */
  async sendForRows(request: Request): Promise<Result<RowsReply>> {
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
          new BaseveoError(
            response.status,
            'invalid_response',
            'the response is not JSON',
            {},
            requestIdOf(response),
          ),
        );
      }
    }
    return response.ok
      ? success({ body, contentRange: response.headers.get('Content-Range') })
      : failure(errorFrom(response, body, text));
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
    return failure(errorFrom(response, parseJsonOrNull(content), content));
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
function errorFrom(response: Response, body: unknown, text: string): BaseveoError {
  const { status } = response;
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success
    ? new BaseveoError(
        status,
        parsed.data.error,
        parsed.data.message,
        detailsFrom(body, true),
        requestIdOf(response),
      )
    : new BaseveoError(status, `http_${String(status)}`, text, {}, requestIdOf(response));
}

/** The gateway's `X-Request-Id`, or undefined when an answer came from somewhere else. */
function requestIdOf(response: Response): string | undefined {
  return response.headers.get('X-Request-Id') ?? undefined;
}

/** Decodes text as JSON, or returns null for anything else, such as an HTML error page. */
function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
