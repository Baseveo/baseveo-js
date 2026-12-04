/**
 * Entry point of the Baseforge client: validates the project settings once so that
 * every later call can rely on a well-formed URL and key.
 * @module
 */
import { z } from 'zod';

const clientOptionsSchema = z.object({
  url: z.url(),
  apiKey: z.string().min(1, 'apiKey must not be empty'),
});

/** Settings needed to reach a Baseforge project. */
export type ClientOptions = z.input<typeof clientOptionsSchema>;

/** A configured client for one Baseforge project. */
export interface BaseforgeClient {
  /** Project URL without a trailing slash, so paths can be appended directly. */
  readonly url: string;
  /** Headers every request to the gateway must carry. */
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Creates a client for a Baseforge project.
 * @throws {z.ZodError} when the URL is invalid or the API key is empty.
 */
export function createClient(options: ClientOptions): BaseforgeClient {
  const { url, apiKey } = clientOptionsSchema.parse(options);
  return {
    url: url.replace(/\/+$/, ''),
    headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` },
  };
}
