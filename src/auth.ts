/**
 * Sign-up, sign-in and session handling against `baseveo-auth`, reached through the gateway
 * under `/auth/v1`.
 * @module
 */
import { z } from 'zod';

import { AuthAdminClient } from './auth-admin.js';
import { AuthMFAClient } from './auth-mfa.js';
import { userSchema, type Metadata, type User } from './auth-user.js';
import { BaseveoError, failure, parseWith, success, type Result, type Transport } from './http.js';

const sessionSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  /** Unix time, in seconds, after which the access token is refused. */
  expires_at: z.number(),
  refresh_token: z.string(),
  user: userSchema,
});

const settingsSchema = z.object({
  /** `email` when sign-in by password is open, then the configured OAuth providers. */
  providers: z.array(z.string()),
  /** Whether the server sends emails: links, codes and address changes need it. */
  email_enabled: z.boolean(),
  /** Whether sign-up waits for the address to be confirmed before opening a session. */
  email_confirmation_required: z.boolean(),
  /** Whether users can enrol TOTP second factors. */
  mfa_enabled: z.boolean(),
  /** Whether `signInAnonymously` is open. */
  anonymous_sign_in_enabled: z.boolean(),
});

/** How the project lets users in, for a sign-in screen to show the right choices. */
export type Settings = z.output<typeof settingsSchema>;

/** A signed-in session: a short-lived access token and the refresh token that renews it. */
export type Session = z.output<typeof sessionSchema>;

/** Email and password of an account. */
export interface Credentials {
  email: string;
  password: string;
}

/** Email and password of a new account, with its first `user_metadata`. */
export interface SignUpCredentials extends Credentials {
  data?: Metadata;
}

/** What to change on the signed-in account; at least one field. */
export interface UserUpdate {
  /**
   * Asks for a change of address, which only the link sent to the new one confirms. Until then
   * the user keeps the current address and `new_email` shows the pending one.
   */
  email?: string;
  /** Ends the other sessions and cancels a pending address change. */
  password?: string;
  /** Merged into `user_metadata`. */
  data?: Metadata;
}

/**
 * Which sessions sign-out ends: this one (`local`), every one of the user (`global`) or every
 * one but this (`others`).
 */
export type SignOutScope = 'local' | 'global' | 'others';

/** What happened to the session. */
export type AuthEvent =
  'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED' | 'MFA_CHALLENGE_VERIFIED';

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
  // Shared by concurrent callers in this client; #acrossTabs does the same between the clients
  // of a browser. The server revokes the whole session when a refresh token is used twice, so
  // two parallel refreshes would sign the user out.
  #refreshing: Promise<Result<Session>> | undefined;
  /** Account administration; works only for a client created with the service role key. */
  readonly admin: AuthAdminClient;
  /** Second factors of the signed-in user. */
  readonly mfa: AuthMFAClient<Session>;

  constructor(transport: Transport, storage: SessionStorage | undefined, storageKey: string) {
    this.#transport = transport;
    this.#storage = storage;
    this.#storageKey = storageKey;
    this.admin = new AuthAdminClient(transport);
    this.mfa = new AuthMFAClient(transport, {
      getSession: () => this.getSession(),
      adoptVerifiedSession: async (response) => {
        const session = parseWith(sessionSchema, response);
        if (session.error === null) {
          await this.#replaceSession(session.data, 'MFA_CHALLENGE_VERIFIED');
        }
        return session;
      },
      forgetFactor: async (factorId) => {
        const current = this.#session;
        if (current === null) {
          return;
        }
        const factors = current.user.factors.filter((factor) => factor.id !== factorId);
        await this.#replaceSession(
          { ...current, user: { ...current.user, factors } },
          'USER_UPDATED',
        );
      },
    });
  }

  /** Creates an account and signs it in. `data` becomes its `user_metadata`. */
  async signUp(credentials: SignUpCredentials): Promise<Result<Session>> {
    return this.#startSession('/auth/v1/signup', undefined, {
      email: credentials.email,
      password: credentials.password,
      data: credentials.data,
    });
  }

  /**
   * Creates a user without address or password and signs them in, so a visitor can start
   * before signing up; `data` becomes their `user_metadata`. They keep their account, and its
   * rows, by giving an address with `updateUser({ email })` and confirming it. Needs
   * `ANONYMOUS_SIGN_IN_ENABLED` on the server.
   */
  async signInAnonymously(options: { data?: Metadata } = {}): Promise<Result<Session>> {
    return this.#startSession('/auth/v1/anonymous', undefined, { data: options.data });
  }

  /** Signs in with email and password. */
  async signInWithPassword(credentials: Credentials): Promise<Result<Session>> {
    return this.#startSession('/auth/v1/token', 'password', {
      email: credentials.email,
      password: credentials.password,
    });
  }

  /**
   * Ends sessions on the server, this one by default. Unless `scope` is `others`, the local
   * session is dropped even if the server cannot be reached, so the user is signed out of this
   * device in every case.
   */
  async signOut(options: { scope?: SignOutScope } = {}): Promise<Result<null>> {
    // A fresh token, because the server only revokes a session for a caller with a valid one.
    const current = await this.getSession();
    let error = current.error;
    if (current.data !== null) {
      const response = await this.#transport.send({
        method: 'POST',
        path: '/auth/v1/logout',
        accessToken: current.data.access_token,
        ...(options.scope === undefined
          ? {}
          : { query: new URLSearchParams({ scope: options.scope }) }),
      });
      error = response.error;
    }
    // A refused refresh has already signed the user out and told the listeners.
    if (options.scope !== 'others' && this.#session !== null) {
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
   * because the server has revoked the session. When another tab sharing the storage has
   * already renewed the session, its session is taken instead; when it has signed out, this
   * client signs out too.
   */
  async refreshSession(): Promise<Result<Session>> {
    this.#refreshing ??= this.#acrossTabs(() => this.#refresh()).finally(() => {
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

  /**
   * Changes the signed-in account and keeps the session's copy of the user current. The access
   * token carries `user_metadata` as it was when issued: call `refreshSession` for policies to
   * see new `data`.
   */
  async updateUser(update: UserUpdate): Promise<Result<User>> {
    const session = await this.getSession();
    if (session.error !== null) {
      return failure(session.error);
    }
    if (session.data === null) {
      return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
    }
    const response = await this.#transport.send({
      method: 'PUT',
      path: '/auth/v1/user',
      accessToken: session.data.access_token,
      body: { email: update.email, password: update.password, data: update.data },
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const user = parseWith(userSchema, response.data);
    // The session may have changed while the request ran: only the same one takes the new user.
    if (user.error === null && this.#session?.access_token === session.data.access_token) {
      await this.#replaceSession({ ...this.#session, user: user.data }, 'USER_UPDATED');
    }
    return user;
  }

  /** Reads how the project lets users in; needs no session. */
  async getSettings(): Promise<Result<Settings>> {
    const response = await this.#transport.send({ method: 'GET', path: '/auth/v1/settings' });
    return response.error === null
      ? parseWith(settingsSchema, response.data)
      : failure(response.error);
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
    body: Record<string, unknown>,
  ): Promise<Result<Session>> {
    const response = await this.#transport.send({
      method: 'POST',
      path,
      body,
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
    let current = this.#session;
    if (current === null) {
      return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
    }
    if (this.#storage !== undefined) {
      // Another tab may have renewed or ended the session since this one read it: its refresh
      // token would then be spent, and sending it again would make the server revoke the session.
      const stored = await this.#readStoredSession(this.#storage);
      if (stored === null) {
        await this.#replaceSession(null, 'SIGNED_OUT');
        return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
      }
      if (stored.refresh_token !== current.refresh_token) {
        await this.#replaceSession(
          stored,
          stored.user.id === current.user.id ? 'TOKEN_REFRESHED' : 'SIGNED_IN',
        );
        if (stored.expires_at * 1000 - Date.now() > refreshMarginMilliseconds) {
          return success(stored);
        }
        current = stored;
      }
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

  /**
   * Runs refresh while no other client sharing this storage key refreshes, through the Web Locks
   * API, which tabs of the same origin share. Without a storage there is nothing to share, and
   * a runtime without Web Locks, such as React Native, has no other tabs.
   */
  async #acrossTabs<T>(refresh: () => Promise<T>): Promise<T> {
    // The DOM types claim navigator and its locks always exist, which is not true outside browsers.
    const runtime: { navigator?: { locks?: LockManager } } = globalThis;
    const locks = runtime.navigator?.locks;
    if (this.#storage === undefined || locks === undefined) {
      return refresh();
    }
    return locks.request(`baseveo-refresh-${this.#storageKey}`, refresh);
  }

  /** Reads the stored session once, before the first operation that needs it. */
  async #load(): Promise<void> {
    this.#loading ??= this.#loadStoredSession();
    return this.#loading;
  }

  async #loadStoredSession(): Promise<void> {
    if (this.#storage !== undefined) {
      this.#session = await this.#readStoredSession(this.#storage);
    }
  }

  /** The stored session, or `null` when there is none or it is unusable. */
  async #readStoredSession(storage: SessionStorage): Promise<Session | null> {
    const stored = await storage.getItem(this.#storageKey);
    if (stored === null) {
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(stored);
    } catch {
      // Damaged or written by something else: drop it rather than fail every call.
      await storage.removeItem(this.#storageKey);
      return null;
    }
    const parsed = sessionSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
    await storage.removeItem(this.#storageKey);
    return null;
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
