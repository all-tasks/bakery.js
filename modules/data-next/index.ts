// Barrel for modules/data-next. `Data` is the only public class as of INC-2 (lifecycle open/
// close, synchronous model declaration, native/raw access) - see this module's README for what is
// implemented and what is deferred. `Model` does not exist yet. The internal `ModelStore` seam's
// normalized/port types (`FieldMeta`, `NormalizedModelDefinition`, `BackendSession`, `ModelStore`,
// `PortableRow`, `PortableUserPatch`, `UpdateCommand`, `UpdateOutcome`, `SchemaReport`, ...) live
// in `internal/ports.ts` and are deliberately not exported here - they are not part of the public
// API this barrel promises.

import Data from './Data.js';
import { DataError } from './errors.js';

export type { ModelDeclaration, OpenOptions } from './Data.js';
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

export { Data, DataError };
export default Data;
