import { DataError } from '../../errors.js';
import type { FieldMeta, PortableRow, PortableValue } from '../../internal/ports.js';

function encodeValue(field: FieldMeta, value: PortableValue): unknown {
  if (value === null) return null;
  if (field.isArray) return value;
  if (field.base === 'json') return JSON.stringify(value);
  return value;
}

function decodeValue(field: FieldMeta, value: unknown): PortableValue {
  if (value === null) {
    if (field.nullable) return null;
    throw new DataError('invalid_data', `stored value for "${field.name}" is invalid`, {
      cause: new TypeError('null is not allowed'),
    });
  }
  if (field.isArray || field.base === 'string') {
    if (field.isArray && !Array.isArray(value))
      throw new DataError('invalid_data', 'invalid stored array');
    return value as PortableValue;
  }
  // pg already decodes jsonb. A returned string is a JSON string value, not JSON text to parse.
  if (field.base === 'json') return value as PortableValue;
  if (field.base === 'number' && (typeof value !== 'number' || !Number.isFinite(value)))
    throw new DataError('invalid_data', 'invalid stored number');
  if (field.base === 'boolean' && typeof value !== 'boolean')
    throw new DataError('invalid_data', 'invalid stored boolean');
  return value as PortableValue;
}

function decodeRow(
  fields: Readonly<Record<string, FieldMeta>>,
  row: Record<string, unknown>,
): PortableRow {
  return Object.freeze(
    Object.fromEntries(
      Object.values(fields).map((field) => [field.name, decodeValue(field, row[field.name])]),
    ),
  ) as PortableRow;
}

export { decodeRow, encodeValue };
