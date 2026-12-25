/**
 * Sign-up, sign-in and the current session of the visitor of one request. The session is in an
 * `HttpOnly` cookie, never in the answers of these methods.
 * @module
 */
import {
  BaseveoError,
  type AuthClient,
  type Credentials,
  type EmailRedirectOptions,
  type Metadata,
  type RealtimeToken,
  type RequestOptions,
  type Result,
  type Settings,
  type SignInWithOtpCredentials,
  type SignOutScope,
  type SignUpCredentials,
  type User,
  type UserUpdate,
  type VerifyOtpParams,
} from '@baseveo/baseveo-js';
import {
  authenticationMethodSchema,
  createCodeChallenge,
  failure,
  parseWith,
  realtimeTokenSchema,
  success,
  userSchema,
  type Request,
  type Transport,
} from '@baseveo/baseveo-js/internal';
import { z } from 'zod';

import { ServerMFAClient } from './mfa.js';
import { isSafe, parseApplicationPath, type IncomingRequest } from './origins.js';
import { applicationSessionSchema, type SessionCookies } from './session-cookie.js';

const signedInSchema = z.object({ user: userSchema, session: applicationSessionSchema });
const confirmationSentSchema = z.object({ confirmation_sent: z.literal(true) });
const otherAddressMustConfirmSchema = z.object({ message: z.string() }).strict();

const currentSessionSchema = z.object({
  user: userSchema,
  session: z.object({
    /** `aal1` after a first factor, `aal2` after a second one. */
    aal: z.enum(['aal1', 'aal2']),
    amr: z.array(authenticationMethodSchema),
  }),
});

/** The user of the session, and how they signed in. */
export type CurrentSession = z.output<typeof currentSessionSchema>;

/** Where to sign in with OAuth, and where to come back. */
export interface OAuthOptions {
  /** A provider the server is configured for, such as `google` or `github`; see `getSettings`. */
  provider: string;
  /**
   * The full address of the route that calls `finishOAuth`, on a trusted origin that auth allows
   * too (`SITE_URL` or `ADDITIONAL_REDIRECT_URLS`).
   */
  redirectTo: string;
  /** The page of the application to open afterwards, such as `/account`; `/` by default. */
  returnTo?: string;
}

/** What a client for one request gives to its auth client. */
export interface AuthDependencies {
  request: IncomingRequest;
  refusal: BaseveoError | undefined;
  trustedOrigins: readonly string[];
  url: string;
  cookies: SessionCookies;
  /** Sends requests with the session. */
  asUser: Transport;
  /** Sends requests without it: signing in never depends on an old cookie. */
  asVisitor: Transport;
  /** Sends requests with a session that is not in the cookie. */
  asSession: (credential: string) => Transport;
  /** The SDK's own client, for the calls that need no session. */
  visitorAuth: AuthClient;
}

/** Signs the visitor of one request in and out, and tells who they are. */
export class ServerAuthClient {
  readonly #dependencies: AuthDependencies;
  readonly #cookies: SessionCookies;
  /** Second factors of the signed-in user. */
  readonly mfa: ServerMFAClient;

  constructor(dependencies: AuthDependencies) {
    this.#dependencies = dependencies;
    this.#cookies = dependencies.cookies;
    this.mfa = new ServerMFAClient(dependencies.asUser, {
      credential: () => this.#requireCredential(),
      session: (options) => this.getSession(options),
      refuseAction: () => this.#refuseAction(),
      refuseSessionChange: () => this.#refuseSessionChange(),
      adopt: (response) => this.#adopt(response),
    });
  }

  /**
   * The signed-in user and the level of their session, checked by auth now, or `null` for a
   * visitor who is not signed in. An error is never a visitor: `invalid_session` means that the
   * session is over, `session_check_unavailable` that it could not be checked.
   */
  async getSession(options: RequestOptions = {}): Promise<Result<CurrentSession | null>> {
    const credential = await this.#cookies.credential();
    if (credential.error !== null) {
      return failure(credential.error);
    }
    if (credential.data === undefined) {
      return success(null);
    }
    const response = await this.#dependencies.asUser.send({
      method: 'GET',
      path: '/auth/v1/session',
      limits: options,
    });
    return response.error === null
      ? parseWith(currentSessionSchema, response.data)
      : failure(response.error);
  }

  /** The signed-in user, checked by auth now, or `null` for a visitor; see `getSession`. */
  async getUser(options: RequestOptions = {}): Promise<Result<User | null>> {
    const session = await this.getSession(options);
    return session.error === null
      ? success(session.data === null ? null : session.data.user)
      : failure(session.error);
  }

  /**
   * Creates an account and signs it in. `data` is `null` when the address must be confirmed
   * first: the answer is then the same whether or not it already had an account.
   */
  async signUp(
    credentials: SignUpCredentials,
    options: RequestOptions = {},
  ): Promise<Result<User | null>> {
    return this.#signIn(
      '/auth/v1/signup',
      {
        email: credentials.email,
        password: credentials.password,
        data: credentials.data,
        redirect_to: credentials.redirectTo,
      },
      options,
      confirmationSentSchema,
    );
  }

  /** Signs in with email and password. */
  async signInWithPassword(
    credentials: Credentials,
    options: RequestOptions = {},
  ): Promise<Result<User>> {
    return requireUser(
      await this.#signIn(
        '/auth/v1/token?grant_type=password',
        { email: credentials.email, password: credentials.password },
        options,
      ),
    );
  }

  /** Creates a user without address or password and signs them in. */
  async signInAnonymously(
    options: { data?: Metadata } & RequestOptions = {},
  ): Promise<Result<User>> {
    return requireUser(await this.#signIn('/auth/v1/anonymous', { data: options.data }, options));
  }

  /**
   * Signs in with an email's link or code. The page that the link opens shows a button, and only
   * the POST of that button calls this: mail scanners open links, and would use the token up.
   * `data` is `null` for the first of the two addresses that confirm a change of address.
   */
  async verifyOtp(
    params: VerifyOtpParams,
    options: RequestOptions = {},
  ): Promise<Result<User | null>> {
    return this.#signIn(
      '/auth/v1/verify',
      'token' in params
        ? { type: params.type, token: params.token }
        : { type: params.type, email: params.email, code: params.code },
      options,
      params.type === 'email_change' ? otherAddressMustConfirmSchema : undefined,
    );
  }

  /**
   * Starts a sign-in with an OAuth provider and returns the address to redirect the browser to.
   * A cookie keeps the attempt for 10 minutes; a new attempt in the same browser replaces it.
   */
  async signInWithOAuth(options: OAuthOptions): Promise<Result<{ url: string }>> {
    const refused = this.#refuseSessionChange();
    if (refused !== undefined) {
      return failure(refused);
    }
    const returnTo = parseApplicationPath(options.returnTo ?? '/');
    if (returnTo === undefined) {
      return failure(
        new BaseveoError(0, 'invalid_input', 'returnTo is not a path of the application'),
      );
    }
    if (
      !URL.canParse(options.redirectTo) ||
      !this.#dependencies.trustedOrigins.includes(new URL(options.redirectTo).origin)
    ) {
      return failure(
        new BaseveoError(0, 'invalid_input', 'redirectTo is not on one of trustedOrigins'),
      );
    }
    const pkce = await createCodeChallenge();
    if (pkce === undefined) {
      return failure(new BaseveoError(0, 'crypto_unavailable', 'OAuth sign-in needs Web Crypto'));
    }
    const saved = await this.#cookies.saveAttempt({ verifier: pkce.verifier, return_to: returnTo });
    if (saved.error !== null) {
      return failure(saved.error);
    }
    const query = new URLSearchParams({
      provider: options.provider,
      redirect_to: options.redirectTo,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
    });
    return success({ url: `${this.#dependencies.url}/auth/v1/authorize?${query.toString()}` });
  }

  /**
   * Finishes an OAuth sign-in in the route the browser came back to, from the parameters of its
   * address (`code`, or `error`). Works in a GET, and only in the browser that started the
   * sign-in, so that nobody can sign a visitor in to another account. Redirect to `returnTo`.
   */
  async finishOAuth(
    parameters: URLSearchParams,
    options: RequestOptions = {},
  ): Promise<Result<{ user: User; returnTo: string }>> {
    const refused = this.#dependencies.refusal ?? this.#cookies.refuseReadOnly();
    if (refused !== undefined) {
      return failure(refused);
    }
    const attempt = await this.#cookies.takeAttempt();
    if (attempt.error !== null) {
      return failure(attempt.error);
    }
    const code = parameters.get('code');
    if (code === null) {
      // Anyone can write the address: only what looks like an error code is passed on.
      const reason = /^[a-z0-9_]{1,64}$/.exec(parameters.get('error') ?? '')?.[0];
      return failure(
        new BaseveoError(400, reason ?? 'missing_code', 'the provider did not sign the user in'),
      );
    }
    const response = await this.#dependencies.asVisitor.send({
      method: 'POST',
      path: '/auth/v1/token',
      query: new URLSearchParams({ grant_type: 'pkce' }),
      body: { auth_code: code, code_verifier: attempt.data.verifier },
      limits: options,
    });
    const user =
      response.error === null
        ? await this.#adoptOrRevoke(response.data)
        : failure<User>(response.error);
    // The cookie is not signed: what it says is checked again.
    return user.error === null
      ? success({ user: user.data, returnTo: parseApplicationPath(attempt.data.return_to) ?? '/' })
      : failure(user.error);
  }

  /**
   * Ends sessions, this one by default, and deletes the cookie unless `scope` is `others`. The
   * cookie stays when auth could not be reached: the session is then still open.
   */
  async signOut(options: { scope?: SignOutScope } & RequestOptions = {}): Promise<Result<null>> {
    const scope = options.scope ?? 'local';
    const refused = scope === 'others' ? this.#refuseAction() : this.#refuseSessionChange();
    if (refused !== undefined) {
      return failure(refused);
    }
    const credential = await this.#cookies.credential();
    if (credential.error === null && credential.data === undefined) {
      return success(null);
    }
    const { error } = await this.#dependencies.asUser.send({
      method: 'POST',
      path: '/auth/v1/logout',
      query: new URLSearchParams({ scope }),
      limits: options,
    });
    if (scope === 'others') {
      return error === null ? success(null) : failure(error);
    }
    // A session that is already over is signed out.
    return error === null || error.code === 'invalid_session'
      ? this.#cookies.clear()
      : failure(error);
  }

  /**
   * Changes the signed-in account. A new password ends the other sessions, and replaces the
   * cookie of this one. If the answer is lost on the way, the user signs in again with the new
   * password.
   */
  async updateUser(
    update: UserUpdate,
    options: EmailRedirectOptions & RequestOptions = {},
  ): Promise<Result<User>> {
    const newPassword = update.password !== undefined;
    const response = await this.#sendAsUser(
      newPassword ? this.#refuseSessionChange() : this.#refuseAction(),
      {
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
        limits: options,
      },
    );
    if (response.error !== null) {
      return failure(response.error);
    }
    return newPassword ? this.#adopt(response.data) : parseWith(userSchema, response.data);
  }

  /** Emails the user a code to send as `nonce` to `updateUser`, valid 5 minutes in this session. */
  async reauthenticate(options: RequestOptions = {}): Promise<Result<null>> {
    const response = await this.#sendAsUser(this.#refuseAction(), {
      method: 'POST',
      path: '/auth/v1/reauthenticate',
      limits: options,
    });
    return response.error === null ? success(null) : failure(response.error);
  }

  /** Sends a sign-in email. The answer is the same whether or not the address has an account. */
  async signInWithOtp(
    credentials: SignInWithOtpCredentials,
    options: RequestOptions = {},
  ): Promise<Result<null>> {
    const refused = this.#refuseAction();
    return refused === undefined
      ? this.#dependencies.visitorAuth.signInWithOtp(credentials, options)
      : failure(refused);
  }

  /** Sends a password reset email. The answer is the same whether or not the account exists. */
  async resetPasswordForEmail(
    email: string,
    options: EmailRedirectOptions & RequestOptions = {},
  ): Promise<Result<null>> {
    const refused = this.#refuseAction();
    return refused === undefined
      ? this.#dependencies.visitorAuth.resetPasswordForEmail(email, options)
      : failure(refused);
  }

  /** Sends the sign-up confirmation email again. */
  async resend(
    options: { email: string } & EmailRedirectOptions,
    limits: RequestOptions = {},
  ): Promise<Result<null>> {
    const refused = this.#refuseAction();
    return refused === undefined
      ? this.#dependencies.visitorAuth.resend(options, limits)
      : failure(refused);
  }

  /** Reads how the project lets users in; needs no session. */
  async getSettings(options: RequestOptions = {}): Promise<Result<Settings>> {
    return this.#dependencies.visitorAuth.getSettings(options);
  }

  /**
   * A token for the page, that only realtime accepts and that lasts 5 minutes at most, or `null`
   * for a visitor who is not signed in. See `realtimeTokenResponse` of the client.
   */
  async getRealtimeToken(options: RequestOptions = {}): Promise<Result<RealtimeToken | null>> {
    const credential = await this.#cookies.credential();
    if (credential.error !== null) {
      return failure(credential.error);
    }
    if (credential.data === undefined) {
      return success(null);
    }
    const response = await this.#dependencies.asUser.send({
      method: 'POST',
      path: '/auth/v1/realtime-token',
      limits: options,
    });
    return response.error === null
      ? parseWith(realtimeTokenSchema, response.data)
      : failure(response.error);
  }

  /**
   * Refuses what a link could trigger: another site can make a browser follow a link with its
   * cookies, so nothing changes in a GET.
   */
  #refuseAction(): BaseveoError | undefined {
    return (
      this.#dependencies.refusal ??
      (isSafe(this.#dependencies.request)
        ? new BaseveoError(
            0,
            'action_required',
            `a ${this.#dependencies.request.method} request changes nothing: do it in a POST`,
          )
        : undefined)
    );
  }

  #refuseSessionChange(): BaseveoError | undefined {
    return this.#refuseAction() ?? this.#cookies.refuseReadOnly();
  }

  async #requireCredential(): Promise<Result<string>> {
    const credential = await this.#cookies.credential();
    if (credential.error !== null) {
      return failure(credential.error);
    }
    return credential.data === undefined
      ? failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'))
      : success(credential.data);
  }

  async #sendAsUser(refused: BaseveoError | undefined, request: Request): Promise<Result<unknown>> {
    if (refused !== undefined) {
      return failure(refused);
    }
    const credential = await this.#requireCredential();
    return credential.error === null
      ? this.#dependencies.asUser.send(request)
      : failure(credential.error);
  }

  /** Opens a session. `pendingSchema` is the answer that means there is none yet. */
  async #signIn(
    target: string,
    body: Record<string, unknown>,
    limits: RequestOptions,
    pendingSchema?: z.ZodType,
  ): Promise<Result<User | null>> {
    const refused = this.#refuseSessionChange();
    if (refused !== undefined) {
      return failure(refused);
    }
    const [path = target, query] = target.split('?');
    const response = await this.#dependencies.asVisitor.send({
      method: 'POST',
      path,
      ...(query === undefined ? {} : { query: new URLSearchParams(query) }),
      body,
      limits,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    if (pendingSchema?.safeParse(response.data).success === true) {
      return success(null);
    }
    return this.#adoptOrRevoke(response.data);
  }

  /** Adopts a session just opened, and closes it if the browser cannot receive it. */
  async #adoptOrRevoke(response: unknown): Promise<Result<User>> {
    const adopted = await this.#adopt(response);
    const opened = signedInSchema.safeParse(response);
    if (adopted.error !== null && opened.success) {
      await this.#dependencies
        .asSession(opened.data.session.credential)
        .send({ method: 'POST', path: '/auth/v1/logout' });
    }
    return adopted;
  }

  /** Puts the session of an answer in the cookie. */
  async #adopt(response: unknown): Promise<Result<User>> {
    if (typeof response === 'object' && response !== null && 'access_token' in response) {
      return failure(
        new BaseveoError(
          0,
          'sessions_not_supported',
          'Baseveo answered with tokens instead of a session: its gateway or auth is too old for @baseveo/ssr',
        ),
      );
    }
    const signedIn = parseWith(signedInSchema, response);
    if (signedIn.error !== null) {
      return failure(signedIn.error);
    }
    const saved = await this.#cookies.save(signedIn.data.session);
    return saved.error === null ? success(signedIn.data.user) : failure(saved.error);
  }
}

/** For the routes that always open a session. */
function requireUser(result: Result<User | null>): Result<User> {
  if (result.error !== null) {
    return failure(result.error);
  }
  return result.data === null
    ? failure(new BaseveoError(0, 'invalid_response', 'the answer holds no session'))
    : success(result.data);
}
