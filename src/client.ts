/**
 * Entry point of the Baseveo client: validates the project settings once and wires auth, rest
 * and storage to the same transport, so their requests carry the signed-in user's token.
 * @module
 */
import { z } from 'zod';

import { AuthClient, type SessionStorage } from './auth.js';
import { failure, Transport, type Fetch, type Request, type Result } from './http.js';
import { anyRowSchema, QueryBuilder, type Send, type SendRows } from './rest.js';
import { openWebSocket, RealtimeClient, type OpenSocket } from './realtime.js';
import { callFunction, type FunctionArguments, type FunctionDefinition } from './rpc.js';
import { StorageClient, type Download } from './storage.js';

const clientOptionsSchema = z.object({
  url: z.url(),
  apiKey: z.string().min(1, 'apiKey must not be empty'),
  storageKey: z.string().min(1).optional(),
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
  /** `fetch` to use; the global one by default. */
  fetch?: Fetch;
  /** Opens the realtime WebSocket; the global `WebSocket` by default. */
  openSocket?: OpenSocket;
}

/** A configured client for one Baseveo project. */
export interface BaseveoClient {
  /** Project URL without a trailing slash, so paths can be appended directly. */
  readonly url: string;
  /** Sign-up, sign-in and the current session. */
  readonly auth: AuthClient;
  /**
   * Starts a request on a table. Rows are plain objects; pass a zod schema to check them and
   * get them typed.
   */
  from(table: string): QueryBuilder<Record<string, unknown>>;
  from<Row>(table: string, rowSchema: z.ZodType<Row>): QueryBuilder<Row>;
  /**
   * Calls a Postgres function with named arguments. Pass a zod schema to check the result and
   * get it typed, or a definition written by `baseveo gen types` to type the arguments too.
   */
  rpc(name: string, functionArguments?: FunctionArguments): Promise<Result<unknown>>;
  rpc<Output>(
    name: string,
    functionArguments: FunctionArguments,
    resultSchema: z.ZodType<Output>,
  ): Promise<Result<Output>>;
  rpc<Arguments extends FunctionArguments, Output>(
    definition: FunctionDefinition<Arguments, Output>,
    functionArguments: Arguments,
  ): Promise<Result<Output>>;
  /** Buckets and files. */
  readonly storage: StorageClient;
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
  });
  const url = settings.url.replace(/\/+$/, '');
  const fetch: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const transport = new Transport(url, settings.apiKey, fetch);
  const auth = new AuthClient(
    transport,
    options.storage,
    settings.storageKey ?? `baseveo-session-${new URL(url).host}`,
  );

  /** Runs perform with the signed-in user's token, or with the API key's role when signed out. */
  async function asCaller<T>(
    request: Request,
    perform: (request: Request) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const token = await auth.accessToken();
    if (token.error !== null) {
      // Sending without the token would run the request as anonymous and hide the real cause.
      return failure(token.error);
    }
    return perform(token.data === undefined ? request : { ...request, accessToken: token.data });
  }
  const sendAsCaller: Send = (request) => asCaller(request, (prepared) => transport.send(prepared));
  const sendRowsAsCaller: SendRows = (request) =>
    asCaller(request, (prepared) => transport.sendForRows(prepared));
  const downloadAsCaller: Download = (request) =>
    asCaller(request, (prepared) => transport.download(prepared));

  function from(table: string): QueryBuilder<Record<string, unknown>>;
  function from<Row>(table: string, rowSchema: z.ZodType<Row>): QueryBuilder<Row>;
  function from<Row>(
    table: string,
    rowSchema?: z.ZodType<Row>,
  ): QueryBuilder<Row> | QueryBuilder<Record<string, unknown>> {
    return rowSchema === undefined
      ? new QueryBuilder(table, sendRowsAsCaller, anyRowSchema)
      : new QueryBuilder(table, sendRowsAsCaller, rowSchema);
  }

  function rpc(name: string, functionArguments?: FunctionArguments): Promise<Result<unknown>>;
  function rpc<Output>(
    name: string,
    functionArguments: FunctionArguments,
    resultSchema: z.ZodType<Output>,
  ): Promise<Result<Output>>;
  function rpc<Arguments extends FunctionArguments, Output>(
    definition: FunctionDefinition<Arguments, Output>,
    functionArguments: Arguments,
  ): Promise<Result<Output>>;
  function rpc<Output>(
    target: string | FunctionDefinition<FunctionArguments, Output>,
    functionArguments: FunctionArguments = {},
    resultSchema?: z.ZodType<Output>,
  ): Promise<Result<unknown>> {
    if (typeof target !== 'string') {
      return callFunction(sendAsCaller, target.name, functionArguments, target.returns);
    }
    return callFunction(sendAsCaller, target, functionArguments, resultSchema ?? z.unknown());
  }

  return {
    url,
    auth,
    from,
    rpc,
    storage: new StorageClient(url, sendAsCaller, downloadAsCaller),
    realtime: new RealtimeClient(url, settings.apiKey, auth, options.openSocket ?? openWebSocket),
  };
}
