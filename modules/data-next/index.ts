// Barrel for modules/data-next. `Data` owns a backend lifecycle and creates public `Model`
// handles. The internal `ModelStore` seam's
// normalized/port types (`FieldMeta`, `NormalizedModelDefinition`, `BackendSession`, `ModelStore`,
// `PortableRow`, `PortableUserPatch`, `UpdateCommand`, `UpdateOutcome`, `SchemaReport`, ...) live
// in `internal/ports.ts` and are deliberately not exported here - they are not part of the public
// API this barrel promises.

import Data from './Data.js';
import { DataError } from './errors.js';
import Model from './Model.js';

export type { ModelDeclaration } from './Data.js';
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

export { Data, DataError, Model };
export default Data;
