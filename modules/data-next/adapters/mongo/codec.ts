// Portable value <-> BSON document codec for the MongoDB adapter. Unlike the SQL adapters, BSON
// natively stores every portable scalar, string array, and JSON value with no serialization step -
// there is no text/jsonb round trip to get wrong here (see modules/data-next/adapters/postgres/
// codec.ts for the SQL-side contrast). The one structural translation this file owns is the system
// `id` field: `internal/declaration.ts` treats it as an ordinary string field, but this adapter
// stores it as MongoDB's own `_id` (see `columnName()`), which is where the driver's built-in
// uniqueness guarantee comes from - there is no separate declared index needed for it.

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
  if (field.base === 'json') return value as PortableValue;
  if (field.base === 'string' && typeof value === 'string') return value;
  if (field.base === 'boolean' && typeof value === 'boolean') return value;
  if (field.base === 'number' && typeof value === 'number') return value;
  return invalidStored(field);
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
