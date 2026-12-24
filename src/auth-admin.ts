/**
 * Account administration for servers holding the service role key: the `/admin` and `/invite`
 * routes of `baseveo-auth`, which refuse any other role.
 * @module
 */
import { z } from 'zod';

import type { EmailRedirectOptions } from './auth.js';
import { userSchema, type Metadata, type User } from './auth-user.js';
import {
  failure,
  parseWith,
  success,
  type Request,
  type RequestOptions,
  type Result,
  type Transport,
} from './http.js';

const userPageSchema = z.object({ users: z.array(userSchema), total: z.number() });

const generatedLinkSchema = z.object({
  /** The link to send, opening the application's callback with the token. */
  action_link: z.string(),
  /** The six-digit code that works in place of the link, with the user's address. */
  email_otp: z.string(),
  verification_type: z.string(),
  user: userSchema,
});

/** One page of accounts, newest first, and how many accounts match in all. */
export type UserPage = z.output<typeof userPageSchema>;

/** A link created without sending any email, for the server to send by its own means. */
export type GeneratedLink = z.output<typeof generatedLinkSchema>;

/** Which accounts to list. */
export interface ListUsersOptions extends RequestOptions {
  /** 1-based, 1 by default. */
  page?: number;
  /** 50 by default, 1000 at most. */
  perPage?: number;
  /** Keep the accounts whose address contains it, ignoring case. */
  email?: string;
  /** `true` keeps only anonymous accounts, `false` only the others. */
  anonymous?: boolean;
}

/** The fields to change; the ones left out stay as they are. */
export interface AdminUserUpdate {
  /** Applied at once and counted as confirmed; converts an anonymous account. */
  email?: string;
  /** Ends every session of the account. */
  password?: string;
  /** `true` confirms the address. */
  emailConfirm?: boolean;
  /** Merged into the current metadata, as by `updateUser`. */
  userMetadata?: Metadata;
  /** Merged likewise; `provider` and `providers` are the service's own and refused. */
  appMetadata?: Metadata;
  /** A duration such as `24h` or `30m`, which also ends every session, or `none` to lift a ban. */
  banDuration?: string;
}

/** What `generateLink` creates; `redirectTo` is the page the link opens, as for the emails. */
export type GenerateLinkParameters = EmailRedirectOptions &
  (
    | { type: 'signup'; email: string; password: string; data?: Metadata }
    | { type: 'invite'; email: string; data?: Metadata }
    | { type: 'magiclink' | 'recovery'; email: string }
    | { type: 'email_change'; email: string; newEmail: string }
  );

/** Manages every account of the project. Needs a client created with the service role key. */
export class AuthAdminClient {
  readonly #transport: Transport;

  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /** Lists the accounts, newest first. Softly deleted accounts are left out. */
  async listUsers(options: ListUsersOptions = {}): Promise<Result<UserPage>> {
    const query = new URLSearchParams();
    if (options.page !== undefined) {
      query.set('page', String(options.page));
    }
    if (options.perPage !== undefined) {
      query.set('per_page', String(options.perPage));
    }
    if (options.email !== undefined) {
      query.set('email', options.email);
    }
    if (options.anonymous !== undefined) {
      query.set('anonymous', String(options.anonymous));
    }
    return this.#send(userPageSchema, {
      method: 'GET',
      path: '/auth/v1/admin/users',
      query,
      limits: options,
    });
  }

  /** Creates an account under the same rules as sign-up, without opening a session. */
  async createUser(
    credentials: { email: string; password: string },
    options: RequestOptions = {},
  ): Promise<Result<User>> {
    return this.#send(userSchema, {
      method: 'POST',
      path: '/auth/v1/admin/users',
      body: { email: credentials.email, password: credentials.password },
      limits: options,
    });
  }

  /** Reads an account, softly deleted ones included. */
  async getUserById(id: string, options: RequestOptions = {}): Promise<Result<User>> {
    return this.#send(userSchema, { method: 'GET', path: userPath(id), limits: options });
  }

  /** Changes the fields sent and leaves the others. */
  async updateUserById(
    id: string,
    update: AdminUserUpdate,
    options: RequestOptions = {},
  ): Promise<Result<User>> {
    return this.#send(userSchema, {
      method: 'PUT',
      path: userPath(id),
      body: {
        email: update.email,
        password: update.password,
        email_confirm: update.emailConfirm,
        user_metadata: update.userMetadata,
        app_metadata: update.appMetadata,
        ban_duration: update.banDuration,
      },
      limits: options,
    });
  }

  /**
   * Deletes an account and ends its sessions. With `soft`, the row stays for the tables that
   * reference it: its address is freed and its password, metadata and identities are erased.
   */
  async deleteUser(
    id: string,
    options: { soft?: boolean } & RequestOptions = {},
  ): Promise<Result<null>> {
    const response = await this.#transport.send({
      method: 'DELETE',
      path: userPath(id),
      ...(options.soft === true ? { query: new URLSearchParams({ soft: 'true' }) } : {}),
      limits: options,
    });
    return response.error === null ? success(null) : failure(response.error);
  }

  /** Removes a factor of a user who lost their device, once their identity is checked. */
  async deleteFactor(
    parameters: { userId: string; factorId: string },
    options: RequestOptions = {},
  ): Promise<Result<null>> {
    const response = await this.#transport.send({
      method: 'DELETE',
      path: `${userPath(parameters.userId)}/factors/${encodeURIComponent(parameters.factorId)}`,
      limits: options,
    });
    return response.error === null ? success(null) : failure(response.error);
  }

  /** Creates a link and its code without sending them; needs `SITE_URL` on the server. */
  async generateLink(
    parameters: GenerateLinkParameters,
    options: RequestOptions = {},
  ): Promise<Result<GeneratedLink>> {
    return this.#send(generatedLinkSchema, {
      method: 'POST',
      path: '/auth/v1/admin/generate_link',
      body: {
        type: parameters.type,
        email: parameters.email,
        password: 'password' in parameters ? parameters.password : undefined,
        new_email: 'newEmail' in parameters ? parameters.newEmail : undefined,
        data: 'data' in parameters ? parameters.data : undefined,
        redirect_to: parameters.redirectTo,
      },
      limits: options,
    });
  }

  /**
   * Creates an account without a password and emails it an invitation link, which confirms the
   * address and signs the user in; the user then picks a password with `updateUser`.
   * `redirectTo` is the page the link opens.
   */
  async inviteUserByEmail(
    email: string,
    options: { data?: Metadata } & EmailRedirectOptions & RequestOptions = {},
  ): Promise<Result<User>> {
    return this.#send(userSchema, {
      method: 'POST',
      path: '/auth/v1/invite',
      body: { email, data: options.data, redirect_to: options.redirectTo },
      limits: options,
    });
  }

  async #send<T>(schema: z.ZodType<T>, request: Request): Promise<Result<T>> {
    const response = await this.#transport.send(request);
    return response.error === null ? parseWith(schema, response.data) : failure(response.error);
  }
}

function userPath(id: string): string {
  return `/auth/v1/admin/users/${encodeURIComponent(id)}`;
}
