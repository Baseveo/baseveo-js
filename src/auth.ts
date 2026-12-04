/**
 * Sign-up, sign-in and session handling against `baseveo-auth`, reached through the gateway
 * under `/auth/v1`.
 * @module
 */
import { z } from 'zod';

import { BaseveoError, failure, parseWith, success, type Result, type Transport } from './http.js';

const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  created_at: z.string(),
});

const sessionSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  /** Unix time, in seconds, after which the access token is refused. */
  expires_at: z.number(),
  refresh_token: z.string(),
  user: userSchema,
});

/** An account of the project. */
export type User = z.output<typeof userSchema>;

/** A signed-in session: a short-lived access token and the refresh token that renews it. */
export type Session = z.output<typeof sessionSchema>;

/** Email and password of an account. */
export interface Credentials {
  email: string;
  password: string;
}

/** What happened to the session. */
export type AuthEvent = 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED';

/** Called when the session changes; `session` is `null` after sign-out. */
export type AuthListener = (event: AuthEvent, session: Session | null) => void;

/**
 * Where the session is kept between page loads. `localStorage` fits as is; any store with the
 * same three methods, synchronous or not, works too.
 */
export interface SessionStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

/** The access token is renewed when it has less than this left, so it never expires mid-request. */
const refreshMarginMilliseconds = 30_000;

/** Manages the user's session and keeps its access token valid. */
export class AuthClient {
  readonly #transport: Transport;
  readonly #storage: SessionStorage | undefined;
  readonly #storageKey: string;
  readonly #listeners = new Set<AuthListener>();
  #session: Session | null = null;
  #loading: Promise<void> | undefined;
  // Shared by concurrent callers: the server revokes the whole session when a refresh token is
  // used twice, so two parallel refreshes would sign the user out.
  #refreshing: Promise<Result<Session>> | undefined;

  constructor(transport: Transport, storage: SessionStorage | undefined, storageKey: string) {
    this.#transport = transport;
    this.#storage = storage;
    this.#storageKey = storageKey;
  }

  /** Creates an account and signs it in. */
  async signUp(credentials: Credentials): Promise<Result<Session>> {
    return this.#startSession('/auth/v1/signup', undefined, credentials);
  }

  /** Signs in with email and password. */
  async signInWithPassword(credentials: Credentials): Promise<Result<Session>> {
    return this.#startSession('/auth/v1/token', 'password', credentials);
  }

  /**
   * Ends the session on the server and forgets it locally. The local session is dropped even if
   * the server cannot be reached, so the user is signed out of this device in every case.
   */
  async signOut(): Promise<Result<null>> {
    // A fresh token, because the server only revokes a session for a caller with a valid one.
    const current = await this.getSession();
    let error = current.error;
    if (current.data !== null) {
      const response = await this.#transport.send({
        method: 'POST',
        path: '/auth/v1/logout',
        accessToken: current.data.access_token,
      });
      error = response.error;
    }
    // A refused refresh has already signed the user out and told the listeners.
    if (this.#session !== null) {
      await this.#replaceSession(null, 'SIGNED_OUT');
    }
    return error === null ? success(null) : failure(error);
  }

  /**
   * Returns the current session, renewed first if its access token is about to expire.
   * `data` is `null` when nobody is signed in.
   */
  async getSession(): Promise<Result<Session | null>> {
    await this.#load();
    const session = this.#session;
    if (session === null) {
      return success(null);
    }
    if (session.expires_at * 1000 - Date.now() > refreshMarginMilliseconds) {
      return success(session);
    }
    return this.refreshSession();
  }

  /**
   * Exchanges the refresh token for a new session. A refused refresh token signs the user out,
   * because the server has revoked the session.
   */
  async refreshSession(): Promise<Result<Session>> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  /** Reads the signed-in user from the server, which also checks that the session is still valid. */
  async getUser(): Promise<Result<User>> {
    const session = await this.getSession();
    if (session.error !== null) {
      return failure(session.error);
    }
    if (session.data === null) {
      return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
    }
    const response = await this.#transport.send({
      method: 'GET',
      path: '/auth/v1/user',
      accessToken: session.data.access_token,
    });
    return response.error === null ? parseWith(userSchema, response.data) : failure(response.error);
  }

  /** Calls `listener` on every session change. Returns a function that stops the calls. */
  onAuthStateChange(listener: AuthListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Access token to send with a request, renewed if needed, or `undefined` when nobody is signed
   * in so that the request runs with the API key's role.
   */
  async accessToken(): Promise<Result<string | undefined>> {
    const session = await this.getSession();
    if (session.error !== null) {
      return failure(session.error);
    }
    return success(session.data?.access_token);
  }

  async #startSession(
    path: string,
    grantType: string | undefined,
    credentials: Credentials,
  ): Promise<Result<Session>> {
    const response = await this.#transport.send({
      method: 'POST',
      path,
      body: { email: credentials.email, password: credentials.password },
      ...(grantType === undefined ? {} : { query: new URLSearchParams({ grant_type: grantType }) }),
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const session = parseWith(sessionSchema, response.data);
    if (session.error === null) {
      await this.#load();
      await this.#replaceSession(session.data, 'SIGNED_IN');
    }
    return session;
  }

  async #refresh(): Promise<Result<Session>> {
    await this.#load();
    const current = this.#session;
    if (current === null) {
      return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
    }
    const response = await this.#transport.send({
      method: 'POST',
      path: '/auth/v1/token',
      query: new URLSearchParams({ grant_type: 'refresh_token' }),
      body: { refresh_token: current.refresh_token },
    });
    if (response.error !== null) {
      // Only a refusal ends the session: after a network error the refresh token is still good.
      if (response.error.code === 'invalid_grant') {
        await this.#replaceSession(null, 'SIGNED_OUT');
      }
      return failure(response.error);
    }
    const session = parseWith(sessionSchema, response.data);
    if (session.error === null) {
      await this.#replaceSession(session.data, 'TOKEN_REFRESHED');
    }
    return session;
  }

  /** Reads the stored session once, before the first operation that needs it. */
  async #load(): Promise<void> {
    this.#loading ??= this.#readStoredSession();
    return this.#loading;
  }

  async #readStoredSession(): Promise<void> {
    if (this.#storage === undefined) {
      return;
    }
    const stored = await this.#storage.getItem(this.#storageKey);
    if (stored === null) {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(stored);
    } catch {
      // Damaged or written by something else: drop it rather than fail every call.
      await this.#storage.removeItem(this.#storageKey);
      return;
    }
    const parsed = sessionSchema.safeParse(value);
    if (parsed.success) {
      this.#session = parsed.data;
    } else {
      await this.#storage.removeItem(this.#storageKey);
    }
  }

  async #replaceSession(session: Session | null, event: AuthEvent): Promise<void> {
    this.#session = session;
    if (this.#storage !== undefined) {
      if (session === null) {
        await this.#storage.removeItem(this.#storageKey);
      } else {
        await this.#storage.setItem(this.#storageKey, JSON.stringify(session));
      }
    }
    for (const listener of this.#listeners) {
      listener(event, session);
    }
  }
}
