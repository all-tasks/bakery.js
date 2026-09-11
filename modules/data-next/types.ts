// Public types for modules/data-next's declaration and error contracts (INC-1) - the external API
// surface already approved in docs/superpowers/specs/2026-09-11-data-external-api-design.md.
// The internal `ModelStore` seam's normalized/port payload shapes (internal architecture draft,
// docs.local/agent-session-data-architecture/internal-architecture-draft.md, §Internal Interfaces)
// live in `internal/ports.ts` instead and are not exported from here or from `index.ts` - see that
// file's header for why. Connection/lifecycle/port types are a later increment's concern.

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

/** The four framework-maintained fields every model carries. Declaration-time protected: a
 *  `fields` map may not redeclare, rename, or omit them - including by an ASCII case-insensitive
 *  variant (see internal/declaration.ts, whose comment explains why case-folding matters). */
const SYSTEM_FIELD_NAMES = ['id', 'revision', 'createdAt', 'updatedAt'] as const;
type SystemFieldName = (typeof SYSTEM_FIELD_NAMES)[number];

// ---------------------------------------------------------------------------------------------
// Model declarations
// ---------------------------------------------------------------------------------------------

/** An index declaration, both as an application writes it in `indexes` and as
 *  `internal/declaration.ts` normalizes it into `NormalizedModelDefinition.indexes`. */
interface IndexDefinition {
  readonly fields: readonly string[];
  readonly unique?: boolean;
}

export type {
  ArrayFieldType,
  DataConfig,
  FieldsDef,
  FieldType,
  IndexDefinition,
  MongoConfig,
  NullableScalarType,
  PostgresConfig,
  ScalarBaseType,
  ScalarFieldType,
  SqliteConfig,
  SystemFieldName,
};
export { SYSTEM_FIELD_NAMES };
