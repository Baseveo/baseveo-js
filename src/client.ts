/**
 * Entry point of the Baseveo client: validates the project settings once and wires auth, rest
 * and storage to the same transport, so their requests carry the signed-in user's token.
 * @module
 */
import { z } from 'zod';

import { AuthClient, type SessionStorage } from './auth.js';
import { FunctionsClient } from './functions.js';
import { failure, success, Transport, type Fetch, type Request, type Result } from './http.js';
import { anyRowSchema, FilterBuilder, QueryBuilder, type Send, type SendRows } from './rest.js';
import { RealtimeTokenRoute } from './realtime-token.js';
import { RealtimeClient, type OpenSocket, type TokenSource } from './realtime.js';
import {
  callFunction,
  type CallOptions,
  type FunctionArguments,
  type FunctionDefinition,
  type ResultRow,
} from './rpc.js';
import { StorageClient, type Download } from './storage.js';

const clientOptionsSchema = z.object({
  url: z.url(),
  apiKey: z.string().min(1, 'apiKey must not be empty'),
  storageKey: z.string().min(1).optional(),
  timeout: z.number().positive().optional(),
  transferTimeout: z.number().positive().optional(),
  realtimeTokenUrl: z.string().min(1).optional(),
  accessToken: z.string().min(1).optional(),
});

/** Settings needed to reach a Baseveo project. */
export interface ClientOptions {
  /** Project URL: the gateway's address. */
  url: string;
  /** The project's anon key in apps; the service role key only on servers. */
  apiKey: string;
  /** Where to keep the session between loads, such as `localStorage`. In memory by default. */
  storage?: SessionStorage;
  /** Key of the session in `storage`. Defaults to one per project host. */
  storageKey?: string;
  /**
   * The most a call may last, in milliseconds, unless it sets its own `timeout`. No limit by
   * default. Calls that carry file contents follow `transferTimeout` instead.
   */
  timeout?: number;
  /** The same for `upload`, `uploadToSignedUrl` and `download`, which depend on the file's size. */
  transferTimeout?: number;
  /** `fetch` to use; the global one by default. It should obey the `signal` it is given. */
  fetch?: Fetch;
  /**
   * Opens the realtime WebSocket with the headers it is given, which carry the API key. Required
   * outside a browser, since the key may then be the service_role key, which must never be sent
   * in a URL. Without it, in a browser, the global `WebSocket` takes the key in the URL.
   */
  openSocket?: OpenSocket;
  /**
   * For the pages of an application that keeps its sessions on its server with `@baseveo/ssr`:
   * the route of that application, such as `/realtime-token`, that gives realtime its tokens.
   * Realtime then follows the session of the server's cookie instead of this client's `auth`.
   */
  realtimeTokenUrl?: string;
  /**
   * Acts with this user's token instead of a session of `auth`: in an edge function, the token
   * of its caller. The client never renews it. Without one, requests have the API key's role.
   */
  accessToken?: string | undefined;
}

/** Tables and functions of one exposed schema. */
export interface SchemaClient {
  /**
   * Starts a request on a table. Rows are plain objects; pass a zod schema to check them and
   * get them typed.
   */
  from(table: string): QueryBuilder<Record<string, unknown>>;
  from<Row>(table: string, rowSchema: z.ZodType<Row>): QueryBuilder<Row>;
  /**
   * Calls a Postgres function with named arguments. Pass a zod schema to check the result and
   * get it typed, or a definition written by `baseveo gen types` to type the arguments too.
   * The call is sent when awaited; a function that returns rows takes `select`, filters,
   * `order`, pagination and `single()` before that.
   */
  rpc(
    name: string,
    functionArguments?: FunctionArguments,
    options?: CallOptions,
  ): FilterBuilder<unknown, unknown>;
  rpc<Output>(
    name: string,
    functionArguments: FunctionArguments,
    resultSchema: z.ZodType<Output>,
    options?: CallOptions,
  ): FilterBuilder<ResultRow<Output>, Output>;
  rpc<Arguments extends FunctionArguments, Output>(
    definition: FunctionDefinition<Arguments, Output>,
    functionArguments: Arguments,
    options?: CallOptions,
  ): FilterBuilder<ResultRow<Output>, Output>;
}

/** A configured client for one Baseveo project. */
export interface BaseveoClient extends SchemaClient {
  /** Project URL without a trailing slash, so paths can be appended directly. */
  readonly url: string;
  /** Sign-up, sign-in and the current session. */
  readonly auth: AuthClient;
  /** Tables and functions of another exposed schema than the service's default one. */
  schema(name: string): SchemaClient;
  /** Buckets and files. */
  readonly storage: StorageClient;
  /** Edge functions: TypeScript that runs on the project's server. */
  readonly functions: FunctionsClient;
  /** Row changes pushed as they are committed. */
  readonly realtime: RealtimeClient;
}

/**
 * Creates a client for a Baseveo project.
 * @throws {z.ZodError} when the URL is invalid or the API key is empty.
 */
export function createClient(options: ClientOptions): BaseveoClient {
  const settings = clientOptionsSchema.parse({
    url: options.url,
    apiKey: options.apiKey,
    storageKey: options.storageKey,
    timeout: options.timeout,
    transferTimeout: options.transferTimeout,
    realtimeTokenUrl: options.realtimeTokenUrl,
    accessToken: options.accessToken,
  });
  const url = settings.url.replace(/\/+$/, '');
  const fetch: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const transport = new Transport(url, settings.apiKey, fetch, settings);
  const auth = new AuthClient(
    transport,
    url,
    options.storage,
    settings.storageKey ?? `baseveo-session-${new URL(url).host}`,
  );

  const { accessToken } = settings;
  const tokens: TokenSource =
    accessToken === undefined
      ? auth
      : {
          accessToken: () => Promise.resolve(success(accessToken)),
          onAuthStateChange: () => () => undefined,
        };

  /**
   * Runs perform with the signed-in user's token, or with the API key's role when signed out.
   * Waiting for the token counts in the limits of the request.
   */
  async function asCaller<T>(
    request: Request,
    perform: (request: Request) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    return transport.bounded(request, async (limits) => {
      const token = await tokens.accessToken(limits);
      if (token.error !== null) {
        // Sending without the token would run the request as anonymous and hide the real cause.
        return failure(token.error);
      }
      return perform({
        ...request,
        limits,
        ...(token.data === undefined ? {} : { accessToken: token.data }),
      });
    });
  }
  const sendAsCaller: Send = (request) => asCaller(request, (prepared) => transport.send(prepared));
  const sendRowsAsCaller: SendRows = (request) =>
    asCaller(request, (prepared) => transport.sendForRows(prepared));
  const downloadAsCaller: Download = (request) =>
    asCaller(request, (prepared) => transport.download(prepared));

  /** The tables and functions of schema, or of the service's default one. */
  function schemaClient(schema: string | undefined): SchemaClient {
    const inSchema = schema === undefined ? {} : { schema };

    function from(table: string): QueryBuilder<Record<string, unknown>>;
    function from<Row>(table: string, rowSchema: z.ZodType<Row>): QueryBuilder<Row>;
    function from<Row>(
      table: string,
      rowSchema?: z.ZodType<Row>,
    ): QueryBuilder<Row> | QueryBuilder<Record<string, unknown>> {
      const target = { path: `/rest/v1/${encodeURIComponent(table)}`, ...inSchema };
      return rowSchema === undefined
        ? new QueryBuilder(target, sendRowsAsCaller, anyRowSchema)
        : new QueryBuilder(target, sendRowsAsCaller, rowSchema);
    }

    function rpc(
      name: string,
      functionArguments?: FunctionArguments,
      options?: CallOptions,
    ): FilterBuilder<unknown, unknown>;
    function rpc<Output>(
      name: string,
      functionArguments: FunctionArguments,
      resultSchema: z.ZodType<Output>,
      options?: CallOptions,
    ): FilterBuilder<ResultRow<Output>, Output>;
    function rpc<Arguments extends FunctionArguments, Output>(
      definition: FunctionDefinition<Arguments, Output>,
      functionArguments: Arguments,
      options?: CallOptions,
    ): FilterBuilder<ResultRow<Output>, Output>;
    function rpc<Output>(
      target: string | FunctionDefinition<FunctionArguments, Output>,
      functionArguments: FunctionArguments = {},
      schemaOrOptions?: z.ZodType<Output> | CallOptions,
      options: CallOptions = {},
    ): FilterBuilder<unknown, unknown> {
      if (typeof target !== 'string') {
        const callOptions = isSchema(schemaOrOptions) ? options : (schemaOrOptions ?? {});
        return callFunction(sendRowsAsCaller, target.name, functionArguments, target.returns, {
          ...callOptions,
          ...inSchema,
          argumentsSchema: target.arguments,
        });
      }
      if (isSchema(schemaOrOptions)) {
        return callFunction(sendRowsAsCaller, target, functionArguments, schemaOrOptions, {
          ...options,
          ...inSchema,
        });
      }
      return callFunction(sendRowsAsCaller, target, functionArguments, z.unknown(), {
        ...(schemaOrOptions ?? {}),
        ...inSchema,
      });
    }

    return { from, rpc };
  }

  const realtimeTokens =
    settings.realtimeTokenUrl === undefined
      ? tokens
      : new RealtimeTokenRoute(settings.realtimeTokenUrl, fetch);
  const defaultSchema = schemaClient(undefined);
  return {
    url,
    auth,
    ...defaultSchema,
    schema: schemaClient,
    storage: new StorageClient(url, sendAsCaller, downloadAsCaller),
    functions: new FunctionsClient((request, read) =>
      asCaller(request, (prepared) => transport.exchange(prepared, read)),
    ),
    realtime: new RealtimeClient(url, settings.apiKey, realtimeTokens, options.openSocket),
  };
}

/** Tells a zod schema from call options: only a schema has `safeParse`. */
function isSchema<Output>(
  value: z.ZodType<Output> | CallOptions | undefined,
): value is z.ZodType<Output> {
  return value !== undefined && 'safeParse' in value;
}
