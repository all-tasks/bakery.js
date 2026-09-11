// Minimal barrel for modules/data-next (INC-1: declaration + error contracts only). No `Data`/
// `Model` symbols exist yet - see docs.local/V0911-data-next-inc1-implementation.md for what this
// increment covers and what is deferred.

import { DataError } from './errors.js';

export type { DataErrorCode, DataErrorOptions } from './errors.js';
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
} from './types.js';
export { SYSTEM_FIELD_NAMES } from './types.js';

export { DataError };
