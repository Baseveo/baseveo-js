/**
 * Plays a browser for unit tests: keeps its cookies between requests and sends each request
 * through a new client, as an application would, with the gateway's answers prepared.
 * @module
 */
import { fakeFetch, userBody, type FakeAnswer } from '../../../../src/test-support/fake-fetch.js';
import type { CookieAttributes } from '../cookies.js';
import { createBaseveoServer, type BaseveoServerOptions, type RequestClient } from '../server.js';

export const settings = {
  url: 'https://api.example.test',
  apiKey: 'anon-key',
  applicationKey: 'application-key'.repeat(3),
  trustedOrigins: ['https://app.example.test'],
} satisfies BaseveoServerOptions;

/** A credential of the right form, told apart by letter. */
export function credential(letter: string): string {
  return `bvs_${letter.repeat(43)}`;
}

/** What auth answers to a sign-in. */
export function signedIn(letter: string, changes: Record<string, unknown> = {}) {
  return {
    user: userBody(changes),
    session: { credential: credential(letter), expires_at: '2027-01-31T00:00:00Z' },
  };
}

/** A cookie as the application wrote it. */
export interface WrittenCookie extends CookieAttributes {
  name: string;
  value: string;
}

export interface VisitOptions {
  method?: string;
  origin?: string | null;
  readOnly?: boolean;
  clientIp?: string;
}

/** A browser on an application whose gateway gives `answers`, in order. */
export function browser(options: Partial<BaseveoServerOptions>, ...answers: FakeAnswer[]) {
  const network = fakeFetch(...answers);
  const init: RequestInit[] = [];
  const server = createBaseveoServer({
    ...settings,
    fetch: (input, sent) => {
      init.push(sent);
      return network.fetch(input, sent);
    },
    ...options,
  });
  const jar = new Map<string, string>();
  const written: WrittenCookie[] = [];

  /** The client of one request: a POST of the application itself by default. */
  function visit(visitOptions: VisitOptions = {}): RequestClient {
    const { method = 'POST', origin = 'https://app.example.test', readOnly = false } = visitOptions;
    // What the browser held when it sent the request.
    const sent = new Map(jar);
    return server.client({
      request: { method, headers: new Headers(origin === null ? {} : { Origin: origin }) },
      clientIp: visitOptions.clientIp,
      cookies: {
        get: (name) => sent.get(name),
        set: readOnly
          ? undefined
          : (name, value, attributes) => {
              written.push({ name, value, ...attributes });
              if (attributes.maxAge === 0) {
                jar.delete(name);
              } else {
                jar.set(name, value);
              }
            },
      },
    });
  }

  return { visit, jar, written, sent: network.sent, init };
}
