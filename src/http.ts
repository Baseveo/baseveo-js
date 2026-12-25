/**
 * Transport shared by every part of the client: one place that knows how to reach the gateway,
 * which headers it expects and how its errors look.
 * @module
 */
import { z } from 'zod';

/**
 * What the server says about an error beyond its code and message. Every field is present only when the server sent it; the services' READMEs list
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

/** An error status that an edge function chose, as opposed to an error of the platform. */
export class FunctionError extends BaseveoError {
  /** The answer, decoded after its type: a JSON value, a string, a `Blob` or `null`. */
  readonly body: unknown;

  constructor(error: BaseveoError, body: unknown) {
    super(error.status, error.code, error.message, error.details, error.requestId);
    this.name = 'FunctionError';
    this.body = body;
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

/** How long a call may last, and what cancels it. Every method that calls the server takes them. */
export interface RequestOptions {
  /**
   * Cancels the call, which then returns the error `aborted`. A signal made by
   * `AbortSignal.timeout` gives `timeout`.
   */
  signal?: AbortSignal | undefined;
  /**
   * The most the whole call may last, in milliseconds, from the renewal of the session to the
   * end of the answer; it then returns the error `timeout`. Takes the place of the client's
   * `timeout` or `transferTimeout`; `Infinity` lifts it.
   */
  timeout?: number | undefined;
}

/** The timeouts of the calls that do not set their own; none when left out. */
export interface DefaultTimeouts {
  timeout?: number | undefined;
  /** For the calls that carry file contents. */
  transferTimeout?: number | undefined;
}

/** Longer delays overflow the timers of browsers and Node, which then fire at once. */
const longestDelay = 2 ** 31 - 1;

/** The error of a call that signal ended. */
export function interruption(signal: AbortSignal): BaseveoError {
  const reason: unknown = signal.reason;
  if (reason instanceof BaseveoError) {
    return reason;
  }
  return reason instanceof Error && reason.name === 'TimeoutError'
    ? new BaseveoError(0, 'timeout', 'no complete answer before the signal timed out')
    : new BaseveoError(0, 'aborted', 'the call was cancelled');
}

/**
 * Returns the result of work, or the error of signal as soon as it aborts. Work then goes on
 * unheard, so it may be shared with other callers. Nothing starts once signal has aborted.
 */
export async function unlessInterrupted<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<Result<T>>,
): Promise<Result<T>> {
  if (signal === undefined) {
    return work();
  }
  if (signal.aborted) {
    return failure(interruption(signal));
  }
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<Result<T>>((resolve) => {
    onAbort = () => {
      resolve(failure(interruption(signal)));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([interrupted, work()]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** File contents sent as they are, with their media type. */
export interface Upload {
  content: Blob | BufferSource | string | FormData | URLSearchParams;
  /** Left out when `fetch` writes it, as for a form. */
  contentType?: string;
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
  /** Set for file contents, whose default timeout is `transferTimeout`. */
  transfer?: boolean;
  limits?: RequestOptions;
  /**
   * Cancels the call like the signal of limits, and also the reading of an answer that the caller
   * reads by itself, after the end of the call.
   */
  streamSignal?: AbortSignal;
}

/** Sends requests to the gateway of one project. */
export class Transport {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #fetch: Fetch;
  readonly #timeouts: DefaultTimeouts;

  constructor(url: string, apiKey: string, fetch: Fetch, timeouts: DefaultTimeouts = {}) {
    this.#url = url;
    this.#apiKey = apiKey;
    this.#fetch = fetch;
    this.#timeouts = timeouts;
  }

  /**
   * Runs operation within the limits of request. Operation gives the limits it receives to every
   * request and wait it is made of: they share one signal and one timeout.
   */
  async bounded<T>(
    request: Pick<Request, 'limits' | 'transfer'>,
    operation: (limits: RequestOptions) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const signal = request.limits?.signal;
    const timeout =
      request.limits?.timeout ??
      (request.transfer === true ? this.#timeouts.transferTimeout : this.#timeouts.timeout) ??
      Infinity;
    if (!(timeout > 0)) {
      return failure(
        new BaseveoError(0, 'invalid_input', `timeout ${String(timeout)} is not above 0`),
      );
    }
    if (signal?.aborted === true) {
      return failure(interruption(signal));
    }
    if (timeout === Infinity) {
      return operation({ signal, timeout });
    }

    const controller = new AbortController();
    const forward = (): void => {
      controller.abort(signal === undefined ? undefined : interruption(signal));
    };
    const timer = setTimeout(
      () => {
        controller.abort(
          new BaseveoError(0, 'timeout', `no complete answer within ${String(timeout)} ms`),
        );
      },
      Math.min(timeout, longestDelay),
    );
    signal?.addEventListener('abort', forward, { once: true });
    try {
      return await operation({ signal: controller.signal, timeout: Infinity });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    }
  }

  /** Sends a request and returns its decoded JSON body, or `null` for an empty answer. */
  async send(request: Request): Promise<Result<unknown>> {
    const reply = await this.sendForRows(request);
    return reply.error === null ? success(reply.data.body) : failure(reply.error);
  }

  /** Sends a request like `send`, and also returns the `Content-Range` of the answer. */
  async sendForRows(request: Request): Promise<Result<RowsReply>> {
    const exchanged = await this.exchange(request, (response) => response.text());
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
    const exchanged = await this.exchange(request, async (response) =>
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

  /**
   * Sends the request, once, and reads the answer with `read`, turning a failed connection into
   * an error. The limits of the request hold until the answer is read.
   */
  async exchange<Content>(
    request: Request,
    read: (response: Response) => Promise<Content>,
  ): Promise<Result<{ response: Response; content: Content }>> {
    return this.bounded(request, ({ signal: limit }) => {
      const signals = [limit, request.streamSignal].filter((signal) => signal !== undefined);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      return unlessInterrupted(signal, () => this.#fetchAndRead(request, signal, read));
    });
  }

  async #fetchAndRead<Content>(
    request: Request,
    signal: AbortSignal | undefined,
    read: (response: Response) => Promise<Content>,
  ): Promise<Result<{ response: Response; content: Content }>> {
    const query = request.query?.toString() ?? '';
    const target = this.#url + request.path + (query === '' ? '' : `?${query}`);
    const headers: Record<string, string> = {
      ...request.headers,
      apikey: this.#apiKey,
      Authorization: `Bearer ${request.accessToken ?? this.#apiKey}`,
    };
    const init: RequestInit = {
      method: request.method,
      headers,
      ...(signal === undefined ? {} : { signal }),
    };
    if (request.upload !== undefined) {
      // A header of the caller says more than the type of the value.
      if (request.upload.contentType !== undefined && !new Headers(headers).has('Content-Type')) {
        headers['Content-Type'] = request.upload.contentType;
      }
      init.body = request.upload.content;
    } else if (request.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(request.body);
    }

    try {
      const response = await this.#fetch(target, init);
      if (signal?.aborted === true) {
        // A fetch that ignores the signal answered too late: nobody reads the body.
        await response.body?.cancel();
        return failure(interruption(signal));
      }
      return success({ response, content: await read(response) });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return failure(new BaseveoError(0, 'network_error', `could not reach Baseveo: ${reason}`));
    }
  }
}

/** Reads the gateway's `{error, message}` answer, or names the error after its status. */
export function errorFrom(response: Response, body: unknown, text: string): BaseveoError {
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
export function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
