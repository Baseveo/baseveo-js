/**
 * Calls of edge functions through the gateway, at `/functions/v1/{name}`: TypeScript that runs on
 * the project's server. For Postgres functions, see `rpc`.
 * @module
 */
import { z } from 'zod';

import {
  BaseveoError,
  errorFrom,
  failure,
  FunctionError,
  parseJsonOrNull,
  parseWith,
  success,
  type Request,
  type RequestOptions,
  type Result,
  type Upload,
} from './http.js';

/** A response and what was read of it. */
export interface Exchanged<Content> {
  response: Response;
  content: Content;
}

/** Sends a request as the signed-in user, reads the answer with `read`, within its limits. */
export type Exchange = <Content>(
  request: Request,
  read: (response: Response) => Promise<Content>,
) => Promise<Result<Exchanged<Content>>>;

/**
 * What a function receives: text, a file, a form or bytes as they are, with their usual
 * `Content-Type`, and any other value as JSON.
 */
export type FunctionBody = unknown;

/** How to call a function. */
export interface InvokeOptions extends RequestOptions {
  /** `POST` by default. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** What follows the function's name, such as `/orders/12`. Each segment is escaped. */
  path?: string;
  query?: Readonly<Record<string, string | number | boolean>> | URLSearchParams;
  /**
   * The function's own headers. In a browser, the project must allow them in
   * `CORS_ALLOWED_HEADERS`. Those that say who calls are refused: the client writes them.
   */
  headers?: Readonly<Record<string, string>>;
  body?: FunctionBody;
}

/** How to call a function that runs in the background. */
export interface EnqueueOptions extends InvokeOptions {
  /** When to run it, at most 30 days ahead. Only with the service role key. */
  runAt?: Date;
}

const queuedSchema = z.object({ id: z.string(), status: z.literal('queued') });

/** A call that waits for its turn. */
export type QueuedCall = z.output<typeof queuedSchema>;

const executionSchema = z.object({
  id: z.string(),
  function: z.string(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  version: z.number().nullable(),
  /** Why it failed, such as `function_timeout`. */
  error: z.string().nullable(),
  /** The status the function answered with. */
  response_status: z.number().nullable(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
});

/** What became of a call in the background. Its answer is not kept: the function stores it. */
export type FunctionExecution = z.output<typeof executionSchema>;

const namePattern = /^[a-z][a-z0-9-]{0,62}$/;
const reservedNames: readonly string[] = ['admin', 'executions', 'healthz', 'readyz'];

/** The headers that say who calls or how, which the client and the gateway write. */
const reservedHeader =
  /^(apikey|authorization|cookie|prefer|x-request-id|x-forwarded-.*|baseveo-.*)$/i;

/** The errors of the platform: the function gave no answer of its own. */
const platformErrors: readonly string[] = [
  'function_busy',
  'function_error',
  'function_crashed',
  'function_timeout',
  'function_loop',
  'function_not_found',
  'functions_unavailable',
  'payload_too_large',
];

/** Calls the project's edge functions. */
export class FunctionsClient {
  readonly #exchange: Exchange;

  constructor(exchange: Exchange) {
    this.#exchange = exchange;
  }

  /**
   * Calls a function, once, and reads its answer after its `Content-Type`: JSON is decoded, text
   * is a string, an empty answer is `null`, and anything else a `Blob`. Pass a zod schema to
   * check the answer and get it typed.
   *
   * An error status that the function chose is a `FunctionError`, whose `body` holds the answer.
   */
  async invoke(name: string, options?: InvokeOptions): Promise<Result<unknown>>;
  async invoke<Output>(
    name: string,
    schema: z.ZodType<Output>,
    options?: InvokeOptions,
  ): Promise<Result<Output>>;
  async invoke<Output>(
    name: string,
    schemaOrOptions: z.ZodType<Output> | InvokeOptions = {},
    options: InvokeOptions = {},
  ): Promise<Result<unknown>> {
    const schema = isSchema(schemaOrOptions) ? schemaOrOptions : undefined;
    const answer = await this.#call(
      name,
      isSchema(schemaOrOptions) ? options : schemaOrOptions,
      {},
      readContent,
    );
    if (answer.error !== null) {
      return failure(answer.error);
    }
    const { response, content } = answer.data;
    if (!response.ok) {
      return failure(answerError(response, content));
    }
    return schema === undefined
      ? content
      : content.error === null
        ? parseWith(schema, content.data)
        : content;
  }

  /**
   * Calls a function and returns the `Response` as soon as it starts, for an answer to read as it
   * comes, such as server-sent events. `timeout` covers the wait for its start only; `signal`
   * also stops the reading, and so the function.
   */
  async stream(name: string, options: InvokeOptions = {}): Promise<Result<Response>> {
    const answer = await this.#call(
      name,
      { ...options, signal: undefined },
      { stream: options.signal },
      (response) => (response.ok ? Promise.resolve(undefined) : readContent(response)),
    );
    if (answer.error !== null) {
      return failure(answer.error);
    }
    const { response, content } = answer.data;
    return content === undefined ? success(response) : failure(answerError(response, content));
  }

  /**
   * Asks for a call that nobody waits for, and returns once it is recorded. It runs at most once,
   * as the user who asked. `execution` tells what became of it.
   */
  async enqueue(name: string, options: EnqueueOptions = {}): Promise<Result<QueuedCall>> {
    const { runAt, ...call } = options;
    if (runAt !== undefined && Number.isNaN(runAt.getTime())) {
      return failure(invalid('runAt is not a date'));
    }
    const headers = {
      Prefer: 'respond-async',
      ...(runAt === undefined
        ? {}
        : { 'Baseveo-Run-At': runAt.toISOString().replace(/\.\d+Z$/, 'Z') }),
    };
    const answer = await this.#call(name, call, { headers }, readContent);
    if (answer.error !== null) {
      return failure(answer.error);
    }
    const { response, content } = answer.data;
    if (!response.ok) {
      return failure(answerError(response, content));
    }
    return content.error === null ? parseWith(queuedSchema, content.data) : content;
  }

  /** What became of a call that `enqueue` recorded. Only the user who asked for it sees it. */
  async execution(id: string, options: RequestOptions = {}): Promise<Result<FunctionExecution>> {
    if (id === '' || id === '.' || id === '..') {
      return failure(invalid('the identifier of the call is not valid'));
    }
    const answer = await this.#exchange(
      {
        method: 'GET',
        path: `/functions/v1/executions/${encodeURIComponent(id)}`,
        limits: options,
      },
      readContent,
    );
    if (answer.error !== null) {
      return failure(answer.error);
    }
    const { response, content } = answer.data;
    if (!response.ok) {
      return failure(answerError(response, content));
    }
    return content.error === null ? parseWith(executionSchema, content.data) : content;
  }

  async #call<Content>(
    name: string,
    options: InvokeOptions,
    own: { headers?: Record<string, string>; stream?: AbortSignal | undefined },
    read: (response: Response) => Promise<Content>,
  ): Promise<Result<Exchanged<Content>>> {
    const request = requestOf(name, options);
    if (request.error !== null) {
      return failure(request.error);
    }
    return this.#exchange(
      {
        ...request.data,
        headers: { ...request.data.headers, ...own.headers },
        ...(own.stream === undefined ? {} : { streamSignal: own.stream }),
      },
      read,
    );
  }
}

/** Checks the options and writes the request. */
function requestOf(name: string, options: InvokeOptions): Result<Request> {
  if (!namePattern.test(name) || reservedNames.includes(name)) {
    return failure(invalid(`${JSON.stringify(name)} cannot be the name of a function`));
  }
  const segments = (options.path ?? '').replace(/^\//, '').split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return failure(invalid(`path ${JSON.stringify(options.path)} has a . or .. segment`));
  }
  const refused = Object.keys(options.headers ?? {}).find((header) => reservedHeader.test(header));
  if (refused !== undefined) {
    return failure(invalid(`the header ${refused} is written by the client`));
  }
  const method = options.method ?? 'POST';
  if (method === 'GET' && options.body !== undefined) {
    return failure(invalid('a GET call has no body: use query or another method'));
  }
  const upload = options.body === undefined ? undefined : uploadOf(options.body);
  if (upload !== undefined && upload.error !== null) {
    return failure(upload.error);
  }
  const suffix = segments.map(encodeURIComponent).join('/');
  return success({
    method,
    path: `/functions/v1/${name}${suffix === '' ? '' : `/${suffix}`}`,
    ...(options.query === undefined ? {} : { query: queryOf(options.query) }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(upload === undefined ? {} : { upload: upload.data }),
    limits: { signal: options.signal, timeout: options.timeout },
  });
}

function queryOf(query: NonNullable<InvokeOptions['query']>): URLSearchParams {
  return query instanceof URLSearchParams
    ? query
    : new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]));
}

function uploadOf(body: unknown): Result<Upload> {
  if (typeof body === 'string') {
    return success({ content: body, contentType: 'text/plain;charset=UTF-8' });
  }
  if (body instanceof FormData || body instanceof URLSearchParams) {
    // fetch writes the type, with the boundary it draws for a form.
    return success({ content: body });
  }
  if (body instanceof Blob) {
    return success({ content: body, contentType: body.type || 'application/octet-stream' });
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return success({ content: body as BufferSource, contentType: 'application/octet-stream' });
  }
  if (body instanceof ReadableStream) {
    // Browsers do not send one everywhere, and JSON would silently make it {}.
    return failure(invalid('a stream cannot be sent: give a Blob or bytes'));
  }
  try {
    // JSON.stringify returns undefined for a function or a symbol, whatever its type says.
    const text = JSON.stringify(body) as string | undefined;
    if (text !== undefined) {
      return success({ content: text, contentType: 'application/json' });
    }
  } catch (error: unknown) {
    return failure(
      invalid(`the body is not JSON: ${error instanceof Error ? error.message : String(error)}`),
    );
  }
  return failure(invalid('the body is not JSON'));
}

/** Reads an answer after its type. */
async function readContent(response: Response): Promise<Result<unknown>> {
  const contentType = (response.headers.get('Content-Type') ?? '').split(';')[0] ?? '';
  const type = contentType.trim().toLowerCase();
  const isJson = type === 'application/json' || type.endsWith('+json');
  if (!isJson && type !== '' && !type.startsWith('text/')) {
    return success(await response.blob());
  }
  const text = await response.text();
  if (text === '') {
    return success(null);
  }
  if (!isJson) {
    return success(text);
  }
  const body = parseJsonOrNull(text);
  return body === null && text.trim() !== 'null'
    ? failure(new BaseveoError(response.status, 'invalid_response', 'the response is not JSON'))
    : success(body);
}

/** The error of an answer: the platform's, or one that the function chose. */
function answerError(response: Response, content: Result<unknown>): BaseveoError {
  const body = content.error === null ? content.data : null;
  const text =
    typeof body === 'string' ? body : `the answer has the status ${String(response.status)}`;
  const error = errorFrom(response, body, text);
  const ran = response.headers.has('Baseveo-Function-Version');
  return ran && !platformErrors.includes(error.code) ? new FunctionError(error, body) : error;
}

function invalid(message: string): BaseveoError {
  return new BaseveoError(0, 'invalid_input', message);
}

/** Tells a zod schema from options: only a schema has `safeParse`. */
function isSchema<Output>(value: z.ZodType<Output> | InvokeOptions): value is z.ZodType<Output> {
  return 'safeParse' in value;
}
