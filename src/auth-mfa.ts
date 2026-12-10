/**
 * Second factors of the signed-in user: TOTP enrolment, challenges, verification, recovery codes
 * and the assurance level of the session (decision 0023).
 * @module
 */
import { z } from 'zod';

import type { Factor } from './auth-user.js';
import { BaseveoError, failure, parseWith, success, type Result, type Transport } from './http.js';

/** The assurance level of a session: `aal1` after a first factor, `aal2` after a TOTP code. */
export type AssuranceLevel = 'aal1' | 'aal2';

const enrolmentSchema = z.object({
  id: z.string(),
  factor_type: z.literal('totp'),
  friendly_name: z.string(),
  totp: z.object({
    /** The base32 secret, for typing into the app by hand. */
    secret: z.string(),
    /** The `otpauth://` URI the QR code holds. */
    uri: z.string(),
    /** An SVG `data:` URI, to show as is in an `<img>`. */
    qr_code: z.string(),
  }),
});

const challengeSchema = z.object({
  id: z.string(),
  /** Unix time, in seconds, after which the challenge is refused. */
  expires_at: z.number(),
});

const recoveryCodesSchema = z.object({
  /** Ten one-time codes such as `7k2mq-x9df4`, shown only now. */
  codes: z.array(z.string()),
});

const recoveryCodesStatusSchema = z.object({
  /** How many codes are still unused. */
  remaining: z.number(),
  /** When the codes were generated, `null` when the user has none. */
  created_at: z.string().nullable(),
});

const authenticationMethodSchema = z.object({ method: z.string(), timestamp: z.number() });

const tokenClaimsSchema = z.object({
  aal: z.enum(['aal1', 'aal2']).optional(),
  amr: z.array(authenticationMethodSchema).optional(),
});

/** A new factor, with what the user needs to add it to their app. The secret is shown once. */
export type Enrolment = z.output<typeof enrolmentSchema>;

/** A challenge to answer with a code within five minutes, from the same session. */
export type Challenge = z.output<typeof challengeSchema>;

/** New recovery codes, to show the user once so they keep them somewhere safe. */
export type RecoveryCodes = z.output<typeof recoveryCodesSchema>;

/** How many recovery codes the user has left, without revealing them. */
export type RecoveryCodesStatus = z.output<typeof recoveryCodesStatusSchema>;

/** One way the user proved who they are in this session, and when (Unix seconds). */
export type AuthenticationMethod = z.output<typeof authenticationMethodSchema>;

/** The user's factors: all of them, and the verified TOTP ones that can raise a session. */
export interface FactorList {
  all: Factor[];
  totp: Factor[];
}

/** Where the session stands, and whether a code would raise it. */
export interface AssuranceLevels {
  /** The level of the current access token, `null` when nobody is signed in. */
  currentLevel: AssuranceLevel | null;
  /** `aal2` once the user has a verified factor: the application should then ask for a code. */
  nextLevel: AssuranceLevel | null;
  currentAuthenticationMethods: AuthenticationMethod[];
}

/** What the MFA client needs from the session it works on. */
export interface SessionAccess<SessionType> {
  /** The current session, renewed if needed, or `null` when nobody is signed in. */
  getSession(): Promise<Result<SessionType | null>>;
  /** Replaces the session after a verification raised it. */
  adoptVerifiedSession(response: unknown): Promise<Result<SessionType>>;
  /** Removes a factor from the kept copy of the user. */
  forgetFactor(factorId: string): Promise<void>;
}

interface SessionShape {
  access_token: string;
  user: { factors: Factor[] };
}

/** Manages the second factors of the signed-in user. */
export class AuthMFAClient<SessionType extends SessionShape> {
  readonly #transport: Transport;
  readonly #session: SessionAccess<SessionType>;

  constructor(transport: Transport, session: SessionAccess<SessionType>) {
    this.#transport = transport;
    this.#session = session;
  }

  /**
   * Creates an unverified TOTP factor and returns its secret, URI and QR code, shown only now.
   * `issuer` names the application in the authenticator app. Once the user has a verified
   * factor, this needs an `aal2` session.
   */
  async enroll(
    options: { friendlyName?: string; issuer?: string } = {},
  ): Promise<Result<Enrolment>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'POST',
      path: '/auth/v1/factors',
      accessToken: token.data,
      body: { factor_type: 'totp', friendly_name: options.friendlyName, issuer: options.issuer },
    });
    return response.error === null
      ? parseWith(enrolmentSchema, response.data)
      : failure(response.error);
  }

  /** Opens a challenge for a factor, to verify within five minutes in this session. */
  async challenge(options: { factorId: string }): Promise<Result<Challenge>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'POST',
      path: `${factorPath(options.factorId)}/challenge`,
      accessToken: token.data,
    });
    return response.error === null
      ? parseWith(challengeSchema, response.data)
      : failure(response.error);
  }

  /**
   * Checks the code of the authenticator app. A right code verifies the factor, raises the
   * session to `aal2` and replaces the kept session.
   */
  async verify(options: {
    factorId: string;
    challengeId: string;
    code: string;
  }): Promise<Result<SessionType>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'POST',
      path: `${factorPath(options.factorId)}/verify`,
      accessToken: token.data,
      body: { challenge_id: options.challengeId, code: options.code },
    });
    return response.error === null
      ? this.#session.adoptVerifiedSession(response.data)
      : failure(response.error);
  }

  /** Opens a challenge and verifies the code in one call. */
  async challengeAndVerify(options: {
    factorId: string;
    code: string;
  }): Promise<Result<SessionType>> {
    const challenge = await this.challenge({ factorId: options.factorId });
    if (challenge.error !== null) {
      return failure(challenge.error);
    }
    return this.verify({ ...options, challengeId: challenge.data.id });
  }

  /** Removes a factor. Once the user has a verified factor, this needs an `aal2` session. */
  async unenroll(options: { factorId: string }): Promise<Result<null>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'DELETE',
      path: factorPath(options.factorId),
      accessToken: token.data,
    });
    if (response.error !== null) {
      return failure(response.error);
    }
    await this.#session.forgetFactor(options.factorId);
    return success(null);
  }

  /**
   * Generates ten new recovery codes, shown only now, which replace the previous ones. Needs a
   * verified factor (`no_verified_factor` otherwise) and an `aal2` session.
   */
  async generateRecoveryCodes(): Promise<Result<RecoveryCodes>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'POST',
      path: recoveryCodesPath,
      accessToken: token.data,
    });
    return response.error === null
      ? parseWith(recoveryCodesSchema, response.data)
      : failure(response.error);
  }

  /** Tells how many recovery codes remain unused, to suggest new ones when few are left. */
  async getRecoveryCodesStatus(): Promise<Result<RecoveryCodesStatus>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'GET',
      path: recoveryCodesPath,
      accessToken: token.data,
    });
    return response.error === null
      ? parseWith(recoveryCodesStatusSchema, response.data)
      : failure(response.error);
  }

  /**
   * Uses up a recovery code in place of a code of the authenticator app, for a user who lost
   * their device. A right code raises the session to `aal2` and replaces the kept session: the
   * user can then remove the lost factor and enroll a new one.
   */
  async verifyRecoveryCode(options: { code: string }): Promise<Result<SessionType>> {
    const token = await this.#accessToken();
    if (token.error !== null) {
      return failure(token.error);
    }
    const response = await this.#transport.send({
      method: 'POST',
      path: `${recoveryCodesPath}/verify`,
      accessToken: token.data,
      body: { code: options.code },
    });
    return response.error === null
      ? this.#session.adoptVerifiedSession(response.data)
      : failure(response.error);
  }

  /** Lists the user's factors as the kept session knows them, without a network call. */
  async listFactors(): Promise<Result<FactorList>> {
    const session = await this.#session.getSession();
    if (session.error !== null) {
      return failure(session.error);
    }
    const all = session.data?.user.factors ?? [];
    return success({
      all,
      // Every factor is TOTP for now: verified ones are those that can raise a session.
      totp: all.filter((factor) => factor.status === 'verified'),
    });
  }

  /**
   * Reads the level of the session and the level a code would give, from the access token and
   * the user's factors, without a network call.
   */
  async getAuthenticatorAssuranceLevel(): Promise<Result<AssuranceLevels>> {
    const session = await this.#session.getSession();
    if (session.error !== null) {
      return failure(session.error);
    }
    if (session.data === null) {
      return success({ currentLevel: null, nextLevel: null, currentAuthenticationMethods: [] });
    }
    const claims = readClaims(session.data.access_token);
    if (claims === undefined) {
      return failure(
        new BaseveoError(401, 'invalid_token', 'the access token of the session cannot be read'),
      );
    }
    // Tokens issued before decision 0023 carry no aal: they count as aal1.
    const currentLevel = claims.aal ?? 'aal1';
    const hasVerifiedFactor = session.data.user.factors.some(
      (factor) => factor.status === 'verified',
    );
    return success({
      currentLevel,
      nextLevel: hasVerifiedFactor ? 'aal2' : currentLevel,
      currentAuthenticationMethods: claims.amr ?? [],
    });
  }

  async #accessToken(): Promise<Result<string>> {
    const session = await this.#session.getSession();
    if (session.error !== null) {
      return failure(session.error);
    }
    if (session.data === null) {
      return failure(new BaseveoError(401, 'not_signed_in', 'nobody is signed in'));
    }
    return success(session.data.access_token);
  }
}

const recoveryCodesPath = '/auth/v1/recovery-codes';

function factorPath(factorId: string): string {
  return `/auth/v1/factors/${encodeURIComponent(factorId)}`;
}

/** Reads the claims of a JWT without checking its signature: the server checks it on every call. */
function readClaims(token: string): z.output<typeof tokenClaimsSchema> | undefined {
  const payload = token.split('.')[1];
  if (payload === undefined) {
    return undefined;
  }
  try {
    const base64 = payload.replaceAll('-', '+').replaceAll('_', '/');
    const json = new TextDecoder().decode(
      Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
    );
    const parsed = tokenClaimsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // Not base64 or not JSON: not a token this SDK can read.
    return undefined;
  }
}
