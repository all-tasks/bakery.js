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

function invalid(message: string, cause: unknown): never {
  throw new DataError('invalid_data', message, { cause });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeJson(value: unknown, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (ancestors.has(value)) invalid('JSON field contains a circular reference', value);
    ancestors.add(value);
    const result = value.map((item) => normalizeJson(item, ancestors));
    ancestors.delete(value);
    return result;
  }
  if (isRecord(value)) {
    if (ancestors.has(value)) invalid('JSON field contains a circular reference', value);
    ancestors.add(value);
    const result = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeJson(item, ancestors)]),
    );
    ancestors.delete(value);
    return result;
  }
  invalid('JSON field contains a non-JSON value', value);
}

function normalizeValue(meta: FieldMeta, value: unknown): PortableValue {
  if (value === null) {
    if (meta.nullable) return value;
    invalid(`field "${meta.name}" is not nullable`, value);
  }
  if (meta.isArray) {
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return [...value];
    invalid(`field "${meta.name}" expects a string array`, value);
  }
  if (meta.base === 'json') return normalizeJson(value, new Set());
  if (meta.base === 'string' && typeof value === 'string') return value;
  if (meta.base === 'boolean' && typeof value === 'boolean') return value;
  if (meta.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  invalid(`field "${meta.name}" expects ${meta.base}`, value);
}

function normalizeUserValues(
  definition: NormalizedModelDefinition,
  input: unknown,
  requireAll: boolean,
): PortableUserPatch {
  if (!isRecord(input)) invalid('model input must be a plain object', input);
  const entries: Array<readonly [string, PortableValue]> = [];
  for (const [name, value] of Object.entries(input)) {
    if (SYSTEM_FIELDS.has(name)) invalid(`system field "${name}" cannot be supplied`, value);
    if (!Object.hasOwn(definition.fields, name)) invalid(`unknown field "${name}"`, value);
    if (value === undefined) invalid(`field "${name}" cannot be undefined`, value);
    entries.push([name, normalizeValue(definition.fields[name], value)]);
  }
  if (requireAll) {
    for (const field of Object.values(definition.fields)) {
      if (!SYSTEM_FIELDS.has(field.name) && !Object.hasOwn(input, field.name)) {
        invalid(`missing required field "${field.name}"`, input);
      }
    }
  } else if (entries.length === 0) {
    invalid('update patch must contain at least one field', input);
  }
  return Object.freeze(Object.fromEntries(entries));
}

export { normalizeUserValues };
