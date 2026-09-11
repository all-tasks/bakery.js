// Shared types for the "data" module: field/model declarations, the whitelist where/orderBy DSL,
// the per-dialect Dialect contract, and the Context module augmentation for `context.data`.

// ---------------------------------------------------------------------------------------------
// Field declarations
// ---------------------------------------------------------------------------------------------

type ScalarBaseType = 'string' | 'number' | 'boolean' | 'json';
type NullableScalarType = `${ScalarBaseType}?`;
type ScalarFieldType = ScalarBaseType | NullableScalarType;
type ArrayFieldType = readonly ['string'];

/** A single field declaration in a model's `fields` map (v1: scalars + string arrays). */
type FieldType = ScalarFieldType | ArrayFieldType;

type FieldsDef = Record<string, FieldType>;

type BaseTypeOf<T extends ScalarBaseType> = T extends 'string'
  ? string
  : T extends 'number'
    ? number
    : T extends 'boolean'
      ? boolean
      : unknown;

type FieldValue<F extends FieldType> = F extends ArrayFieldType
  ? string[]
  : F extends `${infer Base extends ScalarBaseType}?`
    ? BaseTypeOf<Base> | null
    : F extends ScalarBaseType
      ? BaseTypeOf<F>
      : never;

type IsOptionalField<F extends FieldType> = F extends `${string}?` ? true : false;

type RequiredFieldKeys<F extends FieldsDef> = {
  [K in keyof F]: IsOptionalField<F[K]> extends true ? never : K;
}[keyof F];

type OptionalFieldKeys<F extends FieldsDef> = {
  [K in keyof F]: IsOptionalField<F[K]> extends true ? K : never;
}[keyof F];

/** Declared-field portion of a row (no auto fields) - also the shape `create()` accepts. */
type ModelFields<F extends FieldsDef> = { [K in RequiredFieldKeys<F>]: FieldValue<F[K]> } & {
  [K in OptionalFieldKeys<F>]?: FieldValue<F[K]>;
};

/** Framework-maintained fields present on every row. */
interface AutoFields {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const AUTO_FIELD_NAMES = ['id', 'revision', 'createdAt', 'updatedAt'] as const;

/** Full row type inferred from a model's field declarations - `create()`'s return shape. */
type ModelRow<F extends FieldsDef> = ModelFields<F> & AutoFields;

interface IndexDef {
  readonly fields: readonly string[];
  readonly unique?: boolean;
}

interface ModelDefInput<F extends FieldsDef = FieldsDef> {
  readonly fields: F;
  readonly indexes?: readonly IndexDef[];
  readonly table?: string;
  /** Mongo collection name override (D3/B-04). sqlite ignores this - Phase 1 has no mongo
   *  dialect to consume it - but the declaration layer must not silently drop it, so a future
   *  mongo Dialect has it available on `ModelDef` without an application-visible breaking change. */
  readonly collection?: string;
  readonly id?: () => string;
  readonly now?: () => number;
}

/** Resolved per-field metadata used by validation/query translation (auto fields included). */
interface FieldMeta {
  readonly name: string;
  readonly base: ScalarBaseType;
  readonly nullable: boolean;
  readonly isArray: boolean;
}

/** Storage-facing model description handed to a `Dialect` - dialect-agnostic. */
interface ModelDef {
  readonly scope: string;
  readonly name: string;
  readonly table: string;
  /** See `ModelDefInput.collection` (B-04) - carried through even though sqlite never reads it. */
  readonly collection?: string;
  readonly fields: ReadonlyMap<string, FieldMeta>;
  readonly indexes: readonly IndexDef[];
}

// ---------------------------------------------------------------------------------------------
// where / orderBy DSL (resolved shape passed to a Dialect)
// ---------------------------------------------------------------------------------------------

type ScalarLiteral = string | number | boolean | null;

type WhereCondition =
  | { readonly kind: 'eq'; readonly value: ScalarLiteral }
  | { readonly kind: 'in'; readonly values: readonly (string | number | boolean)[] }
  | { readonly kind: 'has'; readonly value: string }
  | { readonly kind: 'startsWith'; readonly value: string };

type WhereClause = Record<string, WhereCondition>;

interface OrderByEntry {
  readonly field: string;
  readonly direction: 'asc' | 'desc';
}

interface ResolvedQuery {
  readonly where: WhereClause;
  readonly orderBy: readonly OrderByEntry[];
  readonly limit: number;
  readonly offset: number;
}

/** Loosely-typed row exchanged with a `Dialect` - domain-shaped (json/array fields already
 *  parsed to JS values), but not tied to any single model's precise field types. */
type DialectRow = Record<string, unknown>;

interface PatchResult {
  readonly affected: number;
  /** The full updated row, present only when exactly one row was affected. Produced by the same
   *  `UPDATE ... RETURNING *` statement that performed the write (see dialects/sqlite.ts) - never
   *  a second, separate read, which would race against a concurrent write to the same row. */
  readonly row?: DialectRow;
}

/** Result of `Dialect.patchById` - `updateById()`'s optimistic-lock decision (updated / conflict /
 *  not_found) computed as a single dialect operation instead of a guarded UPDATE followed by a
 *  separate `exists()` call. Two separate `await`ed dialect calls leave a window where a
 *  concurrent write can land between them, so a revision-mismatch update racing a delete of the
 *  same row could observe "row now missing" and misreport `not_found` instead of the `conflict`
 *  that was true at the moment the UPDATE actually ran. */
type PatchByIdResult =
  | { readonly status: 'updated'; readonly row: DialectRow }
  | { readonly status: 'conflict' }
  | { readonly status: 'not_found' };

// ---------------------------------------------------------------------------------------------
// Channel 2 - native escape hatch
// ---------------------------------------------------------------------------------------------

interface RawHandle {
  sql<T = unknown>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  run(sql: string, params?: readonly unknown[]): Promise<{ affected: number }>;
}

interface Db {
  readonly raw: RawHandle;
  transaction<T>(fn: (tx: RawHandle) => Promise<T>): Promise<T>;
}

/** One dialect's implementation of channel 1 (storage) + channel 2 (raw/transaction).
 *  `count`/`exists` let `Model` avoid loading every matching row just to read `.length`, and
 *  `insertMany` gives `createMany()` an atomic batch insert that is itself a single serialized
 *  operation on the connection - see dialects/sqlite.ts's `assertNoActiveTransaction` for why
 *  `Model.createMany()` cannot just wrap repeated `insert()` calls in `transaction()` (it would
 *  deadlock against its own transaction guard). */
interface Dialect extends Db {
  connect(): Promise<void>;
  ensureModel(model: ModelDef): Promise<void>;
  select(model: ModelDef, query: ResolvedQuery): Promise<DialectRow[]>;
  count(model: ModelDef, where: WhereClause): Promise<number>;
  exists(model: ModelDef, where: WhereClause): Promise<boolean>;
  insert(model: ModelDef, row: DialectRow): Promise<DialectRow>;
  insertMany(model: ModelDef, rows: readonly DialectRow[]): Promise<DialectRow[]>;
  patch(model: ModelDef, where: WhereClause, patch: DialectRow): Promise<PatchResult>;
  patchById(
    model: ModelDef,
    id: string,
    revision: number | undefined,
    patch: DialectRow,
  ): Promise<PatchByIdResult>;
  remove(model: ModelDef, where: WhereClause): Promise<number>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Database registration (register() discriminated union)
// ---------------------------------------------------------------------------------------------

interface SqliteConfig {
  readonly dialect: 'sqlite';
  readonly file?: string;
  readonly options?: unknown;
}

interface PostgresConfig {
  readonly dialect: 'postgres';
  readonly url: string;
  readonly options?: unknown;
}

interface MongoConfig {
  readonly dialect: 'mongo';
  readonly url: string;
  readonly database: string;
  readonly options?: unknown;
}

type DatabaseConfig = SqliteConfig | PostgresConfig | MongoConfig;

// ---------------------------------------------------------------------------------------------
// Channel 1 query options
// ---------------------------------------------------------------------------------------------

interface FindManyQuery {
  readonly where?: Record<string, unknown>;
  readonly orderBy?: Record<string, 'asc' | 'desc'>;
  readonly limit?: number;
  readonly offset?: number;
}

interface FindOneQuery {
  readonly where?: Record<string, unknown>;
}

interface CountQuery {
  readonly where?: Record<string, unknown>;
}

interface WhereQuery {
  readonly where: Record<string, unknown>;
}

interface UpdateByIdOptions {
  readonly revision?: number;
}

interface UpdateResult<Row> {
  readonly affected: number;
  readonly row?: Row;
}

// ---------------------------------------------------------------------------------------------
// Request-time read-only view (context.data)
// ---------------------------------------------------------------------------------------------

/** Generic, dialect-agnostic row shape used by the request-time read-only view - kept generic
 *  because `context.data` aggregates models declared dynamically at runtime, so it cannot know
 *  every model's precise row type statically (see modules/data/README.md and the Phase 1
 *  retrospective for the tradeoff). Individual `Model<F>` instances still expose the precise
 *  `ModelRow<F>` shape through their own methods (see `ReadOnlyModel<F>` below).
 *
 *  Deliberately has no index signature: an index signature would make `ModelRow<F>` (which has no
 *  index signature of its own - its extra fields are named, not indexed) structurally
 *  unassignable to `DataRow`, which is exactly the shape `Model<F>` needs to satisfy
 *  `ReadOnlyModel<DataRow>` for `context.data`'s aggregation. Declared model fields beyond the
 *  four below are still reachable at runtime through `context.data`, just not statically typed
 *  there - only a model's own `Model<F>` instance exposes their precise types. */
interface DataRow {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Read-only surface of a model - the shape exposed both by `context.data.<model>` and as the
 *  base that `Model<F>` structurally satisfies for its own precise row type. */
interface ReadOnlyModel<Row = DataRow> {
  findById(id: string): Promise<Row | null>;
  findOne(query?: FindOneQuery): Promise<Row | null>;
  findMany(query?: FindManyQuery): Promise<Row[]>;
  count(query?: CountQuery): Promise<number>;
  exists(query?: CountQuery): Promise<boolean>;
}

declare module '#lib/types' {
  interface Context {
    readonly data?: Readonly<Record<string, ReadOnlyModel>>;
  }
}

export type {
  ArrayFieldType,
  AutoFields,
  CountQuery,
  DatabaseConfig,
  DataRow,
  Db,
  Dialect,
  DialectRow,
  FieldMeta,
  FieldsDef,
  FieldType,
  FindManyQuery,
  FindOneQuery,
  IndexDef,
  ModelDef,
  ModelDefInput,
  ModelFields,
  ModelRow,
  MongoConfig,
  OrderByEntry,
  PatchByIdResult,
  PatchResult,
  PostgresConfig,
  RawHandle,
  ReadOnlyModel,
  ResolvedQuery,
  ScalarBaseType,
  ScalarLiteral,
  SqliteConfig,
  UpdateByIdOptions,
  UpdateResult,
  WhereClause,
  WhereCondition,
  WhereQuery,
};
export { AUTO_FIELD_NAMES };
