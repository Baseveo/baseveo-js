/**
 * Reads and writes cookies through the application's framework.
 * @module
 */

/** The attributes of a cookie, named as frameworks and the `cookie` package name them. */
export interface CookieAttributes {
  path: '/';
  httpOnly: true;
  /** False on `http://localhost` only. */
  secure: boolean;
  sameSite: 'lax';
  /** In seconds; 0 deletes the cookie. */
  maxAge: number;
}

/** The cookies of one request and of its response. */
export interface Cookies {
  /** The value of a cookie of the request, or `undefined` without it. */
  get(name: string): string | undefined | Promise<string | undefined>;
  /**
   * Adds a cookie to the response, before its headers are sent. Leave it out where the response
   * cannot take cookies any more, as in a page being rendered: sign-in and sign-out are then
   * refused before anything is sent to Baseveo.
   */
  set?: ((name: string, value: string, attributes: CookieAttributes) => unknown) | undefined;
}

/**
 * The cookies of a standard `Request`, for a framework without helpers of its own. With
 * `responseHeaders`, adds a `Set-Cookie` header there for each cookie to write: send them with
 * every response, redirects included.
 */
export function headerCookies(requestHeaders: Headers, responseHeaders?: Headers): Cookies {
  return {
    get: (name) => {
      for (const pair of (requestHeaders.get('Cookie') ?? '').split(';')) {
        const separator = pair.indexOf('=');
        if (separator !== -1 && pair.slice(0, separator).trim() === name) {
          return pair.slice(separator + 1).trim();
        }
      }
      return undefined;
    },
    set:
      responseHeaders === undefined
        ? undefined
        : (name, value, attributes) => {
            responseHeaders.append('Set-Cookie', serialize(name, value, attributes));
          },
  };
}

function serialize(name: string, value: string, attributes: CookieAttributes): string {
  // Names and values come from this package and need no escaping: letters, digits, - and _.
  const secure = attributes.secure ? '; Secure' : '';
  return `${name}=${value}; Max-Age=${String(attributes.maxAge)}; Path=${attributes.path}; HttpOnly; SameSite=Lax${secure}`;
}
