// Minimal barrel for modules/data-next (INC-1: declaration + error contracts only). No `Data`/
// `Model` symbols exist yet - see docs.local/V0911-data-next-inc1-implementation.md for what this
// increment covers and what is deferred. The internal `ModelStore` seam's normalized/port types
// (`FieldMeta`, `NormalizedModelDefinition`, `PortableRow`, `PortableUserPatch`, `UpdateCommand`,
// `UpdateOutcome`, `SchemaReport`) live in `internal/ports.ts` and are deliberately not exported
// here - they are not part of the public API this barrel promises.

import { DataError } from './errors.js';

export type { DataErrorCode, DataErrorOptions } from './errors.js';
export { classifyDataErrorCode, RETRYABLE_DATA_ERROR_CODES } from './errors.js';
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
} from './types.js';
export { SYSTEM_FIELD_NAMES } from './types.js';

export { DataError };
