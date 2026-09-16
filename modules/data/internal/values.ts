import { DataError } from '../errors.js';
import { SYSTEM_FIELD_NAMES } from '../types.js';
import type {
  FieldMeta,
  JsonValue,
  NormalizedModelDefinition,
  PortableUserPatch,
  PortableValue,
} from './ports.js';

const SYSTEM_FIELDS = new Set<string>(SYSTEM_FIELD_NAMES);

// `cause` is always a `TypeError` describing the field path that failed, never the raw business
// value itself (which may be arbitrarily large or contain a circular reference) - aligned with
// `internal/query.ts`'s `invalid()`.
function invalid(message: string): never {
  throw new DataError('invalid_data', message, { cause: new TypeError(message) });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Walks the JSON value index-by-index (never `Array.prototype.map`, which silently skips holes)
// so a sparse array - e.g. `[, 'x']` - is rejected instead of the hole becoming `null`, and tags
// every message with the JSON path (`field "meta".items[2]`) that failed.
function normalizeJson(value: unknown, path: string, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (ancestors.has(value)) invalid(`${path} contains a circular reference`);
    ancestors.add(value);
    const result: JsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) invalid(`${path}[${index}] is a sparse array hole`);
      result.push(normalizeJson(value[index], `${path}[${index}]`, ancestors));
    }
    ancestors.delete(value);
    return result;
  }
  if (isRecord(value)) {
    if (ancestors.has(value)) invalid(`${path} contains a circular reference`);
    ancestors.add(value);
    const result = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        normalizeJson(item, `${path}.${key}`, ancestors),
      ]),
    );
    ancestors.delete(value);
    return result;
  }
  invalid(`${path} contains a non-JSON value`);
}

// Walks index-by-index (never `Array.prototype.every`/`.map` alone, which silently skip holes) so
// a sparse string array - e.g. `[, 'x']` - is rejected instead of the hole becoming `undefined`.
function normalizeStringArray(meta: FieldMeta, value: unknown): readonly string[] {
  if (!Array.isArray(value)) invalid(`field "${meta.name}" expects a string array`);
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index))
      invalid(`field "${meta.name}"[${index}] is a sparse array hole`);
  }
  if (!value.every((item) => typeof item === 'string'))
    invalid(`field "${meta.name}" expects a string array`);
  return [...value];
}

function normalizeValue(meta: FieldMeta, value: unknown): PortableValue {
  if (value === null) {
    if (meta.nullable) return value;
    invalid(`field "${meta.name}" is not nullable`);
  }
  if (meta.isArray) return normalizeStringArray(meta, value);
  if (meta.base === 'json') return normalizeJson(value, `field "${meta.name}"`, new Set());
  if (meta.base === 'string' && typeof value === 'string') return value;
  if (meta.base === 'boolean' && typeof value === 'boolean') return value;
  if (meta.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  invalid(`field "${meta.name}" expects ${meta.base}`);
}

function normalizeUserValues(
  definition: NormalizedModelDefinition,
  input: unknown,
  requireAll: boolean,
): PortableUserPatch {
  if (!isRecord(input)) invalid('model input must be a plain object');
  const entries: Array<readonly [string, PortableValue]> = [];
  for (const [name, value] of Object.entries(input)) {
    if (SYSTEM_FIELDS.has(name)) invalid(`system field "${name}" cannot be supplied`);
    if (!Object.hasOwn(definition.fields, name)) invalid(`unknown field "${name}"`);
    if (value === undefined) invalid(`field "${name}" cannot be undefined`);
    entries.push([name, normalizeValue(definition.fields[name], value)]);
  }
  if (requireAll) {
    for (const field of Object.values(definition.fields)) {
      if (!SYSTEM_FIELDS.has(field.name) && !Object.hasOwn(input, field.name)) {
        invalid(`missing required field "${field.name}"`);
      }
    }
  } else if (entries.length === 0) {
    invalid('update patch must contain at least one field');
  }
  return Object.freeze(Object.fromEntries(entries));
}

export { normalizeUserValues };
