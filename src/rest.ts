/**
 * Query builder for `baseveo-rest`, reached through the gateway under `/rest/v1`. It only writes
 * the query string the service understands: which rows a caller may touch is decided by
 * Postgres (grants and row level security), not here.
 * @module
 */
import { z } from 'zod';

import { fieldSchema, unsafeIntegerError, unsafeIntegerInFields } from './exact-numbers.js';
import {
  BaseveoError,
  failure,
  parseWith,
  success,
  type Request,
  type RequestOptions,
  type Result,
  type RowsReply,
} from './http.js';

/** A value a filter compares a column with. Use `is` to compare with `null`. */
export type FilterValue = string | number | boolean;

/** Comparison operators that take a single value. */
export type ComparisonOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike';

/**
 * A value compared with an array, a range or a `jsonb` column: an array becomes a Postgres
 * array literal, an object a JSON document, and a string, such as a range `[1,5)`, is sent as
 * it is.
 */
export type ContainerValue =
  string | readonly (FilterValue | null)[] | Readonly<Record<string, unknown>>;

/** How `textSearch` reads its query: `to_tsquery` syntax by default. */
export type TextSearchType = 'plain' | 'phrase' | 'websearch';

/** Options of `textSearch`. */
export interface TextSearchOptions {
  /** Text search configuration, such as `english`; the database default otherwise. */
  config?: string;
  type?: TextSearchType;
}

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

/** Where a builder sends its request: a table or a function, in a schema or the default one. */
export interface Target {
  /** Path under the project URL, such as `/rest/v1/todos`. */
  path: string;
  /** Exposed schema to use; the service's first one when absent. */
  schema?: string;
}

/**
 * A read built step by step and sent when awaited: filters, order, pagination, counting and a
 * single object. `from()` starts one on a table, `rpc()` on the rows a function returns.
 */
export class FilterBuilder<Row, Data> implements PromiseLike<QueryResult<Data>> {
  readonly #target: Target;
  readonly #send: SendRows;
  readonly #row: z.ZodType<Row>;
  readonly #result: z.ZodType<Data>;
  /** What the result is when the service sends no body, such as a write with `minimal`. */
  readonly #empty: unknown;
  protected method: Request['method'] = 'GET';
  protected body: unknown;
  protected readonly query = new URLSearchParams();
  protected readonly preferences = new Map<string, string>();
  readonly #orders = new Map<string, string[]>();
  /** Why the request will not be sent, found while it was built. */
  #refused: BaseveoError | undefined;
  readonly #limits: RequestOptions = {};

  constructor(
    target: Target,
    send: SendRows,
    rowSchema: z.ZodType<Row>,
    resultSchema: z.ZodType<Data>,
    empty: unknown,
  ) {
    this.#target = target;
    this.#send = send;
    this.#row = rowSchema;
    this.#result = resultSchema;
    this.#empty = empty;
  }

  /**
   * Columns to return, comma separated (all by default), with embedded relations such as
   * `title,author:users(email),comments(body)`. Reads rows on its own; after a write it picks
   * the columns of the rows it returns. `count` asks a read for the number of matching rows.
   */
  select(columns = '*', options: { count?: CountMode } = {}): this {
    this.query.set('select', columns);
    if (options.count !== undefined) {
      this.preferences.set('count', options.count);
    }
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

  /**
   * Case-sensitive pattern match, where `*` stands for any characters. `\*` is a literal star
   * and `\\` a backslash: `escapeLike` writes them in a text to search for as it is.
   */
  like(column: string, pattern: string): this {
    return this.#filter(column, 'like', pattern);
  }

  /** Case-insensitive pattern match, with the patterns of `like`. */
  ilike(column: string, pattern: string): this {
    return this.#filter(column, 'ilike', pattern);
  }

  /** Keeps rows where `column` is `null`, `true`, `false` or `unknown`. */
  is(column: string, value: IsValue): this {
    return this.#add(column, `is.${String(value)}`);
  }

  /** Keeps rows where `column` is one of `values`. */
  in(column: string, values: readonly FilterValue[]): this {
    this.#checkValue(column, values);
    return this.#add(column, `in.${listLiteral(values)}`);
  }

  /** Keeps rows where `column` matches the POSIX regular expression `pattern`, case-sensitively. */
  regexMatch(column: string, pattern: string): this {
    return this.#add(column, `match.${pattern}`);
  }

  /** Keeps rows where `column` matches the POSIX regular expression `pattern`, ignoring case. */
  regexIMatch(column: string, pattern: string): this {
    return this.#add(column, `imatch.${pattern}`);
  }

  /** Keeps rows where `column` is distinct from `value`: `IS DISTINCT FROM`, where null is a value. */
  isDistinct(column: string, value: FilterValue): this {
    this.#checkValue(column, value);
    return this.#add(column, `isdistinct.${String(value)}`);
  }

  /** Keeps rows where the array, range or `jsonb` in `column` contains `value`. */
  contains(column: string, value: ContainerValue): this {
    return this.#add(column, `cs.${containerLiteral(value)}`);
  }

  /** Keeps rows where the array, range or `jsonb` in `column` is contained in `value`. */
  containedBy(column: string, value: ContainerValue): this {
    return this.#add(column, `cd.${containerLiteral(value)}`);
  }

  /** Keeps rows where the array or range in `column` shares an element with `value`. */
  overlaps(column: string, value: string | readonly (FilterValue | null)[]): this {
    return this.#add(column, `ov.${containerLiteral(value)}`);
  }

  /** Keeps rows where the range in `column` is strictly after `range`. */
  rangeGt(column: string, range: string): this {
    return this.#add(column, `sr.${range}`);
  }

  /** Keeps rows where the range in `column` does not extend to the left of `range`. */
  rangeGte(column: string, range: string): this {
    return this.#add(column, `nxl.${range}`);
  }

  /** Keeps rows where the range in `column` is strictly before `range`. */
  rangeLt(column: string, range: string): this {
    return this.#add(column, `sl.${range}`);
  }

  /** Keeps rows where the range in `column` does not extend to the right of `range`. */
  rangeLte(column: string, range: string): this {
    return this.#add(column, `nxr.${range}`);
  }

  /** Keeps rows where the range in `column` is adjacent to `range`. */
  rangeAdjacent(column: string, range: string): this {
    return this.#add(column, `adj.${range}`);
  }

  /**
   * Full-text search: keeps rows where `column`, a `tsvector` or any text, matches `query`.
   * `type` chooses how the query is read; `config` the text search configuration.
   */
  textSearch(column: string, query: string, options: TextSearchOptions = {}): this {
    const operator = textSearchOperators[options.type ?? 'default'];
    const configuration = options.config === undefined ? '' : `(${options.config})`;
    return this.#add(column, `${operator}${configuration}.${query}`);
  }

  /** Keeps rows where `column` matches any of `patterns`, written as for `like`. */
  likeAnyOf(column: string, patterns: readonly string[]): this {
    return this.#add(column, `like(any).${arrayLiteral(patterns)}`);
  }

  /** Keeps rows where `column` matches all of `patterns`. */
  likeAllOf(column: string, patterns: readonly string[]): this {
    return this.#add(column, `like(all).${arrayLiteral(patterns)}`);
  }

  /** Keeps rows where `column` matches any of `patterns`, ignoring case. */
  ilikeAnyOf(column: string, patterns: readonly string[]): this {
    return this.#add(column, `ilike(any).${arrayLiteral(patterns)}`);
  }

  /** Keeps rows where `column` matches all of `patterns`, ignoring case. */
  ilikeAllOf(column: string, patterns: readonly string[]): this {
    return this.#add(column, `ilike(all).${arrayLiteral(patterns)}`);
  }

  /**
   * Adds a filter as the service reads it, for operators without a method of their own:
   * `.filter('tags', 'not.cs', '{urgent}')`, `.filter('id', 'eq(any)', '{1,2}')`.
   */
  filter(column: string, operator: string, value: string): this {
    return this.#add(column, `${operator}.${value}`);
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
    this.#checkValue(column, value);
    if (Array.isArray(value)) {
      return this.#add(column, `not.in.${listLiteral(value)}`);
    }
    return this.#add(column, `not.${operator}.${String(value)}`);
  }

  /**
   * Keeps rows matching at least one of `filters`, written the way the service reads them:
   * `.or('age.lt.18,age.gt.65')`, with nested groups such as `and(done.is.false,id.gt.3)`.
   * Double quotes protect commas and parentheses in a value; between them, `\"` is a quote and
   * `\\` a backslash.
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
    this.query.set(name, items.join(','));
    return this;
  }

  /** Returns at most `count` rows; the service also caps reads at its `MAX_ROWS`. */
  limit(count: number, options: ReferencedTableOption = {}): this {
    this.query.set(this.#name('limit', options), String(count));
    return this;
  }

  /** Skips the first `count` rows. */
  offset(count: number, options: ReferencedTableOption = {}): this {
    this.query.set(this.#name('offset', options), String(count));
    return this;
  }

  /** Returns rows `from` to `to`, both included and counted from 0. */
  range(from: number, to: number, options: ReferencedTableOption = {}): this {
    return this.offset(from, options).limit(Math.max(to - from + 1, 0), options);
  }

  /**
   * Cancels the call when signal aborts: it then returns the error `aborted`. A write already
   * sent may still have been applied.
   */
  abortSignal(signal: AbortSignal): this {
    this.#limits.signal = signal;
    return this;
  }

  /**
   * Bounds the whole call, in milliseconds, in place of the client's `timeout`: it then returns
   * the error `timeout`. A write already sent may still have been applied.
   */
  timeout(milliseconds: number): this {
    this.#limits.timeout = milliseconds;
    return this;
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
  async execute(): Promise<QueryResult<Data>> {
    if (this.#refused !== undefined) {
      return { ...failure(this.#refused), count: null };
    }
    const reply = await this.#send(this.#request(false));
    if (reply.error !== null) {
      return { ...failure(reply.error), count: null };
    }
    const count = countOf(reply.data.contentRange);
    // A write with returning: 'minimal' answers without a body.
    const body = reply.data.body ?? this.#empty;
    return { ...parseWith(this.#result, body), count };
  }

  then<Fulfilled = QueryResult<Data>, Rejected = never>(
    onFulfilled?: ((value: QueryResult<Data>) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onRejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): PromiseLike<Fulfilled | Rejected> {
    return this.execute().then(onFulfilled, onRejected);
  }

  /** Sends the request for a single row, as an object. */
  async #sendSingle(): Promise<Result<RowsReply>> {
    if (this.#refused !== undefined) {
      return failure(this.#refused);
    }
    return this.#send(this.#request(true));
  }

  #request(single: boolean): Request {
    const headers: Record<string, string> = {};
    if (this.preferences.size > 0) {
      headers.Prefer = [...this.preferences].map(([name, value]) => `${name}=${value}`).join(', ');
    }
    if (single) {
      headers.Accept = objectMediaType;
    }
    if (this.#target.schema !== undefined) {
      // The service reads the schema of a read from Accept-Profile, of a write from Content-Profile.
      headers[this.method === 'GET' ? 'Accept-Profile' : 'Content-Profile'] = this.#target.schema;
    }
    return {
      method: this.method,
      path: this.#target.path,
      query: this.query,
      headers,
      ...(this.body === undefined ? {} : { body: this.body }),
      limits: this.#limits,
    };
  }

  /** Names a parameter of the table read, or of the relation `referencedTable`. */
  #name(parameter: string, options: ReferencedTableOption): string {
    return options.referencedTable === undefined
      ? parameter
      : `${options.referencedTable}.${parameter}`;
  }

  #filter(column: string, operator: ComparisonOperator, value: FilterValue): this {
    this.#checkValue(column, value);
    return this.#add(column, `${operator}.${String(value)}`);
  }

  /**
   * Refuses the request when value, compared to column, holds an integer a JavaScript number
   * may have rounded and the row schema wants the column as a string. An array is the list of
   * `in`, each of its values compared to the column.
   */
  #checkValue(column: string, value: unknown): void {
    const field = fieldSchema(this.#row, column);
    if (field === undefined) {
      return;
    }
    for (const item of Array.isArray(value) ? (value as unknown[]) : [value]) {
      this.#refuse(unsafeIntegerError(field, column, item));
    }
  }

  /** Refuses the request when a field of values breaks the rule of #checkValue for schema. */
  protected checkFields(values: unknown, schema: z.core.$ZodType = this.#row): void {
    this.#refuse(unsafeIntegerInFields(schema, values));
  }

  #refuse(error: BaseveoError | undefined): void {
    this.#refused ??= error;
  }

  #add(column: string, expression: string): this {
    // Appended, not set: two filters on one column (a range) both apply.
    this.query.append(column, expression);
    return this;
  }
}

/**
 * One request on one table, built step by step and sent when awaited:
 * `await baseveo.from('todos').select('id,title').eq('done', false).limit(20)`.
 * Every method answers with the affected rows, as an array; `single()` and `maybeSingle()`
 * answer with one row.
 */
export class QueryBuilder<Row> extends FilterBuilder<Row, Row[]> {
  constructor(target: Target, send: SendRows, rowSchema: z.ZodType<Row>) {
    super(target, send, rowSchema, z.array(rowSchema), []);
  }

  /**
   * Inserts one row or several. In a batch, a column missing from a row gets its default value,
   * even when other rows set it.
   */
  insert(rows: RowInput | readonly RowInput[], options: WriteOptions = {}): this {
    return this.write('POST', rows, options);
  }

  /**
   * Inserts rows, or updates those whose key already exists with the columns sent (or leaves
   * them as they are with `ignoreDuplicates`).
   */
  upsert(rows: RowInput | readonly RowInput[], options: UpsertOptions = {}): this {
    this.preferences.set(
      'resolution',
      options.ignoreDuplicates === true ? 'ignore-duplicates' : 'merge-duplicates',
    );
    if (options.onConflict !== undefined) {
      this.query.set('on_conflict', options.onConflict);
    }
    return this.write('POST', rows, options);
  }

  /** Updates the filtered rows with `values`. The service refuses an update without a filter. */
  update(values: RowInput, options: WriteOptions = {}): this {
    return this.write('PATCH', values, options);
  }

  /**
   * Replaces a whole row, or creates it: name it with `eq` on every primary key column, and give
   * every column in `row`, with the same key values.
   */
  replace(row: RowInput, options: WriteOptions = {}): this {
    return this.write('PUT', row, options);
  }

  /** Deletes the filtered rows. The service refuses a delete without a filter. */
  delete(options: WriteOptions = {}): this {
    return this.write('DELETE', undefined, options);
  }

  protected write(method: Request['method'], body: unknown, options: WriteOptions): this {
    this.method = method;
    this.body = body;
    this.checkFields(body);
    if (options.returning !== undefined) {
      this.preferences.set('return', options.returning);
    }
    return this;
  }
}

const textSearchOperators = {
  default: 'fts',
  plain: 'plfts',
  phrase: 'phfts',
  websearch: 'wfts',
} as const satisfies Record<TextSearchType | 'default', string>;

/**
 * Escapes the stars and backslashes of `text`, so that `like`, `ilike` and their `AnyOf` and
 * `AllOf` forms search for it as it is.
 * @example query.ilike('title', '*' + escapeLike(term) + '*')
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\*]/g, (character) => `\\${character}`);
}

/** Writes `text` in double quotes, escaping its quotes and backslashes. */
function quoted(text: string): string {
  return `"${text.replace(/[\\"]/g, (character) => `\\${character}`)}"`;
}

/** Writes the list of `in`, `(a,b,"c,d")`, quoting the values that hold a comma or a quote. */
function listLiteral(values: readonly FilterValue[]): string {
  const items = values.map((value) => {
    const text = String(value);
    return /[,"]/.test(text) ? quoted(text) : text;
  });
  return `(${items.join(',')})`;
}

/** Writes a value for an array, range or jsonb operator. */
function containerLiteral(value: ContainerValue): string {
  if (typeof value === 'string') {
    return value;
  }
  return Array.isArray(value) ? arrayLiteral(value) : JSON.stringify(value);
}

/**
 * Writes a Postgres array literal, `{a,b,"c d"}`: elements that are empty, `NULL`, or hold a
 * brace, comma, quote, backslash or space are quoted, with quotes and backslashes escaped.
 */
function arrayLiteral(values: readonly (FilterValue | null)[]): string {
  const items = values.map((value) => {
    if (value === null) {
      return 'NULL';
    }
    const text = String(value);
    return text === '' || /^null$/i.test(text) || /[{}",\\\s]/.test(text) ? quoted(text) : text;
  });
  return `{${items.join(',')}}`;
}

/** Reads the total of a `Content-Range` such as `0-19/134`; null when it was not counted. */
function countOf(contentRange: string | null): number | null {
  const total = contentRange?.split('/')[1];
  return total === undefined || total === '*' ? null : Number(total);
}
