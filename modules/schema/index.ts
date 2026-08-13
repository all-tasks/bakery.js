import assertSchemaRefs from './assertSchemaRefs.js';
import SchemaRegistry from './SchemaRegistry.js';
import { validate } from './validate.js';

export default SchemaRegistry;

export type { AssertSchemaRefsResult } from './assertSchemaRefs.js';
export type { SchemaRegistryOptions } from './SchemaRegistry.js';
export type { SchemaIssue, SchemaMeta, StandardSchemaV1 } from './types';
export type { ValidateOptions, ValidContext } from './validate.js';
// `assertSchemaRefs` was added to this barrel even though it postdates the module's original
// file layout sketch: T10 (startup-time schema-ref check) is only reachable by application code
// through `#modules/schema` (the `imports` map has no per-file subpath), so it has to be exported
// here to be usable at all.
export { assertSchemaRefs, SchemaRegistry, validate };
