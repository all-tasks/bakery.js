// Barrel for modules/data-next. `Data` owns a backend lifecycle and creates `Model` handles via
// `data.model()` - the only way to obtain one. `Model` itself is deliberately not exported here,
// at either the type or the runtime level. `Model.ts` (imported by relative path, not through this
// barrel, by `Data.ts`, `internal/context.ts`, and this module's own tests) exports only the type -
// the runtime class, its constructor token, and the `createModel()` factory that can actually build
// an instance all live in `internal/model.ts`, reached by `Data.ts` alone. The internal `ModelStore`
// seam's normalized/port types (`FieldMeta`, `NormalizedModelDefinition`, `BackendSession`,
// `ModelStore`, `PortableRow`, `PortableUserPatch`, `UpdateCommand`, `UpdateOutcome`,
// `SchemaReport`, ...) live in `internal/ports.ts` and are likewise deliberately not exported here.

import Data from './Data.js';
import { DataError } from './errors.js';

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

export { Data, DataError };
export default Data;
