/**
 * A `fetch` stand-in for unit tests: answers from a queue and records what was sent, so tests
 * never touch the network.
 * @module
 */
import type { Fetch } from '../http.js';

/** A request as the fake received it. */
export interface SentRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  /** The decoded body of a JSON request. */
  body: unknown;
  /** The body as sent, for uploads. */
  rawBody: RequestInit['body'];
}

/**
 * A queued answer: a status with a JSON body, file contents with their type, or an error thrown
 * as by a failed connection.
 */
export type FakeAnswer =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | { status: number; file: string; contentType: string; headers?: Record<string, string> }
  | { networkError: string };

/** A fake `fetch` with the requests it received. */
export interface FakeFetch {
  fetch: Fetch;
  sent: SentRequest[];
}

/** Creates a fake `fetch` that answers with `answers`, in order. */
export function fakeFetch(...answers: FakeAnswer[]): FakeFetch {
  const sent: SentRequest[] = [];
  const queue = [...answers];

  const fetch: Fetch = (input, init) => {
    const headers = new Headers(init.headers);
    sent.push({
      method: init.method ?? 'GET',
      url: new URL(input),
      headers: Object.fromEntries(headers.entries()),
      body:
        headers.get('content-type') === 'application/json' && typeof init.body === 'string'
          ? JSON.parse(init.body)
          : undefined,
      rawBody: init.body,
    });
    const answer = queue.shift();
    if (answer === undefined) {
      return Promise.reject(new Error(`unexpected request: ${init.method ?? 'GET'} ${input}`));
    }
    if ('networkError' in answer) {
      return Promise.reject(new TypeError(answer.networkError));
    }
    if ('file' in answer) {
      return Promise.resolve(
        new Response(answer.file, {
          status: answer.status,
          headers: { ...answer.headers, 'Content-Type': answer.contentType },
        }),
      );
    }
    const text = answer.body === undefined ? null : JSON.stringify(answer.body);
    return Promise.resolve(
      new Response(text, { status: answer.status, headers: answer.headers ?? {} }),
    );
  };

  return { fetch, sent };
}

/** A session as the auth service returns it, expiring at `expiresAt` (Unix seconds). */
export function sessionBody(accessToken: string, refreshToken: string, expiresAt: number) {
  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: 900,
    expires_at: expiresAt,
    refresh_token: refreshToken,
    user: userBody(),
  };
}

/** A user as the auth service returns it, with `changes` over Alice's defaults. */
export function userBody(changes: Record<string, unknown> = {}) {
  return {
    id: 'alice-id',
    email: 'alice@example.com',
    new_email: null,
    created_at: '2026-12-04T10:00:00Z',
    updated_at: '2026-12-04T10:00:00Z',
    email_confirmed_at: null,
    last_sign_in_at: '2026-12-04T10:00:00Z',
    banned_until: null,
    deleted_at: null,
    user_metadata: {},
    app_metadata: { provider: 'email', providers: ['email'] },
    is_anonymous: false,
    factors: [],
    ...changes,
  };
}
