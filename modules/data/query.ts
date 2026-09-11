// Resolves the public where/orderBy/limit/offset DSL (untyped user input) into the normalized
// shapes a Dialect understands, enforcing the field/shape whitelist from modules/data/README.md.

import { isPlainObject } from './fields.js';
import type { FieldMeta, OrderByEntry, WhereClause, WhereCondition } from './types.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function assertScalarWhereValue(
  meta: FieldMeta,
  value: unknown,
  field: string,
): asserts value is string | number | boolean {
  if (meta.base === 'string' && typeof value !== 'string') {
    throw new TypeError(`where.${field} must be a string`);
  }
  if (meta.base === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new TypeError(`where.${field} must be a finite number`);
  }
  if (meta.base === 'boolean' && typeof value !== 'boolean') {
    throw new TypeError(`where.${field} must be a boolean`);
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
function resolveFieldCondition(meta: FieldMeta, field: string, raw: unknown): WhereCondition {
  if (meta.isArray) {
    if (!isPlainObject(raw) || !('has' in raw) || Object.keys(raw).length !== 1) {
      throw new TypeError(`where.${field} must be shaped { has: value } (array field)`);
    }
    if (typeof raw.has !== 'string') {
      throw new TypeError(`where.${field}.has must be a string`);
    }
    return { kind: 'has', value: raw.has };
  }

  if (meta.base === 'json') {
    throw new TypeError(`where.${field}: json fields cannot be used as a filter`);
  }

  if (raw === null) {
    if (!meta.nullable) {
      throw new TypeError(`where.${field}: field is not nullable, cannot compare to null`);
    }
    return { kind: 'eq', value: null };
  }

  if (isPlainObject(raw)) {
    const keys = Object.keys(raw);
    if (keys.length !== 1) {
      throw new TypeError(`where.${field} must have exactly one operator`);
    }
    const [operator] = keys;

    if (operator === 'in') {
      const { in: values } = raw;
      if (!Array.isArray(values) || values.length === 0) {
        throw new TypeError(`where.${field}.in must be a non-empty array`);
      }
      const resolvedValues = values.map((value) => {
        assertScalarWhereValue(meta, value, field);
        return value;
      });
      return { kind: 'in', values: resolvedValues };
    }

    if (operator === 'startsWith') {
      if (meta.base !== 'string') {
        throw new TypeError(`where.${field}.startsWith requires a string field`);
      }
      if (typeof raw.startsWith !== 'string') {
        throw new TypeError(`where.${field}.startsWith must be a string`);
      }
      return { kind: 'startsWith', value: raw.startsWith };
    }

    throw new TypeError(`where.${field}: unsupported operator "${operator}"`);
  }

  assertScalarWhereValue(meta, raw, field);
  return { kind: 'eq', value: raw };
}

/** Validates `where` against the field whitelist (declared fields + auto fields) and translates
 *  it into the normalized `WhereClause` a Dialect consumes. `undefined`/omitted where = match
 *  everything. */
function resolveWhere(fieldsMeta: ReadonlyMap<string, FieldMeta>, where: unknown): WhereClause {
  if (where === undefined) {
    return {};
  }
  if (!isPlainObject(where)) {
    throw new TypeError('where must be an object');
  }

  // `Object.create(null)` rather than `{}`: a field literally named
  // `__proto__` is a syntactically valid identifier - nothing rejects declaring one - so
  // `where: { __proto__: value }` against such a field is legal input. `resolved['__proto__'] =
  // condition` on an ordinary object literal doesn't create an own property at all; it reassigns
  // the object's *prototype*, silently dropping that filter condition entirely. `compileWhere`
  // then sees zero conditions and builds no `WHERE` clause, turning a targeted find/update/delete
  // into one that matches (and can mutate/remove) every row. Same hazard already fixed at
  // Model.ts's `#prepareForCreate`/`dialects/sqlite.ts`'s `rowFromStorage`.
  const resolved: WhereClause = Object.create(null);

  Object.entries(where).forEach(([field, raw]) => {
    const meta = fieldsMeta.get(field);
    if (!meta) {
      throw new TypeError(`unknown where field "${field}"`);
    }
    resolved[field] = resolveFieldCondition(meta, field, raw);
  });

  return resolved;
}

/** Validates `orderBy` and defaults to `{ id: 'asc' }` when omitted. */
function resolveOrderBy(
  fieldsMeta: ReadonlyMap<string, FieldMeta>,
  orderBy: unknown,
): readonly OrderByEntry[] {
  if (orderBy === undefined) {
    return [{ field: 'id', direction: 'asc' }];
  }
  if (!isPlainObject(orderBy)) {
    throw new TypeError('orderBy must be an object');
  }

  const entries = Object.entries(orderBy);
  if (entries.length === 0) {
    throw new TypeError('orderBy must declare at least one field');
  }

  return entries.map(([field, direction]) => {
    const meta = fieldsMeta.get(field);
    if (!meta) {
      throw new TypeError(`unknown orderBy field "${field}"`);
    }
    if (meta.isArray || meta.base === 'json') {
      throw new TypeError(`orderBy.${field}: cannot order by array/json fields`);
    }
    if (direction !== 'asc' && direction !== 'desc') {
      throw new TypeError(`orderBy.${field} must be "asc" or "desc"`);
    }
    return { field, direction };
  });
}

function resolveLimit(limit: unknown): number {
  if (limit === undefined) {
    return DEFAULT_LIMIT;
  }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new TypeError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return limit;
}

function resolveOffset(offset: unknown): number {
  if (offset === undefined) {
    return 0;
  }
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw new TypeError('offset must be a non-negative integer');
  }
  return offset;
}

export { DEFAULT_LIMIT, MAX_LIMIT, resolveLimit, resolveOffset, resolveOrderBy, resolveWhere };
