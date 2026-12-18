/**
 * Calls of Postgres functions through `baseveo-rest`, at `/rest/v1/rpc/{name}`. Arguments are
 * passed by name; Postgres checks that the caller may execute the function. A function that
 * returns rows can be filtered, ordered and paginated like a table.
 * @module
 */
import { z } from 'zod';

import { FilterBuilder, type CountMode, type SendRows } from './rest.js';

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

/** Options of a function call. */
export interface CallOptions {
  /**
   * Calls with GET, arguments in the query string, in a read-only transaction: a function that
   * writes then fails with `method_not_allowed`.
   */
  get?: boolean;
  /** Counts the rows a function returns, as `select(…, { count })` does. */
  count?: CountMode;
}

/** A row of the result: the element of an array result, or the result itself. */
export type ResultRow<Output> = Output extends readonly (infer Element)[] ? Element : Output;

/**
 * Starts the call of the function `name`. Awaiting it sends the call; before that, `select`,
 * filters, `order`, `limit`, `single()` and the like apply to the rows it returns.
 */
export function callFunction<Output>(
  send: SendRows,
  name: string,
  functionArguments: FunctionArguments,
  resultSchema: z.ZodType<Output>,
  options: CallOptions & { schema?: string; argumentsSchema?: z.ZodType },
): FilterBuilder<ResultRow<Output>, Output> {
  const rowSchema = (
    resultSchema instanceof z.ZodArray ? resultSchema.element : resultSchema
  ) as z.ZodType<ResultRow<Output>>;
  const builder = new FunctionCall(
    { path: `/rest/v1/rpc/${encodeURIComponent(name)}`, ...pick(options.schema) },
    send,
    rowSchema,
    resultSchema,
  );
  return builder.withArguments(functionArguments, options, options.argumentsSchema);
}

function pick(schema: string | undefined): { schema?: string } {
  return schema === undefined ? {} : { schema };
}

/** The builder of a call: a FilterBuilder that sends the arguments. */
class FunctionCall<Row, Output> extends FilterBuilder<Row, Output> {
  constructor(
    target: { path: string; schema?: string },
    send: SendRows,
    rowSchema: z.ZodType<Row>,
    resultSchema: z.ZodType<Output>,
  ) {
    super(target, send, rowSchema, resultSchema, null);
  }

  /**
   * Sends functionArguments. With argumentsSchema, from a FunctionDefinition, an integer a
   * JavaScript number may have rounded is refused where the function takes a string.
   */
  withArguments(
    functionArguments: FunctionArguments,
    options: CallOptions,
    argumentsSchema: z.ZodType | undefined,
  ): this {
    if (argumentsSchema !== undefined) {
      this.checkFields(functionArguments, argumentsSchema);
    }
    if (options.count !== undefined) {
      this.preferences.set('count', options.count);
    }
    if (options.get !== true) {
      this.method = 'POST';
      this.body = functionArguments;
      return this;
    }
    this.method = 'GET';
    for (const [name, value] of Object.entries(functionArguments)) {
      // An array is the parameter repeated, which the service reads as an array or VARIADIC.
      for (const item of Array.isArray(value) ? (value as unknown[]) : [value]) {
        this.query.append(name, typeof item === 'string' ? item : JSON.stringify(item));
      }
    }
    return this;
  }
}
