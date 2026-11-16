import assertSchemaRefs from './assertSchemaRefs.js';
import { readContract } from './contract.js';
import { exportJSONSchema, JSONSchemaExportError } from './jsonSchema.js';
import SchemaRegistry from './SchemaRegistry.js';
import { isStandardJSONSchema } from './types.js';
import { validate } from './validate.js';

export default SchemaRegistry;

export type { AssertSchemaRefsResult } from './assertSchemaRefs.js';
export type {
  HTTPContract,
  HTTPRequestBodyContract,
  HTTPRequestContract,
  HTTPResponseContentEntry,
  HTTPResponseEntry,
  HTTPResponsesContract,
  SchemaRef,
} from './contract.js';
export type {
  JSONSchemaConverter,
  JSONSchemaConverterContext,
  JSONSchemaExportOptions,
  JSONSchemaIO,
  JSONSchemaObject,
  JSONSchemaTarget,
  JSONSchemaValue,
} from './jsonSchema.js';
export type { SchemaRegistryOptions } from './SchemaRegistry.js';
export type { SchemaIssue, StandardJSONSchemaV1, StandardSchemaV1 } from './types.js';
export type { ValidateOptions, ValidContext } from './validate.js';
// `assertSchemaRefs` was added to this barrel even though it postdates the module's original
// file layout sketch: T10 (startup-time schema-ref check) is only reachable by application code
// through `#modules/schema` (the `imports` map has no per-file subpath), so it has to be exported
// here to be usable at all. `readContract` / `exportJSONSchema` follow the same rule: they are the
// shared entry points the OpenAPI generator (S3) imports through this barrel.
export {
  assertSchemaRefs,
  exportJSONSchema,
  isStandardJSONSchema,
  JSONSchemaExportError,
  readContract,
  SchemaRegistry,
  validate,
};
