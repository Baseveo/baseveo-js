/**
 * Sign-up, sign-in and session handling against `baseveo-auth`, reached through the gateway
 * under `/auth/v1`.
 * @module
 */
import { z } from 'zod';

import { AuthAdminClient } from './auth-admin.js';
import { AuthMFAClient } from './auth-mfa.js';
import { createCodeChallenge } from './auth-pkce.js';
import { userSchema, type Metadata, type User } from './auth-user.js';
import {
  BaseveoError,
  failure,
  parseWith,
  success,
  interruption,
  unlessInterrupted,
  type Request,
  type RequestOptions,
  type Result,
  type Transport,
} from './http.js';

const sessionSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  /** Unix time, in seconds, after which the access token is refused. */
  expires_at: z.number(),
  refresh_token: z.string(),
  user: userSchema,
});

// Sign-up's answer when the account must confirm its address before getting a session.
const confirmationSentSchema = z.object({ confirmation_sent: z.literal(true) });

/** What `/verify` answers, without a session, to the first of the two confirmations of a secure address change. */
const otherAddressMustConfirmSchema = z.object({ message: z.string() }).strict();

const settingsSchema = z.object({
  /** `email` when sign-in by password is open, then the configured OAuth providers. */
  providers: z.array(z.string()),
  /**
   * Whether `signUp` is open; when not, accounts come from invitations only. Servers older than
   * the setting do not send it, and their sign-up is always open.
   */
  signup_enabled: z.boolean().default(true),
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

/**
 * Where an email's link leads, for the methods that send one. A mobile application gives a
 * universal link or an app link: the server refuses its own schemes (`myapp://`) here.
 */
export interface EmailRedirectOptions {
  /**
   * The page the email's link opens instead of the server's `SITE_URL`, with `type` and `token`
   * added to its query. Its origin must be allowed (`SITE_URL` or `ADDITIONAL_REDIRECT_URLS`),
   * and it must be an http or https address, otherwise the request fails with `invalid_redirect`.
   */
  redirectTo?: string;
}

/** Email and password of a new account, with its first `user_metadata`. */
export interface SignUpCredentials extends Credentials, EmailRedirectOptions {
  data?: Metadata;
}

/** What to change on the signed-in account; at least one field. */
export interface UserUpdate {
  /**
   * Asks for a change of address. By default a link goes to each address and both must be used;
   * when the server turns secure address change off, only the link sent to the new one
   * confirms it. Until then the user keeps the current address and `new_email` shows the
   * pending one.
   */
  email?: string;
  /** Ends the other sessions and cancels a pending address change. */
  password?: string;
  /** Merged into `user_metadata`. */
  data?: Metadata;
  /**
   * A change of `password` or `email` needs a fresh proof, however recent the sign-in: this
   * field, `nonce`, or a second factor verified in this session less than 5 minutes ago (as
   * after a password reset link). Without one the server answers 401 `reauthentication_needed`.
   */
  currentPassword?: string;
  /**
   * The code `reauthenticate` emails, for users without a password; it only works in the session
   * that asked for it, within 5 minutes.
   */
  nonce?: string;
}

/** What an email link or code is for, as its `type` parameter says. */
export type EmailLinkType = 'signup' | 'recovery' | 'magiclink' | 'email_change' | 'invite';

/**
 * Proof from an email: the `type` and `token` of the link the application's page was opened
 * with, or the 6-digit code with the address it was sent to. An `email_change` code is checked
 * with the account's current address.
 */
export type VerifyOtpParams =
  { type: EmailLinkType; token: string } | { type: EmailLinkType; email: string; code: string };

/** The address to send a sign-in link and code to. */
export interface SignInWithOtpCredentials extends EmailRedirectOptions {
  email: string;
  /** Creates an account without a password for an unknown address; `true` by default. */
  createUser?: boolean;
  /** The `user_metadata` of an account created here. */
  data?: Metadata;
}

/** Where to sign in with OAuth, and where to come back. */
export interface SignInWithOAuthOptions {
  /** A provider the server is configured for, such as `google` or `github`; see `getSettings`. */
  provider: string;
  /**
   * The page the browser comes back to with `?code=…`, whose origin the server must allow
   * (`SITE_URL` or `ADDITIONAL_REDIRECT_URLS`). The server's `SITE_URL` by default.
   */
  redirectTo?: string;
  /** Returns the address without sending the browser there, for a popup or a native app. */
  skipBrowserRedirect?: boolean;
}

/** The provider's sign-in, through the server, that the browser is sent to. */
export interface OAuthRedirect {
  provider: string;
  url: string;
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
  readonly #url: string;
  readonly #storage: SessionStorage | undefined;
  readonly #storageKey: string;
  readonly #listeners = new Set<AuthListener>();
  #session: Session | null = null;
  #loading: Promise<void> | undefined;
  // The PKCE verifier of an OAuth sign-in when there is no storage to keep it across the
  // redirect: then only a sign-in finished without leaving the page, such as in a popup, works.
  #codeVerifier: string | undefined;
  // Shared by concurrent callers in this client; #acrossTabs does the same between the clients
  // of a browser. The server revokes the whole session when a refresh token is used twice, so
  // two parallel refreshes would sign the user out.
  #refreshing: Promise<Result<Session>> | undefined;
  /** Account administration; works only for a client created with the service role key. */
  readonly admin: AuthAdminClient;
  /** Second factors of the signed-in user. */
  readonly mfa: AuthMFAClient<Session>;

  constructor(
    transport: Transport,
    url: string,
    storage: SessionStorage | undefined,
    storageKey: string,
  ) {
    this.#transport = transport;
    this.#url = url;
    this.#storage = storage;
    this.#storageKey = storageKey;
    this.admin = new AuthAdminClient(transport);
    this.mfa = new AuthMFAClient(transport, {
      getSession: (options) => this.getSession(options),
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

  /**
   * Creates an account and signs it in. `data` becomes its `user_metadata`. When the server
   * requires the address to be confirmed first, `data` is `null`: the user signs in with the
   * link or code of the email they receive, through `verifyOtp`. The answer is then the same
   * whether or not the address already had an account.
   */
  async signUp(
    credentials: SignUpCredentials,
    options: RequestOptions = {},
  ): Promise<Result<Session | null>> {
    const response = await this.#transport.send({
      method: 'POST',
      path: '/auth/v1/signup',
      body: {
        email: credentials.email,
        password: credentials.password,
        data: credentials.data,
        redirect_to: credentials.redirectTo,
      },
      limits: options,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    if (confirmationSentSchema.safeParse(response.data).success) {
      return success(null);
    }
    return this.#adoptNewSession(response.data);
  }

  /**
   * Signs in with an email's link or code: confirms an address, signs in after `signInWithOtp`,
   * accepts an invitation, confirms an address change, or opens the session in which the user
   * chooses a new password through `updateUser` after `resetPasswordForEmail`. A link's page
   * should remove the token from its URL once it is used. For the first of the two addresses
   * that confirm a secure address change, `data` is `null`: no session opens until the other
   * address confirms too.
   */
  async verifyOtp(
    params: VerifyOtpParams,
    options: RequestOptions = {},
  ): Promise<Result<Session | null>> {
    const body =
      'token' in params
        ? { type: params.type, token: params.token }
        : { type: params.type, email: params.email, code: params.code };
    const response = await this.#transport.send({
      method: 'POST',
      path: '/auth/v1/verify',
      body,
      limits: options,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    if (
      params.type === 'email_change' &&
      otherAddressMustConfirmSchema.safeParse(response.data).success
    ) {
      return success(null);
    }
    return this.#adoptNewSession(response.data);
  }

  /**
   * Sends the sign-up confirmation email again, with a new link and code that replace the
   * previous ones. The answer is the same whether or not an email is sent, so it reveals no
   * account.
   */
  async resend(
    options: { email: string } & EmailRedirectOptions,
    limits: RequestOptions = {},
  ): Promise<Result<null>> {
    return this.#requestEmail(
      '/auth/v1/resend',
      {
        email: options.email,
        redirect_to: options.redirectTo,
      },
      limits,
    );
  }

  /**
   * Sends a password reset email. Its link or code, given to `verifyOtp` with type `recovery`,
   * opens a session in which `updateUser({ password })` sets the new password. The answer is the
   * same whether or not the address has an account.
   */
  async resetPasswordForEmail(
    email: string,
    options: EmailRedirectOptions & RequestOptions = {},
  ): Promise<Result<null>> {
    return this.#requestEmail(
      '/auth/v1/recover',
      { email, redirect_to: options.redirectTo },
      options,
    );
  }

  /**
   * Sends a sign-in email, whose link or code, given to `verifyOtp` with type `magiclink`,
   * opens a session without a password. The answer is the same whether or not the address has
   * an account.
   */
  async signInWithOtp(
    credentials: SignInWithOtpCredentials,
    options: RequestOptions = {},
  ): Promise<Result<null>> {
    return this.#requestEmail(
      '/auth/v1/otp',
      {
        email: credentials.email,
        create_user: credentials.createUser,
        data: credentials.data,
        redirect_to: credentials.redirectTo,
      },
      options,
    );
  }

  /**
   * Creates a user without address or password and signs them in, so a visitor can start
   * before signing up; `data` becomes their `user_metadata`. They keep their account, and its
   * rows, by giving an address with `updateUser({ email })` and confirming it. Needs
   * `ANONYMOUS_SIGN_IN_ENABLED` on the server.
   */
  async signInAnonymously(
    options: { data?: Metadata } & RequestOptions = {},
  ): Promise<Result<Session>> {
    return this.#startSession('/auth/v1/anonymous', undefined, { data: options.data }, options);
  }

  /** Signs in with email and password. */
  async signInWithPassword(
    credentials: Credentials,
    options: RequestOptions = {},
  ): Promise<Result<Session>> {
    return this.#startSession(
      '/auth/v1/token',
      'password',
      {
        email: credentials.email,
        password: credentials.password,
      },
      options,
    );
  }

  /**
   * Starts a sign-in with an OAuth provider: keeps a PKCE verifier, then sends the browser to
   * the provider through the server. The browser comes back to `redirectTo` with `?code=…`,
   * which `exchangeCodeForSession` turns into a session, or with `?error=…`. The verifier is
   * kept in the client's storage, so the page that opens on return finds it; without a storage,
   * only this client can finish the sign-in.
   */
  async signInWithOAuth(options: SignInWithOAuthOptions): Promise<Result<OAuthRedirect>> {
    const pkce = await createCodeChallenge();
    if (pkce === undefined) {
      return failure(
        new BaseveoError(
          0,
          'crypto_unavailable',
          'OAuth sign-in needs Web Crypto, which browsers only give to https or localhost pages',
        ),
      );
    }
    if (this.#storage === undefined) {
      this.#codeVerifier = pkce.verifier;
    } else {
      await this.#storage.setItem(this.#codeVerifierKey(), pkce.verifier);
    }
    const query = new URLSearchParams({ provider: options.provider });
    if (options.redirectTo !== undefined) {
      query.set('redirect_to', options.redirectTo);
    }
    query.set('code_challenge', pkce.challenge);
    query.set('code_challenge_method', 'S256');
    const url = `${this.#url}/auth/v1/authorize?${query.toString()}`;

    // The DOM types claim location always exists, which is not true outside browsers.
    const runtime: { location?: { assign(url: string): void } } = globalThis;
    if (options.skipBrowserRedirect !== true && runtime.location !== undefined) {
      runtime.location.assign(url);
    }
    return success({ provider: options.provider, url });
  }

  /**
   * Finishes an OAuth sign-in: exchanges the `code` the browser came back with, and the
   * verifier `signInWithOAuth` kept, for a session. The code works once and for 5 minutes. The
   * page should remove it from its URL afterwards.
   */
  async exchangeCodeForSession(
    authCode: string,
    options: RequestOptions = {},
  ): Promise<Result<Session>> {
    if (options.signal?.aborted === true) {
      return failure(interruption(options.signal));
    }
    const verifier =
      this.#storage === undefined
        ? this.#codeVerifier
        : await this.#storage.getItem(this.#codeVerifierKey());
    if (verifier === undefined || verifier === null) {
      return failure(
        new BaseveoError(
          400,
          'missing_code_verifier',
          'no OAuth sign-in was started with this storage, or it was already finished',
        ),
      );
    }
    // Forgotten before the exchange: the server burns the code even when the exchange fails.
    if (this.#storage === undefined) {
      this.#codeVerifier = undefined;
    } else {
      await this.#storage.removeItem(this.#codeVerifierKey());
    }
    return this.#startSession(
      '/auth/v1/token',
      'pkce',
      {
        auth_code: authCode,
        code_verifier: verifier,
      },
      options,
    );
  }

  /**
   * Ends sessions on the server, this one by default. Unless `scope` is `others`, the local
   * session is dropped even if the server cannot be reached or the call is cancelled, so the
   * user is signed out of this device in every case.
   */
  async signOut(options: { scope?: SignOutScope } & RequestOptions = {}): Promise<Result<null>> {
    // A fresh token, because the server only revokes a session for a caller with a valid one.
    const { error } = await this.#transport.bounded<unknown>(
      { limits: options },
      async (limits) => {
        const current = await this.getSession(limits);
        if (current.error !== null || current.data === null) {
          return current;
        }
        return this.#transport.send({
          method: 'POST',
          path: '/auth/v1/logout',
          accessToken: current.data.access_token,
          ...(options.scope === undefined
            ? {}
            : { query: new URLSearchParams({ scope: options.scope }) }),
          limits,
        });
      },
    );
    // A cancelled call may not have read the stored session.
    await this.#load();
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
  async getSession(options: RequestOptions = {}): Promise<Result<Session | null>> {
    return this.#transport.bounded({ limits: options }, ({ signal }) =>
      unlessInterrupted(signal, () => this.#currentSession()),
    );
  }

  async #currentSession(): Promise<Result<Session | null>> {
    await this.#load();
    const session = this.#session;
    if (session === null) {
      return success(null);
    }
    if (session.expires_at * 1000 - Date.now() > refreshMarginMilliseconds) {
      return success(session);
    }
    return this.#sharedRefresh();
  }

  /**
   * Exchanges the refresh token for a new session. A refused refresh token signs the user out,
   * because the server has revoked the session. When another tab sharing the storage has
   * already renewed the session, its session is taken instead; when it has signed out, this
   * client signs out too.
   *
   * `options` bound how long this call waits, not the renewal itself, which other calls may be
   * waiting for: it goes on, and the next call takes its result.
   */
  async refreshSession(options: RequestOptions = {}): Promise<Result<Session>> {
    return this.#transport.bounded({ limits: options }, ({ signal }) =>
      unlessInterrupted(signal, () => this.#sharedRefresh()),
    );
  }

  async #sharedRefresh(): Promise<Result<Session>> {
    this.#refreshing ??= this.#acrossTabs(() => this.#refresh()).finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  /** Reads the signed-in user from the server, which also checks that the session is still valid. */
  async getUser(options: RequestOptions = {}): Promise<Result<User>> {
    const response = await this.#sendAsUser(options, {
      method: 'GET',
      path: '/auth/v1/user',
    });
    return response.error === null
      ? parseWith(userSchema, response.data.body)
      : failure(response.error);
  }

  /**
   * Changes the signed-in account and keeps the session's copy of the user current. The access
   * token carries `user_metadata` as it was when issued: call `refreshSession` for policies to
   * see new `data`. `options.redirectTo` is the page the link of an address change opens.
   */
  async updateUser(
    update: UserUpdate,
    options: EmailRedirectOptions & RequestOptions = {},
  ): Promise<Result<User>> {
    const response = await this.#sendAsUser(options, {
      method: 'PUT',
      path: '/auth/v1/user',
      body: {
        email: update.email,
        password: update.password,
        data: update.data,
        redirect_to: options.redirectTo,
        current_password: update.currentPassword,
        nonce: update.nonce,
      },
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    const user = parseWith(userSchema, response.data.body);
    // The session may have changed while the request ran: only the same one takes the new user.
    if (user.error === null && this.#session?.access_token === response.data.accessToken) {
      await this.#replaceSession({ ...this.#session, user: user.data }, 'USER_UPDATED');
    }
    return user;
  }

  /**
   * Emails a six-digit code to the signed-in user's address, to send as `nonce` to `updateUser`
   * when changing the password or the address without the current password. The code works
   * once, only from this session, and expires after 5 minutes.
   */
  async reauthenticate(options: RequestOptions = {}): Promise<Result<null>> {
    const response = await this.#sendAsUser(options, {
      method: 'POST',
      path: '/auth/v1/reauthenticate',
    });
    return response.error === null ? success(null) : failure(response.error);
  }

  /** Reads how the project lets users in; needs no session. */
  async getSettings(options: RequestOptions = {}): Promise<Result<Settings>> {
    const response = await this.#transport.send({
      method: 'GET',
      path: '/auth/v1/settings',
      limits: options,
    });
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
  async accessToken(options: RequestOptions = {}): Promise<Result<string | undefined>> {
    const session = await this.getSession(options);
    if (session.error !== null) {
      return failure(session.error);
    }
    return success(session.data?.access_token);
  }

  /** Sends request with the signed-in user's token; waiting for the token counts in limits. */
  async #sendAsUser(
    limits: RequestOptions,
    request: Request,
  ): Promise<Result<{ body: unknown; accessToken: string }>> {
    return this.#transport.bounded({ limits }, async (shared) => {
      const session = await this.getSession(shared);
      if (session.error !== null) {
        return failure(session.error);
      }
      if (session.data === null) {
        return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
      }
      const accessToken = session.data.access_token;
      const response = await this.#transport.send({ ...request, accessToken, limits: shared });
      return response.error === null
        ? success({ body: response.data, accessToken })
        : failure(response.error);
    });
  }

  async #startSession(
    path: string,
    grantType: string | undefined,
    body: Record<string, unknown>,
    limits: RequestOptions,
  ): Promise<Result<Session>> {
    const response = await this.#transport.send({
      method: 'POST',
      path,
      body,
      ...(grantType === undefined ? {} : { query: new URLSearchParams({ grant_type: grantType }) }),
      limits,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    return this.#adoptNewSession(response.data);
  }

  /** Checks a session the server has just opened, then keeps and announces it. */
  async #adoptNewSession(response: unknown): Promise<Result<Session>> {
    const session = parseWith(sessionSchema, response);
    if (session.error === null) {
      await this.#load();
      await this.#replaceSession(session.data, 'SIGNED_IN');
    }
    return session;
  }

  #codeVerifierKey(): string {
    return `${this.#storageKey}-code-verifier`;
  }

  /** Asks the server to send an email; it answers without a body. */
  async #requestEmail(
    path: string,
    body: Record<string, unknown>,
    limits: RequestOptions,
  ): Promise<Result<null>> {
    const response = await this.#transport.send({ method: 'POST', path, body, limits });
    return response.error === null ? success(null) : failure(response.error);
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
      // Never cut short, even by the client's timeout: other calls wait for it, and the server
      // may have spent the refresh token already, which must not be sent twice.
      limits: { timeout: Infinity },
    });
    if (this.#session?.refresh_token !== current.refresh_token) {
      // Signed out, or signed in again, while the renewal ran: its answer comes too late.
      return this.#session === null
        ? failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'))
        : success(this.#session);
    }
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
