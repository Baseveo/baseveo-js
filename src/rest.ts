/**
 * Query builder for `baseveo-rest`, reached through the gateway under `/rest/v1`. It only writes
 * the query string the service understands: which rows a caller may touch is decided by
 * Postgres (grants and row level security), not here.
 * @module
 */
import { z } from 'zod';

import {
  BaseveoError,
  failure,
  parseWith,
  success,
  type Request,
  type Result,
  type RowsReply,
} from './http.js';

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

/** Sends a request like `Send`, and returns the rows range the service reports too. */
export type SendRows = (request: Request) => Promise<Result<RowsReply>>;

/** Rows of a table when no schema describes them. */
export const anyRowSchema = z.record(z.string(), z.unknown());

/**
 * How a read counts the rows that pass its filters: `exact` counts the rows the caller can
 * see, `planned` takes the planner's estimate, `estimated` counts exactly up to the service's
 * `MAX_ROWS` and estimates beyond.
 */
export type CountMode = 'exact' | 'planned' | 'estimated';

/** The result of a query, with the count asked for by `select(…, { count })`, or null. */
export type QueryResult<T> = Result<T> & { count: number | null };

/** Options of a write. */
export interface WriteOptions {
  /** `minimal` sends no rows back, so the role needs no read access; the data is then `[]`. */
  returning?: 'representation' | 'minimal';
}

/** Options of an upsert. */
export interface UpsertOptions extends WriteOptions {
  /** Comma-separated columns of the unique constraint to match on; the primary key by default. */
  onConflict?: string;
  /** Leaves existing rows as they are, instead of updating them; they are not returned. */
  ignoreDuplicates?: boolean;
}

/** Applies an order, limit, offset or `or` to an embedded relation instead of the table read. */
export interface ReferencedTableOption {
  /** Output name of the relation, such as `comments` in `select('*,comments(*)')`. */
  referencedTable?: string;
}

/** Media type that asks the service for a single row, as an object. */
const objectMediaType = 'application/vnd.baseveo.object+json';

/**
 * One request on one table, built step by step and sent when awaited:
 * `await baseveo.from('todos').select('id,title').eq('done', false).limit(20)`.
 * Every method answers with the affected rows, as an array; `single()` and `maybeSingle()`
 * answer with one row.
 */
export class QueryBuilder<Row> implements PromiseLike<QueryResult<Row[]>> {
  readonly #table: string;
  readonly #send: SendRows;
  readonly #row: z.ZodType<Row>;
  #method: Request['method'] = 'GET';
  #body: unknown;
  readonly #query = new URLSearchParams();
  readonly #orders = new Map<string, string[]>();
  readonly #preferences = new Map<string, string>();
  // A filter that cannot be written is reported when the request runs, so the chain stays fluent.
  #invalid: BaseveoError | undefined;

  constructor(table: string, send: SendRows, rowSchema: z.ZodType<Row>) {
    this.#table = table;
    this.#send = send;
    this.#row = rowSchema;
  }

  /**
   * Columns to return, comma separated (all by default), with embedded relations such as
   * `title,author:users(email),comments(body)`. Reads rows on its own; after a write it picks
   * the columns of the rows it returns. `count` asks a read for the number of matching rows.
   */
  select(columns = '*', options: { count?: CountMode } = {}): this {
    this.#query.set('select', columns);
    if (options.count !== undefined) {
      this.#preferences.set('count', options.count);
    }
    return this;
  }

  /**
   * Inserts one row or several. In a batch, a column missing from a row gets its default value,
   * even when other rows set it.
   */
  insert(rows: RowInput | readonly RowInput[], options: WriteOptions = {}): this {
    return this.#write('POST', rows, options);
  }

  /**
   * Inserts rows, or updates those whose key already exists with the columns sent (or leaves
   * them as they are with `ignoreDuplicates`).
   */
  upsert(rows: RowInput | readonly RowInput[], options: UpsertOptions = {}): this {
    this.#preferences.set(
      'resolution',
      options.ignoreDuplicates === true ? 'ignore-duplicates' : 'merge-duplicates',
    );
    if (options.onConflict !== undefined) {
      this.#query.set('on_conflict', options.onConflict);
    }
    return this.#write('POST', rows, options);
  }

  /** Updates the filtered rows with `values`. The service refuses an update without a filter. */
  update(values: RowInput, options: WriteOptions = {}): this {
    return this.#write('PATCH', values, options);
  }

  /**
   * Replaces a whole row, or creates it: name it with `eq` on every primary key column, and give
   * every column in `row`, with the same key values.
   */
  replace(row: RowInput, options: WriteOptions = {}): this {
    return this.#write('PUT', row, options);
  }

  /** Deletes the filtered rows. The service refuses a delete without a filter. */
  delete(options: WriteOptions = {}): this {
    return this.#write('DELETE', undefined, options);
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

  /**
   * Keeps rows matching at least one of `filters`, written the way the service reads them:
   * `.or('age.lt.18,age.gt.65')`, with nested groups such as `and(done.is.false,id.gt.3)`.
   * Double quotes protect commas and parentheses in a value.
   */
  or(filters: string, options: ReferencedTableOption = {}): this {
    return this.#add(this.#name('or', options), `(${filters})`);
  }

  /** Sorts the rows; call it again to add a tie-breaker. */
  order(
    column: string,
    options: { ascending?: boolean; nullsFirst?: boolean } & ReferencedTableOption = {},
  ): this {
    let item = `${column}.${options.ascending === false ? 'desc' : 'asc'}`;
    if (options.nullsFirst !== undefined) {
      item += options.nullsFirst ? '.nullsfirst' : '.nullslast';
    }
    const name = this.#name('order', options);
    const items = [...(this.#orders.get(name) ?? []), item];
    this.#orders.set(name, items);
    this.#query.set(name, items.join(','));
    return this;
  }

  /** Returns at most `count` rows; the service also caps reads at its `MAX_ROWS`. */
  limit(count: number, options: ReferencedTableOption = {}): this {
    this.#query.set(this.#name('limit', options), String(count));
    return this;
  }

  /** Skips the first `count` rows. */
  offset(count: number, options: ReferencedTableOption = {}): this {
    this.#query.set(this.#name('offset', options), String(count));
    return this;
  }

  /** Returns rows `from` to `to`, both included and counted from 0. */
  range(from: number, to: number, options: ReferencedTableOption = {}): this {
    return this.offset(from, options).limit(Math.max(to - from + 1, 0), options);
  }

  /** Expects exactly one row and returns it as an object: no row or several are an error. */
  single(): PromiseLike<QueryResult<Row>> {
    return {
      then: (onFulfilled, onRejected) =>
        this.#sendSingle()
          .then((reply): QueryResult<Row> => {
            if (reply.error !== null) {
              return { ...failure(reply.error), count: null };
            }
            return {
              ...parseWith(this.#row, reply.data.body),
              count: countOf(reply.data.contentRange),
            };
          })
          .then(onFulfilled, onRejected),
    };
  }

  /** Returns the only row, or null when none matches; several rows are an error. */
  maybeSingle(): PromiseLike<QueryResult<Row | null>> {
    return {
      then: (onFulfilled, onRejected) =>
        this.#sendSingle()
          .then((reply): QueryResult<Row | null> => {
            if (reply.error?.details.reason === 'no_rows') {
              return { ...success(null), count: null };
            }
            if (reply.error !== null) {
              return { ...failure(reply.error), count: null };
            }
            return {
              ...parseWith(this.#row, reply.data.body),
              count: countOf(reply.data.contentRange),
            };
          })
          .then(onFulfilled, onRejected),
    };
  }

  /** Sends the request. Awaiting the builder calls this. */
  async execute(): Promise<QueryResult<Row[]>> {
    if (this.#invalid !== undefined) {
      return { ...failure(this.#invalid), count: null };
    }
    const reply = await this.#send(this.#request(false));
    if (reply.error !== null) {
      return { ...failure(reply.error), count: null };
    }
    const count = countOf(reply.data.contentRange);
    // A write with returning: 'minimal' answers without a body.
    const rows = reply.data.body ?? [];
    return { ...parseWith(z.array(this.#row), rows), count };
  }

  then<Fulfilled = QueryResult<Row[]>, Rejected = never>(
    onFulfilled?: ((value: QueryResult<Row[]>) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onRejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): PromiseLike<Fulfilled | Rejected> {
    return this.execute().then(onFulfilled, onRejected);
  }

  /** Sends the request for a single row, as an object. */
  async #sendSingle(): Promise<Result<RowsReply>> {
    return this.#invalid === undefined ? this.#send(this.#request(true)) : failure(this.#invalid);
  }

  #request(single: boolean): Request {
    const headers: Record<string, string> = {};
    if (this.#preferences.size > 0) {
      headers.Prefer = [...this.#preferences].map(([name, value]) => `${name}=${value}`).join(', ');
    }
    if (single) {
      headers.Accept = objectMediaType;
    }
    return {
      method: this.#method,
      path: `/rest/v1/${encodeURIComponent(this.#table)}`,
      query: this.#query,
      headers,
      ...(this.#body === undefined ? {} : { body: this.#body }),
    };
  }

  #write(method: Request['method'], body: unknown, options: WriteOptions): this {
    this.#method = method;
    this.#body = body;
    if (options.returning !== undefined) {
      this.#preferences.set('return', options.returning);
    }
    return this;
  }

  /** Names a parameter of the table read, or of the relation `referencedTable`. */
  #name(parameter: string, options: ReferencedTableOption): string {
    return options.referencedTable === undefined
      ? parameter
      : `${options.referencedTable}.${parameter}`;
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

/** Reads the total of a `Content-Range` such as `0-19/134`; null when it was not counted. */
function countOf(contentRange: string | null): number | null {
  const total = contentRange?.split('/')[1];
  return total === undefined || total === '*' ? null : Number(total);
}
