/**
 * The two cookies of the package: the session, and an OAuth sign-in under way.
 * @module
 */
import { BaseveoError, type Result } from '@baseveo/baseveo-js';
import { failure, success } from '@baseveo/baseveo-js/internal';
import { z } from 'zod';

import type { Cookies } from './cookies.js';

const credentialPattern = /^bvs_[A-Za-z0-9_-]{43}$/;

export const applicationSessionSchema = z.object({
  /** A secret: the value of the cookie, and nothing else. */
  credential: z.string().regex(credentialPattern),
  /** The end of the session, whatever its activity. */
  expires_at: z.iso.datetime({ offset: true }),
});

type ApplicationSession = z.output<typeof applicationSessionSchema>;

const attemptSchema = z.object({ verifier: z.string().min(43), return_to: z.string() });

/** An OAuth sign-in under way in this browser. */
export type OAuthAttempt = z.output<typeof attemptSchema>;

/** How long the browser has to come back from the provider, as auth's own state. */
const attemptSeconds = 600;

/** The cookies of one request, as the package uses them. */
export class SessionCookies {
  readonly #cookies: Cookies;
  readonly #secure: boolean;
  #credential: Promise<Result<string | undefined>> | undefined;

  constructor(cookies: Cookies, secure: boolean) {
    this.#cookies = cookies;
    this.#secure = secure;
  }

  /**
   * The session of the request, or of the sign-in made since; `undefined` for a visitor. A
   * cookie that is not a session is an error, not a visitor.
   */
  credential(): Promise<Result<string | undefined>> {
    this.#credential ??= this.#readCredential();
    return this.#credential;
  }

  async #readCredential(): Promise<Result<string | undefined>> {
    const value = await this.#read('session');
    if (value.error !== null) {
      return failure(value.error);
    }
    if (value.data === undefined || value.data === '') {
      return success(undefined);
    }
    return credentialPattern.test(value.data)
      ? success(value.data)
      : failure(
          new BaseveoError(401, 'invalid_session', 'the session cookie cannot be read', {
            reason: 'unknown_session',
          }),
        );
  }

  /** The error of a change of session where the response cannot take a cookie. */
  refuseReadOnly(): BaseveoError | undefined {
    return this.#cookies.set === undefined
      ? new BaseveoError(
          0,
          'read_only_cookies',
          'the session cannot change here, because this response cannot take cookies: do it in an action or a route',
        )
      : undefined;
  }

  async save(session: ApplicationSession): Promise<Result<null>> {
    const seconds = Math.ceil((Date.parse(session.expires_at) - Date.now()) / 1000);
    const written = await this.#write('session', session.credential, Math.max(seconds, 0));
    if (written.error === null) {
      this.#credential = Promise.resolve(success(session.credential));
    }
    return written;
  }

  async clear(): Promise<Result<null>> {
    this.#credential = Promise.resolve(success(undefined));
    return this.#write('session', '', 0);
  }

  async saveAttempt(attempt: OAuthAttempt): Promise<Result<null>> {
    return this.#write('oauth', toBase64Url(JSON.stringify(attempt)), attemptSeconds);
  }

  /** The sign-in under way, forgotten at once: its code works once. */
  async takeAttempt(): Promise<Result<OAuthAttempt>> {
    const value = await this.#read('oauth');
    if (value.error !== null) {
      return failure(value.error);
    }
    const attempt = attemptSchema.safeParse(fromBase64UrlJson(value.data ?? ''));
    if (!attempt.success) {
      return failure(
        new BaseveoError(
          400,
          'missing_oauth_attempt',
          'this browser started no sign-in in the last 10 minutes, or already finished it: start again',
        ),
      );
    }
    const cleared = await this.#write('oauth', '', 0);
    return cleared.error === null ? success(attempt.data) : failure(cleared.error);
  }

  /** With `__Host-`, browsers refuse a cookie set by another subdomain or without `Secure`. */
  #name(kind: 'session' | 'oauth'): string {
    return `${this.#secure ? '__Host-' : ''}baseveo-${kind}`;
  }

  async #read(kind: 'session' | 'oauth'): Promise<Result<string | undefined>> {
    try {
      return success(await this.#cookies.get(this.#name(kind)));
    } catch {
      // The reason is left out: the framework's message could quote the cookie.
      return failure(new BaseveoError(0, 'cookie_read_failed', 'cookies.get failed'));
    }
  }

  async #write(kind: 'session' | 'oauth', value: string, maxAge: number): Promise<Result<null>> {
    const refused = this.refuseReadOnly();
    if (refused !== undefined) {
      return failure(refused);
    }
    try {
      await this.#cookies.set?.(this.#name(kind), value, {
        path: '/',
        httpOnly: true,
        secure: this.#secure,
        sameSite: 'lax',
        maxAge,
      });
      return success(null);
    } catch {
      return failure(
        new BaseveoError(
          0,
          'cookie_write_failed',
          'cookies.set failed: leave it out where the response cannot take cookies',
        ),
      );
    }
  }
}

function toBase64Url(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function fromBase64UrlJson(value: string): unknown {
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // Not written by this package.
    return undefined;
  }
}
