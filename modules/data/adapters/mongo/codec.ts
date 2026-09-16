// Portable value <-> BSON document codec for the MongoDB adapter. Unlike the SQL adapters, BSON
// natively stores every portable scalar, string array, and JSON value with no serialization step -
// there is no text/jsonb round trip to get wrong here (see the PostgreSQL adapter's own codec for
// the SQL-side contrast). The one structural translation this file owns is the system
// `id` field: `internal/declaration.ts` treats it as an ordinary string field, but this adapter
// stores it as MongoDB's own `_id` (see `columnName()`), which is where the driver's built-in
// uniqueness guarantee comes from - there is no separate declared index needed for it.
//
// BSON can represent values no portable `PortableValue` can - `Date`, `Infinity`/`NaN`, BSON
// `undefined`, `ObjectId`, `Decimal128`, `Binary`, and more - because BSON is a strictly larger
// value space than the JSON-shaped SQL `jsonb`/`json` columns the other two adapters decode from.
// Decoding therefore validates rather than casts: a `json` field's stored value must recursively be
// a legal `JsonValue` (`isPortableJsonValue()`), and a `number` field's stored value must be
// finite - anything else is `invalid_data`, never silently widened past the portable contract.

import { DataError } from '../../errors.js';
import type { FieldMeta, PortableRow, PortableValue } from '../../internal/ports.js';

/** Maps a declared field name to the BSON document key it is actually stored under. Only `id` is
 *  translated (to `_id`); every other field keeps its declared name verbatim. */
function columnName(name: string): string {
  return name === 'id' ? '_id' : name;
}

/** BSON already represents every portable value natively - passed through unchanged. */
function encodeValue(_field: FieldMeta, value: PortableValue): unknown {
  return value;
}

function invalidStored(field: FieldMeta): never {
  throw new DataError('invalid_data', `stored value for "${field.name}" is invalid`, {
    cause: new TypeError(`unexpected stored BSON value for "${field.name}"`),
  });
}

// Recursively validates that a BSON-decoded value is a legal `JsonValue` - the same shape
// `internal/values.ts`'s `normalizeJson()` enforces on the way in, checked again on the way out
// because BSON can hold values no portable JSON value can (`Date`, `Infinity`/`NaN`, BSON
// `undefined`, driver-native types such as `ObjectId`/`Decimal128`/`Binary`, ...). Every one of
// those has a prototype other than `Object.prototype`/`null` or fails the finite-number check
// below, so none of them silently pass as a plain object or a valid JSON number.
function isPortableJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPortableJsonValue);
  if (typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value as Record<string, unknown>).every(isPortableJsonValue);
}

function decodeScalar(field: FieldMeta, value: unknown): PortableValue {
  if (field.base === 'json') {
    if (!isPortableJsonValue(value)) invalidStored(field);
    return value as PortableValue;
  }
  if (field.base === 'string' && typeof value === 'string') return value;
  if (field.base === 'boolean' && typeof value === 'boolean') return value;
  if (field.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  return invalidStored(field);
}

function decodeValue(field: FieldMeta, value: unknown): PortableValue {
  if (value === null || value === undefined) {
    if (field.nullable) return null;
    invalidStored(field);
  }
  if (field.isArray) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      invalidStored(field);
    }
    return Object.freeze([...value]) as PortableValue;
  }
  return decodeScalar(field, value);
}

function decodeRow(
  fields: Readonly<Record<string, FieldMeta>>,
  document: Record<string, unknown>,
): PortableRow {
  return Object.freeze(
    Object.fromEntries(
      Object.values(fields).map((field) => [
        field.name,
        decodeValue(field, document[columnName(field.name)]),
      ]),
    ),
  ) as PortableRow;
}

export { columnName, decodeRow, decodeValue, encodeValue };
