/**
 * Second factors of the signed-in user, for the server of an application. A right code replaces
 * the session cookie by one at `aal2`.
 * @module
 */
import type {
  AssuranceLevels,
  BaseveoError,
  Challenge,
  Enrolment,
  FactorList,
  RecoveryCodes,
  RecoveryCodesStatus,
  RequestOptions,
  Result,
  User,
} from '@baseveo/baseveo-js';
import { AuthMFAClient, failure, success, type Transport } from '@baseveo/baseveo-js/internal';

import type { CurrentSession } from './auth.js';

/** What the MFA client needs from the auth client of the same request. */
export interface MFADependencies {
  credential(): Promise<Result<string>>;
  session(options: RequestOptions): Promise<Result<CurrentSession | null>>;
  refuseAction(): BaseveoError | undefined;
  refuseSessionChange(): BaseveoError | undefined;
  adopt(response: unknown): Promise<Result<User>>;
}

/** The part of a session that the SDK's client uses for these calls: only what it sends. */
interface CredentialSession {
  access_token: string;
  user: User | { factors: [] };
}

/** Manages the second factors of the signed-in user. */
export class ServerMFAClient {
  readonly #client: AuthMFAClient<CredentialSession>;
  readonly #dependencies: MFADependencies;

  constructor(transport: Transport, dependencies: MFADependencies) {
    this.#dependencies = dependencies;
    this.#client = new AuthMFAClient<CredentialSession>(transport, {
      getSession: async () => {
        const credential = await dependencies.credential();
        return credential.error === null
          ? success({ access_token: credential.data, user: { factors: [] } })
          : failure(credential.error);
      },
      adoptVerifiedSession: async (response) => {
        const user = await dependencies.adopt(response);
        return user.error === null
          ? success({ access_token: '', user: user.data })
          : failure(user.error);
      },
      forgetFactor: () => Promise.resolve(),
    });
  }

  /**
   * Creates an unverified TOTP factor and returns its secret, URI and QR code, shown only now.
   * `issuer` names the application in the authenticator app.
   */
  enroll(
    options: { friendlyName?: string; issuer?: string } & RequestOptions = {},
  ): Promise<Result<Enrolment>> {
    return this.#act(() => this.#client.enroll(options));
  }

  /** Opens a challenge for a factor, to verify within five minutes in this session. */
  challenge(
    options: { factorId: string },
    limits: RequestOptions = {},
  ): Promise<Result<Challenge>> {
    return this.#act(() => this.#client.challenge(options, limits));
  }

  /** Checks the code of the authenticator app; a right one raises the session to `aal2`. */
  verify(
    options: { factorId: string; challengeId: string; code: string },
    limits: RequestOptions = {},
  ): Promise<Result<User>> {
    return this.#raise(() => this.#client.verify(options, limits));
  }

  /** Opens a challenge and verifies the code in one call. */
  challengeAndVerify(
    options: { factorId: string; code: string },
    limits: RequestOptions = {},
  ): Promise<Result<User>> {
    return this.#raise(() => this.#client.challengeAndVerify(options, limits));
  }

  /** Uses up a recovery code in place of a code of the authenticator app. */
  verifyRecoveryCode(
    options: { code: string },
    limits: RequestOptions = {},
  ): Promise<Result<User>> {
    return this.#raise(() => this.#client.verifyRecoveryCode(options, limits));
  }

  /** Removes a factor. Once the user has a verified factor, this needs an `aal2` session. */
  unenroll(options: { factorId: string }, limits: RequestOptions = {}): Promise<Result<null>> {
    return this.#act(() => this.#client.unenroll(options, limits));
  }

  /** Generates ten recovery codes, shown only now, which replace the previous ones. */
  generateRecoveryCodes(options: RequestOptions = {}): Promise<Result<RecoveryCodes>> {
    return this.#act(() => this.#client.generateRecoveryCodes(options));
  }

  /** Tells how many recovery codes remain unused. */
  getRecoveryCodesStatus(options: RequestOptions = {}): Promise<Result<RecoveryCodesStatus>> {
    return this.#client.getRecoveryCodesStatus(options);
  }

  /** Lists the user's factors, as auth knows them now. */
  async listFactors(options: RequestOptions = {}): Promise<Result<FactorList>> {
    const session = await this.#dependencies.session(options);
    if (session.error !== null) {
      return failure(session.error);
    }
    const all = session.data?.user.factors ?? [];
    return success({ all, totp: all.filter((factor) => factor.status === 'verified') });
  }

  /**
   * The level of the session, and the one that a code would give. Ask for a code when they
   * differ; row-level security can require `aal2` too, and is what protects the rows.
   */
  async getAuthenticatorAssuranceLevel(
    options: RequestOptions = {},
  ): Promise<Result<AssuranceLevels>> {
    const current = await this.#dependencies.session(options);
    if (current.error !== null) {
      return failure(current.error);
    }
    if (current.data === null) {
      return success({ currentLevel: null, nextLevel: null, currentAuthenticationMethods: [] });
    }
    const { user, session } = current.data;
    return success({
      currentLevel: session.aal,
      nextLevel: user.factors.some((factor) => factor.status === 'verified') ? 'aal2' : session.aal,
      currentAuthenticationMethods: session.amr,
    });
  }

  async #act<T>(action: () => Promise<Result<T>>): Promise<Result<T>> {
    const refused = this.#dependencies.refuseAction();
    return refused === undefined ? action() : failure(refused);
  }

  /** The new cookie must be writable before the code is used up. */
  async #raise(action: () => Promise<Result<CredentialSession>>): Promise<Result<User>> {
    const refused = this.#dependencies.refuseSessionChange();
    if (refused !== undefined) {
      return failure(refused);
    }
    const raised = await action();
    // adoptVerifiedSession gives the whole user.
    return raised.error === null ? success(raised.data.user as User) : failure(raised.error);
  }
}
