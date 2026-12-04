/**
 * Query builder for `baseveo-rest`, reached through the gateway under `/rest/v1`. It only writes
 * the query string the service understands: which rows a caller may touch is decided by
 * Postgres (grants and row level security), not here.
 * @module
 */
import { z } from 'zod';

import { BaseveoError, failure, parseWith, type Request, type Result } from './http.js';

/** A value a filter compares a column with. Use `is` to compare with `null`. */
export type FilterValue = string | number | boolean;

/** Comparison operators that take a single value. */
export type ComparisonOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike';

/** Values accepted by `is`. */
export type IsValue = null | boolean | 'unknown';

/** A row as the client writes it. */
export type RowInput = Readonly<Record<string, unknown>>;

/** Sends a request on behalf of the signed-in user, or with the API key's role. */
export type Send = (request: Request) => Promise<Result<unknown>>;

/** Rows of a table when no schema describes them. */
export const anyRowSchema = z.record(z.string(), z.unknown());

/**
 * One request on one table, built step by step and sent when awaited:
 * `await baseveo.from('todos').select('id,title').eq('done', false).limit(20)`.
 * Every method answers with the affected rows, as an array.
 */
export class QueryBuilder<Row> implements PromiseLike<Result<Row[]>> {
  readonly #table: string;
  readonly #send: Send;
  readonly #rows: z.ZodType<Row[]>;
  #method: Request['method'] = 'GET';
  #body: unknown;
  readonly #query = new URLSearchParams();
  readonly #order: string[] = [];
  // A filter that cannot be written is reported when the request runs, so the chain stays fluent.
  #invalid: BaseveoError | undefined;

  constructor(table: string, send: Send, rowSchema: z.ZodType<Row>) {
    this.#table = table;
    this.#send = send;
    this.#rows = z.array(rowSchema);
  }

  /**
   * Columns to return, comma separated (all by default). Reads rows on its own; after
   * `insert`, `update` or `delete` it picks the columns of the rows they return.
   */
  select(columns = '*'): this {
    this.#query.set('select', columns);
    return this;
  }

  /**
   * Inserts one row or several. In a batch, a column missing from a row gets its default value,
   * even when other rows set it.
   */
  insert(rows: RowInput | readonly RowInput[]): this {
    this.#method = 'POST';
    this.#body = rows;
    return this;
  }

  /** Updates the filtered rows with `values`. The service refuses an update without a filter. */
  update(values: RowInput): this {
    this.#method = 'PATCH';
    this.#body = values;
    return this;
  }

  /** Deletes the filtered rows. The service refuses a delete without a filter. */
  delete(): this {
    this.#method = 'DELETE';
    this.#body = undefined;
    return this;
  }

  /** Keeps rows where `column` equals `value`. */
  eq(column: string, value: FilterValue): this {
    return this.#filter(column, 'eq', value);
  }

  /** Keeps rows where `column` differs from `value`. */
  neq(column: string, value: FilterValue): this {
    return this.#filter(column, 'neq', value);
  }

  /** Keeps rows where `column` is greater than `value`. */
  gt(column: string, value: FilterValue): this {
    return this.#filter(column, 'gt', value);
  }

  /** Keeps rows where `column` is greater than or equal to `value`. */
  gte(column: string, value: FilterValue): this {
    return this.#filter(column, 'gte', value);
  }

  /** Keeps rows where `column` is less than `value`. */
  lt(column: string, value: FilterValue): this {
    return this.#filter(column, 'lt', value);
  }

  /** Keeps rows where `column` is less than or equal to `value`. */
  lte(column: string, value: FilterValue): this {
    return this.#filter(column, 'lte', value);
  }

  /** Case-sensitive pattern match; `%` or `*` stand for any characters. */
  like(column: string, pattern: string): this {
    return this.#filter(column, 'like', pattern);
  }

  /** Case-insensitive pattern match; `%` or `*` stand for any characters. */
  ilike(column: string, pattern: string): this {
    return this.#filter(column, 'ilike', pattern);
  }

  /** Keeps rows where `column` is `null`, `true`, `false` or `unknown`. */
  is(column: string, value: IsValue): this {
    return this.#add(column, `is.${String(value)}`);
  }

  /** Keeps rows where `column` is one of `values`. */
  in(column: string, values: readonly FilterValue[]): this {
    const list = this.#list(values);
    return list === undefined ? this : this.#add(column, `in.${list}`);
  }

  /** Keeps rows that do not match the filter, for example `.not('done', 'is', true)`. */
  not(column: string, operator: ComparisonOperator, value: FilterValue): this;
  not(column: string, operator: 'is', value: IsValue): this;
  not(column: string, operator: 'in', value: readonly FilterValue[]): this;
  not(
    column: string,
    operator: ComparisonOperator | 'is' | 'in',
    value: FilterValue | null | readonly FilterValue[],
  ): this {
    if (Array.isArray(value)) {
      const list = this.#list(value);
      return list === undefined ? this : this.#add(column, `not.in.${list}`);
    }
    return this.#add(column, `not.${operator}.${String(value)}`);
  }

  /** Sorts the rows; call it again to add a tie-breaker. */
  order(column: string, options: { ascending?: boolean; nullsFirst?: boolean } = {}): this {
    let item = `${column}.${options.ascending === false ? 'desc' : 'asc'}`;
    if (options.nullsFirst !== undefined) {
      item += options.nullsFirst ? '.nullsfirst' : '.nullslast';
    }
    this.#order.push(item);
    this.#query.set('order', this.#order.join(','));
    return this;
  }

  /** Returns at most `count` rows; the service also caps reads at its `MAX_ROWS`. */
  limit(count: number): this {
    this.#query.set('limit', String(count));
    return this;
  }

  /** Skips the first `count` rows. */
  offset(count: number): this {
    this.#query.set('offset', String(count));
    return this;
  }

  /** Sends the request. Awaiting the builder calls this. */
  async execute(): Promise<Result<Row[]>> {
    if (this.#invalid !== undefined) {
      return failure(this.#invalid);
    }
    const response = await this.#send({
      method: this.#method,
      path: `/rest/v1/${encodeURIComponent(this.#table)}`,
      query: this.#query,
      ...(this.#body === undefined ? {} : { body: this.#body }),
    });
    return response.error === null ? parseWith(this.#rows, response.data) : failure(response.error);
  }

  then<Fulfilled = Result<Row[]>, Rejected = never>(
    onFulfilled?: ((value: Result<Row[]>) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onRejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): PromiseLike<Fulfilled | Rejected> {
    return this.execute().then(onFulfilled, onRejected);
  }

  #filter(column: string, operator: ComparisonOperator, value: FilterValue): this {
    return this.#add(column, `${operator}.${String(value)}`);
  }

  #add(column: string, expression: string): this {
    // Appended, not set: two filters on one column (a range) both apply.
    this.#query.append(column, expression);
    return this;
  }

  /** Writes `(a,b,"c,d")`, quoting values that hold a comma. */
  #list(values: readonly FilterValue[]): string | undefined {
    const items: string[] = [];
    for (const value of values) {
      const text = String(value);
      if (text.includes('"')) {
        // The service's list syntax has no escape for a double quote.
        this.#invalid = new BaseveoError(
          0,
          'invalid_query',
          `in: values cannot contain a double quote: ${text}`,
        );
        return undefined;
      }
      items.push(text.includes(',') ? `"${text}"` : text);
    }
    return `(${items.join(',')})`;
  }
}
