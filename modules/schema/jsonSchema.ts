// Strict, directional JSON Schema export. This is the "generator-side" half of the schema module:
// OpenAPI generation (S3) and response serialization (S4, if ever) need a *structure* for a given
// direction, while request validation only needs `~standard.validate`. The legacy `toJSONSchema()`
// path in `SchemaRegistry` keeps its old "best effort, unknown result" behavior; everything in this
// file is the new contract: explicit `input`/`output` direction, synchronous only, JSON-safe,
// deep-copied, with JSON Pointer diagnostics.

import type { StandardJSONSchemaV1, StandardSchemaV1 } from './types.js';
import { isStandardJSONSchema } from './types.js';

/** JSON Schema value: `true`/`false` (unrestricted / impossible) or a plain keyword object. */
type JSONSchemaValue = boolean | JSONSchemaObject;

/** A plain JSON Schema object - further dialect validation belongs to a JSON Schema validator. */
interface JSONSchemaObject {
  [keyword: string]: unknown;
}

type JSONSchemaIO = 'input' | 'output';

type JSONSchemaTarget = 'draft-2020-12';

/** Direction and dialect of one strict export, as accepted by `SchemaRegistry#toJSONSchema()`. */
interface JSONSchemaExportOptions {
  io: JSONSchemaIO;
  target: JSONSchemaTarget;
}

/** Context handed to a `jsonSchema` converter - the registry id is included for diagnostics. */
interface JSONSchemaConverterContext extends JSONSchemaExportOptions {
  id: string;
  vendor: string;
}

/** Explicit converter for validators without `~standard.jsonSchema` support (e.g. Zod v3). */
type JSONSchemaConverter = (
  schema: StandardSchemaV1,
  context: JSONSchemaConverterContext,
) => unknown;

interface StrictExportOptions extends JSONSchemaExportOptions {
  id: string;
  converter?: JSONSchemaConverter;
  /** Per-generation memo keyed by `(id, io, target)`; never shared across generations. */
  cache?: Map<string, JSONSchemaValue>;
}

interface ExportIdentity {
  id: string;
  io: JSONSchemaIO;
  target: JSONSchemaTarget;
}

const DIALECT_URIS: Record<JSONSchemaTarget, readonly string[]> = {
  'draft-2020-12': [
    'https://json-schema.org/draft/2020-12/schema',
    'http://json-schema.org/draft/2020-12/schema',
  ],
};

/**
 * JSONSchemaExportError - A strict-export failure. It carries deliberately narrow public fields
 * (schema id, direction, target, optional JSON Pointer) instead of copying an arbitrary converter
 * error object; the original error is preserved as `cause` for local debugging only.
 */
class JSONSchemaExportError extends Error {
  readonly id: string;

  readonly io: JSONSchemaIO;

  readonly target: JSONSchemaTarget;

  readonly pointer?: string;

  constructor(
    reason: string,
    identity: ExportIdentity,
    pointer: string,
    options: { cause?: unknown } = {},
  ) {
    const location = `schema "${identity.id}" ${identity.io} JSON Schema (${identity.target})`;
    const at = pointer === '' ? '' : ` at ${pointer}`;

    super(`${location}: ${reason}${at}`, options);
    this.name = 'JSONSchemaExportError';
    this.id = identity.id;
    this.io = identity.io;
    this.target = identity.target;
    this.pointer = pointer === '' ? undefined : pointer;
  }
}

function exportError(
  identity: ExportIdentity,
  reason: string,
  pointer = '',
  cause?: unknown,
): JSONSchemaExportError {
  return new JSONSchemaExportError(reason, identity, pointer, { cause });
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'a non-plain object';
  return `a ${typeof value}`;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** Builds an RFC 6901 JSON Pointer by appending one reference token. */
function pointerChild(pointer: string, key: string | number): string {
  return `${pointer}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function assertPlainObject(
  record: Record<string, unknown>,
  identity: ExportIdentity,
  pointer: string,
  ancestors: WeakSet<object>,
): void {
  const prototype = Object.getPrototypeOf(record);

  if (prototype !== Object.prototype && prototype !== null) {
    throw exportError(
      identity,
      'non-plain object (Date/Map/Set/class instance) is not JSON-safe',
      pointer,
    );
  }
  for (const key of Object.getOwnPropertyNames(record)) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);

    if (descriptor === undefined) {
      continue;
    }
    // Non-enumerable properties (Zod's own `~standard.jsonSchema` attaches hidden metadata to its
    // result) and symbol-keyed properties cannot appear in a JSON document at all, so they are
    // dropped rather than rejected - the exported snapshot is the JSON projection.
    if (!descriptor.enumerable) {
      continue;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw exportError(identity, 'accessor property is not JSON-safe', pointerChild(pointer, key));
    }

    assertJSONSafe(descriptor.value, identity, pointerChild(pointer, key), ancestors);
  }
}

/**
 * assertJSONSafe - Recursively rejects anything a JSON document cannot represent. JSON Pointer
 *                  diagnostics point at the exact offending value. A value may appear multiple
 *                  times as long as it is not its own ancestor, so shared sub-schemas (a normal
 *                  converter output) pass while a real cycle fails. Non-enumerable and symbol-keyed
 *                  properties are ignored: they are not part of any JSON projection (Zod's own
 *                  `~standard.jsonSchema` result carries hidden metadata in exactly that form).
 */
function assertJSONSafe(
  value: unknown,
  identity: ExportIdentity,
  pointer: string,
  ancestors: WeakSet<object>,
): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw exportError(identity, 'non-finite number is not JSON-safe', pointer);
    }
    return;
  }

  if (typeof value !== 'object') {
    throw exportError(identity, `${typeof value} is not JSON-safe`, pointer);
  }
  if (ancestors.has(value)) {
    throw exportError(identity, 'cyclic reference is not JSON-safe', pointer);
  }

  ancestors.add(value);

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertJSONSafe(item, identity, pointerChild(pointer, index), ancestors);
    });
  } else {
    assertPlainObject(value as Record<string, unknown>, identity, pointer, ancestors);
  }

  ancestors.delete(value);
}

function assertRootShape(
  value: unknown,
  identity: ExportIdentity,
): asserts value is JSONSchemaValue {
  if (typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return;
  }

  throw exportError(
    identity,
    `root must be a boolean or a plain object, got ${describeValue(value)}`,
  );
}

/** `$schema` is optional, but when declared it must name the requested dialect. */
function assertDialectCompatible(root: JSONSchemaValue, identity: ExportIdentity): void {
  if (typeof root !== 'object') {
    return;
  }
  if (!Object.hasOwn(root, '$schema')) {
    return;
  }

  const declared = root.$schema;

  if (typeof declared !== 'string') {
    throw exportError(identity, '$schema must be a string', '/$schema');
  }

  const normalized = declared.endsWith('#') ? declared.slice(0, -1) : declared;
  const expected = DIALECT_URIS[identity.target];

  if (!expected.includes(normalized)) {
    throw exportError(
      identity,
      `$schema "${declared}" is not compatible with target "${identity.target}"`,
      '/$schema',
    );
  }
}

function callConverter(
  schema: StandardSchemaV1,
  identity: ExportIdentity,
  converter: JSONSchemaConverter,
): unknown {
  let result: unknown;

  try {
    result = converter(schema, {
      id: identity.id,
      io: identity.io,
      target: identity.target,
      vendor: schema['~standard'].vendor,
    });
  } catch (error) {
    throw exportError(identity, 'jsonSchema converter threw', '', error);
  }

  if (isThenable(result)) {
    throw exportError(
      identity,
      'jsonSchema converter returned a thenable; strict export is synchronous',
    );
  }

  return result;
}

function callStandardExporter(
  schema: StandardSchemaV1 & StandardJSONSchemaV1,
  identity: ExportIdentity,
): unknown {
  let result: unknown;

  try {
    result = schema['~standard'].jsonSchema[identity.io]({ target: identity.target });
  } catch (error) {
    throw exportError(identity, `"~standard.jsonSchema.${identity.io}" threw`, '', error);
  }

  if (isThenable(result)) {
    throw exportError(
      identity,
      `"~standard.jsonSchema.${identity.io}" returned a thenable; strict export is synchronous`,
    );
  }

  return result;
}

function resolveExportValue(
  schema: StandardSchemaV1,
  identity: ExportIdentity,
  converter?: JSONSchemaConverter,
): unknown {
  if (converter !== undefined) {
    return callConverter(schema, identity, converter);
  }
  if (isStandardJSONSchema(schema)) {
    return callStandardExporter(schema, identity);
  }

  throw exportError(
    identity,
    `no directional JSON Schema export capability for vendor "${schema['~standard'].vendor}" - pass a "jsonSchema" converter to SchemaRegistry or register a schema implementing "~standard.jsonSchema"`,
  );
}

/** Validates runtime options; types already encode this, but strict export is a public entry. */
function assertExportOptions(options: unknown): asserts options is JSONSchemaExportOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }

  const { io, target } = options as Record<string, unknown>;

  if (io !== 'input' && io !== 'output') {
    throw new TypeError('options.io must be "input" or "output"');
  }
  if (target !== 'draft-2020-12') {
    throw new TypeError('options.target must be "draft-2020-12"');
  }
}

function cloneJSONSchema(value: JSONSchemaValue): JSONSchemaValue {
  return structuredClone<JSONSchemaValue>(value);
}

/**
 * exportJSONSchema - Strict, directional JSON Schema export of one registered schema.
 *
 * Resolution order: (1) the explicit `jsonSchema` converter, when configured; (2) the schema's own
 * Standard JSON Schema `~standard.jsonSchema.input/output`; (3) a `JSONSchemaExportError` naming
 * the id, direction, target and vendor. There is no fallback to the legacy converter or the
 * TypeBox pass-through: those cannot prove direction, and guessing one is exactly the failure mode
 * this path exists to prevent.
 *
 * @param {StandardSchemaV1} schema - Registered Standard Schema.
 * @param {StrictExportOptions} options - `{ id, io, target, converter?, cache? }`.
 *
 * @returns {JSONSchemaValue} A fresh deep copy of the canonical result.
 * @throws {TypeError} Invalid `options` (wrong shape, unsupported io/target).
 * @throws {JSONSchemaExportError} Unconvertible, asynchronous, non-JSON or wrong-dialect output.
 */
function exportJSONSchema(schema: StandardSchemaV1, options: StrictExportOptions): JSONSchemaValue {
  assertExportOptions(options);

  const identity: ExportIdentity = { id: options.id, io: options.io, target: options.target };
  const cacheKey = `${identity.id}\u0000${identity.io}\u0000${identity.target}`;

  const cached = options.cache?.get(cacheKey);

  if (cached !== undefined) {
    return cloneJSONSchema(cached);
  }

  const value = resolveExportValue(schema, identity, options.converter);

  assertRootShape(value, identity);
  assertJSONSafe(value, identity, '', new WeakSet());
  assertDialectCompatible(value, identity);

  const snapshot = cloneJSONSchema(value);

  options.cache?.set(cacheKey, snapshot);

  return cloneJSONSchema(snapshot);
}

export default exportJSONSchema;

export type {
  JSONSchemaConverter,
  JSONSchemaConverterContext,
  JSONSchemaExportOptions,
  JSONSchemaIO,
  JSONSchemaObject,
  JSONSchemaTarget,
  JSONSchemaValue,
  StrictExportOptions,
};
export { exportJSONSchema, JSONSchemaExportError };
