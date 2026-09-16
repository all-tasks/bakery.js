import type { SQLQueryBindings } from 'bun:sqlite';
import { DataError } from '../../errors.js';
import type { FieldMeta, JsonValue, PortableRow, PortableValue } from '../../internal/ports.js';

function invalid(field: string, cause: unknown): DataError {
  return new DataError('invalid_data', `stored value for "${field}" is invalid`, { cause });
}

function isJson(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return true;
  if (Array.isArray(value)) return value.every(isJson);
  if (typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) && Object.values(value).every(isJson)
  );
}

function encodeValue(field: FieldMeta, value: PortableValue): SQLQueryBindings {
  if (value === null) return null;
  if (field.isArray) {
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return JSON.stringify(value);
    }
    throw invalid(field.name, new TypeError('expected string array'));
  }
  if (field.base === 'json') {
    if (isJson(value)) return JSON.stringify(value);
    throw invalid(field.name, new TypeError('expected JSON value'));
  }
  if (field.base === 'boolean' && typeof value === 'boolean') return value ? 1 : 0;
  if (field.base === 'string' && typeof value === 'string') return value;
  if (field.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  throw invalid(field.name, new TypeError(`expected ${field.base}`));
}

function decodeText(field: FieldMeta, value: unknown): PortableValue {
  if (field.isArray) {
    if (typeof value !== 'string') throw invalid(field.name, new TypeError('expected JSON text'));
    try {
      const parsed: unknown = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
        throw new TypeError('expected string array');
      return parsed;
    } catch (error) {
      throw invalid(field.name, error);
    }
  }
  if (field.base === 'json') {
    if (typeof value !== 'string') throw invalid(field.name, new TypeError('expected JSON text'));
    try {
      const parsed: unknown = JSON.parse(value);
      if (!isJson(parsed)) throw new TypeError('expected JSON value');
      return parsed;
    } catch (error) {
      throw invalid(field.name, error);
    }
  }
  throw invalid(field.name, new TypeError('expected text field'));
}

function decodeScalar(field: FieldMeta, value: unknown): PortableValue {
  if (field.base === 'boolean') {
    if (value === 0) return false;
    if (value === 1) return true;
    throw invalid(field.name, new TypeError('expected 0 or 1'));
  }
  if (field.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  if (field.base === 'string' && typeof value === 'string') return value;
  throw invalid(field.name, new TypeError(`expected ${field.base}`));
}

function decodeValue(field: FieldMeta, value: unknown): PortableValue {
  if (value === null) {
    if (field.nullable) return null;
    throw invalid(field.name, new TypeError('null is not allowed'));
  }
  return field.isArray || field.base === 'json'
    ? decodeText(field, value)
    : decodeScalar(field, value);
}

function decodeRow(
  fields: Readonly<Record<string, FieldMeta>>,
  row: Record<string, unknown>,
): PortableRow {
  return Object.freeze(
    Object.fromEntries(
      Object.values(fields).map((field) => [field.name, decodeValue(field, row[field.name])]),
    ),
  );
}

export { decodeRow, encodeValue };
