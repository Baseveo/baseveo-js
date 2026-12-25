/**
 * Entry point: checks the application's settings once, then gives one client per request.
 * @module
 */
import { createClient, type BaseveoClient, type Fetch } from '@baseveo/baseveo-js';
import { Transport } from '@baseveo/baseveo-js/internal';
import { z } from 'zod';

import { ServerAuthClient } from './auth.js';
import type { Cookies } from './cookies.js';
import { gatewayFetch, type GatewayAccess } from './gateway-fetch.js';
import {
  isLocalhost,
  refuseCrossSite,
  trustedOriginsSchema,
  type IncomingRequest,
} from './origins.js';
import { SessionCookies } from './session-cookie.js';

const defaultTimeoutMilliseconds = 10_000;

const optionsSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
  internalUrl: z.url({ protocol: /^https?$/ }).optional(),
  apiKey: z.string().min(1, 'apiKey must not be empty'),
  applicationKey: z
    .string()
    .regex(/^[\x21-\x7e]{32,}$/, 'applicationKey is at least 32 characters without spaces'),
  trustedOrigins: trustedOriginsSchema,
  timeout: z.number().positive().default(defaultTimeoutMilliseconds),
  transferTimeout: z.number().positive().optional(),
});

/** Settings of the application, the same for every visitor. Read them from the environment. */
export interface BaseveoServerOptions {
  /** Project URL: the gateway's public address, the one browsers use. */
  url: string;
  /** Where this server reaches the gateway, when it is not `url`, as on a private network. */
  internalUrl?: string;
  /** The project's anon key. Never the service role key: it would ignore the user's rights. */
  apiKey: string;
  /** This application's key, one of `SSR_APPLICATION_KEYS`. A secret: never in the browser. */
  applicationKey: string;
  /**
   * The application's own addresses, such as `https://app.example.com`: actions from any other
   * origin are refused. On your machine, `http://localhost:3000` turns off `Secure` cookies.
   */
  trustedOrigins: readonly string[];
  /**
   * The most a call may last, in milliseconds; 10 seconds by default. Calls that carry file
   * contents follow `transferTimeout` instead, without limit by default.
   */
  timeout?: number;
  transferTimeout?: number;
  /** `fetch` to use; the global one by default. */
  fetch?: Fetch;
}

/** The request that a client serves. */
export interface RequestContext {
  /** The browser's request, whose `method` and `Origin` header are checked. */
  request: IncomingRequest;
  cookies: Cookies;
  /**
   * The visitor's address, for rate limits. Take it from your own proxy's header, never from a
   * header that the visitor could write. Without it, only the application's limit applies.
   */
  clientIp?: string | undefined;
}

/** Acts for the visitor of one request. Never keep it, nor share it between requests. */
export interface RequestClient extends Pick<
  BaseveoClient,
  'from' | 'rpc' | 'schema' | 'storage' | 'functions'
> {
  /** Sign-up, sign-in and the current session. */
  readonly auth: ServerAuthClient;
  /**
   * The answer of the route that gives realtime its tokens. The page names that route in
   * `realtimeTokenUrl` of `createClient` and calls it with POST.
   */
  realtimeTokenResponse(): Promise<Response>;
}

/** The headers of every response made for a user, pages and redirects included. */
export const privateHeaders = {
  /** No cache may give a user's page to someone else. */
  'Cache-Control': 'private, no-store',
  /** `no-referrer` would make browsers send forms with `Origin: null`, which is refused. */
  'Referrer-Policy': 'same-origin',
} as const;

/** An application's access to a Baseveo project. Holds settings only: no user, no session. */
export class BaseveoServer {
  readonly #settings: z.output<typeof optionsSchema>;
  readonly #fetch: Fetch;

  /** @throws {z.ZodError} when an option is invalid. The error does not contain the keys. */
  constructor(options: BaseveoServerOptions) {
    const settings = optionsSchema.parse({ ...options });
    this.#settings = {
      ...settings,
      url: withoutTrailingSlash(settings.url),
      internalUrl: withoutTrailingSlash(settings.internalUrl ?? settings.url),
    };
    // Read at each call: frameworks and tests replace the global one.
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** A client for one request. */
  client(context: RequestContext): RequestClient {
    const { url, internalUrl = url, apiKey, trustedOrigins, applicationKey } = this.#settings;
    const { timeout, transferTimeout } = this.#settings;
    const access: GatewayAccess = {
      url,
      internalUrl,
      applicationKey,
      clientIp: context.clientIp === '' ? undefined : context.clientIp,
      fetch: this.#fetch,
      refusal: refuseCrossSite(context.request, trustedOrigins),
    };
    const cookies = new SessionCookies(context.cookies, !trustedOrigins.every(isLocalhost));
    const timeouts = { timeout, ...(transferTimeout === undefined ? {} : { transferTimeout }) };
    const userFetch = gatewayFetch(access, () => cookies.credential());
    const visitorFetch = gatewayFetch(access);

    const auth = new ServerAuthClient({
      request: context.request,
      refusal: access.refusal,
      trustedOrigins,
      url,
      cookies,
      asUser: new Transport(url, apiKey, userFetch, timeouts),
      asVisitor: new Transport(url, apiKey, visitorFetch, timeouts),
      asSession: (credential) =>
        new Transport(
          url,
          apiKey,
          gatewayFetch(access, () => Promise.resolve({ data: credential, error: null })),
          timeouts,
        ),
      visitorAuth: createClient({ url, apiKey, fetch: visitorFetch, ...timeouts }).auth,
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- closures, which use no `this`
    const { from, rpc, schema, storage, functions } = createClient({
      url,
      apiKey,
      fetch: userFetch,
      ...timeouts,
    });
    return {
      auth,
      from,
      rpc,
      schema,
      storage,
      functions,
      realtimeTokenResponse: () => realtimeTokenResponse(auth),
    };
  }
}

/**
 * Creates an application's access to a Baseveo project: once, when the application starts. Then
 * call `client` for each request.
 * @throws {z.ZodError} when an option is invalid.
 */
export function createBaseveoServer(options: BaseveoServerOptions): BaseveoServer {
  return new BaseveoServer(options);
}

async function realtimeTokenResponse(auth: ServerAuthClient): Promise<Response> {
  const { data, error } = await auth.getRealtimeToken();
  return error === null
    ? Response.json(data, { headers: privateHeaders })
    : Response.json(
        { error: error.code, message: error.message, ...error.details },
        // Without an answer from Baseveo, the page tries again later.
        { status: error.status === 0 ? 503 : error.status, headers: privateHeaders },
      );
}

function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
