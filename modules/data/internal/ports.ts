// Internal ModelStore seam types (see docs.local/agent-session-data-architecture/
// internal-architecture-draft.md, §Internal Interfaces). Deliberately not part of the public
// barrel (`index.ts`): these are payload shapes exchanged between `Model` and an adapter's
// `ModelStore`, not anything an application ever constructs or reads directly. Keeping them out of
// `types.ts`'s exports (and out of `../types.js`) prevents the public declaration contract and this
// internal normalized/port contract from silently drifting into each other over time.

import type { IndexDefinition, ScalarBaseType } from '../types.js';

// ---------------------------------------------------------------------------------------------
// Normalized field metadata / model definition (internal/declaration.ts's output)
// ---------------------------------------------------------------------------------------------

/** Resolved, normalized metadata for one field - what `internal/declaration.ts` turns every public
 *  `FieldType` into, system fields included. */
interface FieldMeta {
  readonly name: string;
  readonly base: ScalarBaseType;
  readonly nullable: boolean;
  readonly isArray: boolean;
}

/** The normalized, frozen result of declaring a model: `internal/declaration.ts`'s output, and the
 *  shape a future `BackendSession.bindModel()` consumes. Named apart from the public declaration
 *  input type on purpose - the two contracts must stay distinguishable even where they overlap. */
interface NormalizedModelDefinition {
  readonly name: string;
  readonly storage: string;
  readonly fields: Readonly<Record<string, FieldMeta>>;
  readonly indexes: readonly IndexDefinition[];
}

// ---------------------------------------------------------------------------------------------
// Portable row / patch (adapter boundary - internal architecture draft's `PortableRow` /
// `PortableUserPatch`)
// ---------------------------------------------------------------------------------------------

/** Recursive JSON value: exactly what a `'json'` field may portably hold - no `Date`, no function,
 *  no other non-JSON runtime value, and no gaps for legal JSON (nested arrays/objects included). */
type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

type PortableScalar = string | number | boolean | null;
type PortableValue = PortableScalar | readonly string[] | JsonValue;

type WhereCondition =
  | { readonly field: string; readonly op: 'eq'; readonly value: PortableValue }
  | { readonly field: string; readonly op: 'in'; readonly values: readonly PortableValue[] }
  | { readonly field: string; readonly op: 'has'; readonly value: string }
  | { readonly field: string; readonly op: 'starts_with'; readonly value: string }
  | { readonly field: string; readonly op: 'is_null' };
type WhereClause = readonly WhereCondition[];
type OrderDirection = 'asc' | 'desc';
interface ResolvedQuery {
  readonly where?: WhereClause;
  readonly orderBy?: readonly { readonly field: string; readonly direction: OrderDirection }[];
  readonly limit?: number;
  readonly offset?: number;
}

/** A fully-materialized row as adapters read/write it: declared fields plus the four system
 *  fields, all reduced to backend-portable values. */
type PortableRow = Readonly<Record<string, PortableValue>>;

/** A user-supplied patch (never contains system fields - `Model` strips/rejects those before an
 *  adapter ever sees a patch, per the internal architecture draft's write contract). */
type PortableUserPatch = Readonly<Record<string, PortableValue>>;

// ---------------------------------------------------------------------------------------------
// Update command / outcome (internal architecture draft, §Internal Interfaces)
// ---------------------------------------------------------------------------------------------

interface UpdateCommand {
  readonly id: string;
  readonly changes: PortableUserPatch;
  readonly expectedRevision?: number;
  readonly updatedAt: number;
}

type UpdateOutcome =
  | { readonly kind: 'updated'; readonly row: PortableRow }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'conflict' };

// ---------------------------------------------------------------------------------------------
// Schema report (minimal shape - drift detail is a later increment's concern)
// ---------------------------------------------------------------------------------------------

interface SchemaReport {
  readonly ok: boolean;
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------------------------
// Managed native shapes (internal architecture draft, §Internal Interfaces / §Backend
// Responsibilities). One `BackendSession` exposes exactly one of these, selected by `kind` - a
// consumer discriminates on `session.kind` before touching `session.native`. Method bodies are a
// later increment's concern (see adapters/sqlite/open.ts for INC-2's stub implementations); only
// the call shape is fixed here so every adapter targets the same contract from day one.
// ---------------------------------------------------------------------------------------------

/** `query()` returns rows exactly as the driver produced them - `Record<string, unknown>`, not
 *  `PortableRow` - because managed native SQL is arbitrary and unmodeled: there is no field
 *  metadata to decode against (which model, if any, the caller meant is not knowable here). This
 *  is a deliberate, INC-5 divergence from the rest of this file's portable/decoded types - see
 *  adapters/sqlite/native.ts for the implementation this shape targets. */
interface SqlNative {
  query(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
  run(sql: string, params?: readonly unknown[]): Promise<void>;
  transaction<T>(fn: (tx: SqlNative) => Promise<T>): Promise<T>;
}

interface MongoNative {
  collection(name: string): unknown;
  command(command: Readonly<Record<string, unknown>>): Promise<unknown>;
}

// ---------------------------------------------------------------------------------------------
// BackendSession / ModelStore (internal architecture draft, §Internal Interfaces). A session is
// installed by `internal/lifecycle.ts` only after `Data#open()` succeeds, and released on close -
// see that file's header for the state machine this seam is gated behind.
// ---------------------------------------------------------------------------------------------

type BackendKind = 'sqlite' | 'postgres' | 'mongo';

interface BackendSessionBase {
  readonly raw: unknown;
  bindModel(definition: NormalizedModelDefinition): ModelStore;
  close(): Promise<void>;
}

/** One live connection/client to a backend, installed after a successful `open()` and released on
 *  `close()`. `bindModel()` is how a `Model` (a later increment) obtains its `ModelStore` on first
 *  use - nothing about declaring a model requires a session (see internal/declaration.ts). A real
 *  discriminated union: narrowing on `kind` narrows `native` along with it (sqlite/postgres to
 *  `SqlNative`, mongo to `MongoNative`) with no cast required at the call site. */
type BackendSession =
  | (BackendSessionBase & { readonly kind: 'sqlite'; readonly native: SqlNative })
  | (BackendSessionBase & { readonly kind: 'postgres'; readonly native: SqlNative })
  | (BackendSessionBase & { readonly kind: 'mongo'; readonly native: MongoNative });

/** The one shared backend seam: a persistence capability bound to a single model on a single
 *  session. Composed internally from `SchemaPort` + `ReadPort` + `WritePort` - adapters may keep
 *  that split as their own internal organization, but `ModelStore` is what `Model` (a later
 *  increment) actually calls. Not a public extension API. */
interface ModelStore {
  prepare(): Promise<SchemaReport>;
  insert(row: PortableRow): Promise<PortableRow>;
  find(query: ResolvedQuery): Promise<readonly PortableRow[]>;
  count(where: WhereClause): Promise<number>;
  exists(where: WhereClause): Promise<boolean>;
  updateById(command: UpdateCommand): Promise<UpdateOutcome>;
  removeById(id: string): Promise<boolean>;
}

interface SchemaPort {
  ensure(definition: NormalizedModelDefinition): Promise<SchemaReport>;
}

interface ReadPort {
  find(query: ResolvedQuery): Promise<readonly PortableRow[]>;
  count(where: WhereClause): Promise<number>;
  exists(where: WhereClause): Promise<boolean>;
}

interface WritePort {
  insert(row: PortableRow): Promise<PortableRow>;
  updateById(command: UpdateCommand): Promise<UpdateOutcome>;
  removeById(id: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Observer (placeholder) - the external API design's "Observable metadata identifies resources
// and operations without recording raw business values" principle. Not implemented or wired to
// anything in this increment; the shape exists so a later increment has a stable type to target
// instead of inventing an event catalog under time pressure.
// ---------------------------------------------------------------------------------------------

interface Observer {
  observe(event: Readonly<Record<string, unknown>>): void;
}

export type {
  BackendKind,
  BackendSession,
  FieldMeta,
  JsonValue,
  ModelStore,
  MongoNative,
  NormalizedModelDefinition,
  Observer,
  PortableRow,
  PortableScalar,
  PortableUserPatch,
  PortableValue,
  ReadPort,
  ResolvedQuery,
  SchemaPort,
  SchemaReport,
  SqlNative,
  UpdateCommand,
  UpdateOutcome,
  WhereClause,
  WhereCondition,
  WritePort,
};
