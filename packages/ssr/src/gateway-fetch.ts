/**
 * Sends the requests of the SDK in the name of the application and, if asked, of its visitor.
 * @module
 */
import type { BaseveoError, Fetch, Result } from '@baseveo/baseveo-js';

/** What every request of one visitor needs. */
export interface GatewayAccess {
  /** The project's address, as the SDK writes it in the URLs it asks for. */
  url: string;
  /** Where the application's server reaches it. */
  internalUrl: string;
  applicationKey: string;
  clientIp: string | undefined;
  fetch: Fetch;
  /** The error of a request that another site made the browser send. */
  refusal: BaseveoError | undefined;
}

/**
 * Wraps `fetch` for the SDK. `credential` gives the session to send; without it, the request is
 * the application's own, as a sign-in is, whatever old cookie the browser sent.
 */
export function gatewayFetch(
  access: GatewayAccess,
  credential?: () => Promise<Result<string | undefined>>,
): Fetch {
  return async (input, init) => {
    if (access.refusal !== undefined) {
      return refusalResponse(access.refusal);
    }
    const headers = new Headers(init.headers);
    // The SDK puts the API key there; the gateway wants a session or nothing.
    headers.delete('Authorization');
    if (credential !== undefined) {
      const session = await credential();
      if (session.error !== null) {
        // Never sent without its session: it would run as a visitor who is not signed in.
        return refusalResponse(session.error);
      }
      if (session.data !== undefined) {
        headers.set('Authorization', `Bearer ${session.data}`);
      }
    }
    headers.set('Baseveo-Application-Key', access.applicationKey);
    if (access.clientIp !== undefined) {
      headers.set('Baseveo-Client-IP', access.clientIp);
    }
    return access.fetch(access.internalUrl + input.slice(access.url.length), {
      ...init,
      headers,
      // Some frameworks keep the answers of fetch and would give them to other visitors.
      cache: 'no-store',
      // A redirect would carry the application key to another address.
      redirect: 'error',
    });
  };
}

/** Gives an error found before sending to the SDK, which reads it as the gateway's own. */
function refusalResponse(error: BaseveoError): Response {
  return Response.json(
    { error: error.code, message: error.message, ...error.details },
    // A Response cannot have the status 0 of errors without an answer.
    { status: error.status === 0 ? 500 : error.status },
  );
}
