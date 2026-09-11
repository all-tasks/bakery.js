// Public types for modules/data-next's declaration and error contracts (INC-1). Everything here
// is either the external API surface already approved in
// docs/superpowers/specs/2026-09-11-data-external-api-design.md, or the portable row/patch/update
// contract from the internal architecture draft's `ModelStore` seam (see
// docs.local/agent-session-data-architecture/internal-architecture-draft.md, §Internal
// Interfaces). Connection/lifecycle/port types are a later increment's concern.

// ---------------------------------------------------------------------------------------------
// Backend configuration
// ---------------------------------------------------------------------------------------------

interface SqliteConfig {
  readonly name: string;
  readonly dialect: 'sqlite';
  readonly file?: string;
  readonly options?: unknown;
}

interface PostgresConfig {
  readonly name: string;
  readonly dialect: 'postgres';
  readonly url: string;
  readonly options?: unknown;
}

interface MongoConfig {
  readonly name: string;
  readonly dialect: 'mongo';
  readonly url: string;
  readonly database: string;
  readonly options?: unknown;
}

type DataConfig = SqliteConfig | PostgresConfig | MongoConfig;

// ---------------------------------------------------------------------------------------------
// Field declarations
// ---------------------------------------------------------------------------------------------

type ScalarBaseType = 'string' | 'number' | 'boolean' | 'json';
type NullableScalarType = `${ScalarBaseType}?`;
type ScalarFieldType = ScalarBaseType | NullableScalarType;
type ArrayFieldType = readonly ['string'];

/** A single field declaration in a model's `fields` map: a scalar, a nullable scalar (`'x?'`), or
 *  a string array (`['string']`). */
type FieldType = ScalarFieldType | ArrayFieldType;

type FieldsDef = Record<string, FieldType>;

/** Resolved, normalized metadata for one field - what `internal/declaration.ts` turns every
 *  `FieldType` into, system fields included. */
interface FieldMeta {
  readonly name: string;
  readonly base: ScalarBaseType;
  readonly nullable: boolean;
  readonly isArray: boolean;
}

/** The four framework-maintained fields every model carries. Declaration-time protected: a
 *  `fields` map may not redeclare, rename, or omit them (see internal/declaration.ts). */
const SYSTEM_FIELD_NAMES = ['id', 'revision', 'createdAt', 'updatedAt'] as const;
type SystemFieldName = (typeof SYSTEM_FIELD_NAMES)[number];

// ---------------------------------------------------------------------------------------------
// Model declarations
// ---------------------------------------------------------------------------------------------

interface IndexDefinition {
  readonly fields: readonly string[];
  readonly unique?: boolean;
}

/** The normalized, frozen result of declaring a model: `internal/declaration.ts`'s output, and
 *  the shape a future `BackendSession.bindModel()` consumes (internal architecture draft). Field
 *  metadata is a plain frozen record, not a `Map`, so `Object.freeze` actually makes it immutable
 *  at runtime. */
interface ModelDefinition {
  readonly name: string;
  readonly storage: string;
  readonly fields: Readonly<Record<string, FieldMeta>>;
  readonly indexes: readonly IndexDefinition[];
}

// ---------------------------------------------------------------------------------------------
// Portable row / patch (adapter boundary - internal architecture draft's `PortableRow` /
// `PortableUserPatch`)
// ---------------------------------------------------------------------------------------------

type PortableScalar = string | number | boolean | null;
type PortableValue = PortableScalar | readonly string[] | Readonly<Record<string, unknown>>;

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

export type {
  ArrayFieldType,
  DataConfig,
  FieldMeta,
  FieldsDef,
  FieldType,
  IndexDefinition,
  ModelDefinition,
  MongoConfig,
  NullableScalarType,
  PortableRow,
  PortableScalar,
  PortableUserPatch,
  PortableValue,
  PostgresConfig,
  ScalarBaseType,
  ScalarFieldType,
  SchemaReport,
  SqliteConfig,
  SystemFieldName,
  UpdateCommand,
  UpdateOutcome,
};
export { SYSTEM_FIELD_NAMES };
