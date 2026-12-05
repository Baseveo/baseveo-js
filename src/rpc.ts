/**
 * Calls of Postgres functions through `baseveo-rest`, at `POST /rest/v1/rpc/{name}`. Arguments
 * are passed by name; Postgres checks that the caller may execute the function.
 * @module
 */
import type { z } from 'zod';

import { failure, parseWith, type Result } from './http.js';
import type { Send } from './rest.js';

/** Named arguments of a function call, as JSON values. */
export type FunctionArguments = Readonly<Record<string, unknown>>;

/**
 * A function as `baseveo gen types` describes it: its name, the shape of its arguments and
 * the shape of its result. Passing one to `rpc` types both.
 */
export interface FunctionDefinition<Arguments extends FunctionArguments, Output> {
  readonly name: string;
  readonly arguments: z.ZodType<Arguments>;
  readonly returns: z.ZodType<Output>;
}

/**
 * Calls the function `name` with `functionArguments` and checks the result against
 * `resultSchema`. A function that returns a set answers with an array; a `void` one with `null`.
 */
export async function callFunction<Output>(
  send: Send,
  name: string,
  functionArguments: FunctionArguments,
  resultSchema: z.ZodType<Output>,
): Promise<Result<Output>> {
  const response = await send({
    method: 'POST',
    path: `/rest/v1/rpc/${encodeURIComponent(name)}`,
    body: functionArguments,
  });
  return response.error === null ? parseWith(resultSchema, response.data) : failure(response.error);
}
