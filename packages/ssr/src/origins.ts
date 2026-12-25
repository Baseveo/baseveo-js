/**
 * The addresses an application trusts: where its actions may come from, and where it may send
 * its visitors.
 * @module
 */
import { BaseveoError } from '@baseveo/baseveo-js';
import { z } from 'zod';

/** What the client needs from the request of the browser: a standard `Request` fits. */
export interface IncomingRequest {
  method: string;
  headers: { get(name: string): string | null };
}

/**
 * The origins of the application. Either all https, or all `http://localhost`: a list with both
 * would let the unprotected local cookie into production.
 */
export const trustedOriginsSchema = z
  .array(
    z.string().refine((origin) => isHttps(origin) || isLocalhost(origin), {
      error:
        'a trusted origin is https://host or, on your machine only, http://localhost:port, without a path',
    }),
  )
  .min(1, 'list at least one trusted origin')
  .refine((origins) => origins.every(isHttps) || origins.every(isLocalhost), {
    error: 'trusted origins are all https or all http://localhost',
  });

function originOf(value: string): URL | undefined {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url?.origin === value ? url : undefined;
}

function isHttps(origin: string): boolean {
  return originOf(origin)?.protocol === 'https:';
}

export function isLocalhost(origin: string): boolean {
  const url = originOf(origin);
  return url?.protocol === 'http:' && url.hostname === 'localhost';
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether the request may change nothing. */
export function isSafe(request: IncomingRequest): boolean {
  return safeMethods.has(request.method.toUpperCase());
}

/**
 * Refuses a request that another site made the browser send. The origin comes from the browser
 * and is compared with the configuration, never with `Host` or `X-Forwarded-Host`.
 */
export function refuseCrossSite(
  request: IncomingRequest,
  trustedOrigins: readonly string[],
): BaseveoError | undefined {
  if (isSafe(request)) {
    return undefined;
  }
  const origin = request.headers.get('Origin');
  return origin !== null && trustedOrigins.includes(origin)
    ? undefined
    : new BaseveoError(
        403,
        'untrusted_origin',
        'the Origin header of the request is missing or is not one of trustedOrigins',
      );
}

const longestPath = 2_000;
const anyApplication = 'https://application.invalid';

/** value when it is a path of the application, normalized, else undefined. */
export function parseApplicationPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    return undefined;
  }
  if (!URL.canParse(value, anyApplication)) {
    return undefined;
  }
  const url = new URL(value, anyApplication);
  // "/\host" and "//host" lead to another site. So would "/.//host" once normalized.
  if (url.origin !== anyApplication || url.pathname.startsWith('//')) {
    return undefined;
  }
  const path = url.pathname + url.search + url.hash;
  // Escaping makes it longer, and it must fit in a cookie.
  return path.length > longestPath ? undefined : path;
}

/**
 * The path to send a visitor to after a sign-in, from a value that anyone can write, such as a
 * `next` parameter. Returns `fallback` when it leads out of the application.
 */
export function applicationPath(value: unknown, fallback = '/'): string {
  return parseApplicationPath(value) ?? fallback;
}
