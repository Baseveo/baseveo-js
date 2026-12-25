/**
 * Realtime tokens for the pages of a server-rendered application. The session is in a cookie
 * that the page cannot read, so the application's server gives the page a token for realtime
 * only, which lasts 5 minutes at most.
 * @module
 */
import { z } from 'zod';

import {
  BaseveoError,
  errorFrom,
  failure,
  parseJsonOrNull,
  parseWith,
  success,
  type Fetch,
  type Result,
} from './http.js';
import type { TokenSource } from './realtime.js';

export const realtimeTokenSchema = z.object({
  token: z.string().min(1),
  /** RFC 3339 time after which realtime refuses the token. */
  expires_at: z.iso.datetime({ offset: true }),
});

/** A token that only realtime accepts. */
export type RealtimeToken = z.output<typeof realtimeTokenSchema>;

const requestTimeoutMilliseconds = 10_000;
const firstRetryMilliseconds = 1_000;
const longestRetryMilliseconds = 30_000;
/** A token is replaced this long before its end. */
const renewalMarginMilliseconds = 60_000;
// The clock of the device may be wrong: these bounds keep the renewals of a 5-minute token at a
// sensible pace. If one still comes too late, realtime says that the token expired.
const shortestRenewalMilliseconds = 30_000;
const longestRenewalMilliseconds = 240_000;

/** Asks the application's server for tokens, and for the next one before each expires. */
export class RealtimeTokenRoute implements TokenSource {
  readonly #url: string;
  readonly #fetch: Fetch;
  readonly #listeners = new Set<() => void>();
  #pending: Promise<Result<string | undefined>> | undefined;
  #renewal: ReturnType<typeof setTimeout> | undefined;
  /** Aborts when nothing uses the tokens any more. */
  #use = new AbortController();

  constructor(url: string, fetch: Fetch) {
    this.#url = url;
    this.#fetch = fetch;
  }

  /**
   * A new token, or `undefined` for a visitor who is not signed in. When the server cannot
   * answer for now, asks again until it does; fails only when the server refuses.
   */
  accessToken(): Promise<Result<string | undefined>> {
    if (this.#pending === undefined) {
      const pending = this.#askUntilAnswered(this.#use.signal).finally(() => {
        if (this.#pending === pending) {
          this.#pending = undefined;
        }
      });
      this.#pending = pending;
    }
    return this.#pending;
  }

  /** Calls listener when it is time to ask for a new token. */
  onAuthStateChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        clearTimeout(this.#renewal);
        this.#use.abort();
        this.#use = new AbortController();
        this.#pending = undefined;
      }
    };
  }

  async #askUntilAnswered(unused: AbortSignal): Promise<Result<string | undefined>> {
    for (
      let delay = firstRetryMilliseconds;
      ;
      delay = Math.min(delay * 2, longestRetryMilliseconds)
    ) {
      const answer = await this.#ask(unused);
      if (unused.aborted) {
        return failure(closed());
      }
      if (answer.error === null) {
        this.#renewBefore(answer.data);
        return success(answer.data?.token);
      }
      if (!isTemporary(answer.error)) {
        return failure(answer.error);
      }
      if (!(await waitUnlessAborted(delay, unused))) {
        return failure(closed());
      }
    }
  }

  async #ask(unused: AbortSignal): Promise<Result<RealtimeToken | null>> {
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(this.#url, {
        // POST, so that the server checks the origin and no cache keeps the token.
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        // A redirect would lead to a sign-in page, not to a token.
        redirect: 'error',
        signal: AbortSignal.any([unused, AbortSignal.timeout(requestTimeoutMilliseconds)]),
      });
      text = await response.text();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return failure(
        new BaseveoError(0, 'network_error', `could not ask for a realtime token: ${reason}`),
      );
    }
    const body = parseJsonOrNull(text);
    if (!response.ok) {
      return failure(errorFrom(response, body, text));
    }
    if (body === null && text.trim() !== 'null') {
      return failure(
        new BaseveoError(response.status, 'invalid_response', 'the realtime token is not JSON'),
      );
    }
    return parseWith(realtimeTokenSchema.nullable(), body);
  }

  #renewBefore(token: RealtimeToken | null): void {
    clearTimeout(this.#renewal);
    if (token === null) {
      return;
    }
    const left = Date.parse(token.expires_at) - Date.now() - renewalMarginMilliseconds;
    this.#renewal = setTimeout(
      () => {
        for (const listener of this.#listeners) {
          listener();
        }
      },
      Math.min(Math.max(left, shortestRenewalMilliseconds), longestRenewalMilliseconds),
    );
  }
}

function closed(): BaseveoError {
  return new BaseveoError(0, 'aborted', 'the connection was closed');
}

/** Whether the same question may get an answer later: no answer, too many requests, or a 5xx. */
function isTemporary(error: BaseveoError): boolean {
  return error.code === 'network_error' || error.status === 429 || error.status >= 500;
}

/** Waits, and returns false as soon as signal aborts. */
async function waitUnlessAborted(milliseconds: number, signal: AbortSignal): Promise<boolean> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener('abort', done, { once: true });
  });
  return !signal.aborted;
}
