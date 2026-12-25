/**
 * Keeps the package out of browsers: it holds the application key and reads the session cookie.
 * @module
 */

/** @throws {Error} in a page, where the application key would be public. */
export function refuseBrowsers(): void {
  if ('document' in globalThis) {
    throw new Error(
      '@baseveo/ssr runs on the server only: in the browser, use @baseveo/baseveo-js without a session',
    );
  }
}
