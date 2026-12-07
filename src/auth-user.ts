/**
 * The account as `baseveo-auth` describes it, shared by the user's own calls and the
 * administration ones.
 * @module
 */
import { z } from 'zod';

const metadataSchema = z.record(z.string(), z.unknown());

/**
 * Free-form JSON object kept on an account, at most 4 KiB in compact JSON. In an update, a key
 * set to `null` is removed and the keys left out stay as they are.
 */
export type Metadata = z.output<typeof metadataSchema>;

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  /** The address waiting for confirmation of a change, else `null`. */
  new_email: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  email_confirmed_at: z.string().nullable(),
  /** Last time a new session opened; renewing a session does not count. */
  last_sign_in_at: z.string().nullable(),
  banned_until: z.string().nullable(),
  /** Set only by a soft deletion, which only the administration routes still show. */
  deleted_at: z.string().nullable(),
  /** Written by the user, so never to be trusted for access decisions. */
  user_metadata: metadataSchema,
  /** Written only with the service role; `provider` and `providers` are kept by the service. */
  app_metadata: metadataSchema,
});

/** An account of the project. */
export type User = z.output<typeof userSchema>;
