import type {
  FieldMeta,
  JsonValue,
  NormalizedModelDefinition,
  PortableValue,
  ResolvedQuery,
  WhereClause,
  WhereCondition,
} from './ports.js';

const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 200;

// Query DSL mistakes - a malformed `where`/`orderBy`/`limit`/`offset` shape, an unknown field
// name, or a value that doesn't match a field's declared type - are the caller's own argument
// mistake, exactly like a malformed `id` or `patch`: the field metadata needed to judge them is
// already in memory, so there is no reason to make a caller await a Promise just to learn their
// query was malformed. `resolveQuery()`/`resolveWhere()` therefore throw synchronously, matching
// `Model.ts`'s command-envelope checks. Only the async I/O path (`internal/values.ts`, reached once
// a query/patch is already known-good) still raises `DataError`.
function invalid(message: string): never {
  throw new TypeError(message);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Excludes `Date`, `Map`, `Set`, and other class instances, not just arrays: their own enumerable
// keys (often none at all) make them silently behave like an empty `{}` once destructured with
// `Object.keys`/`Object.entries`, which would let a malformed query/where/orderBy shape slip past
// this synchronous gate and fail later as an async I/O error instead.
function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Walks index-by-index (never `Array.prototype.every`, which silently skips holes and would let
// e.g. `{ meta: [, 'x'] }` sail through as if the hole were valid JSON) so a sparse array in a
// query value is rejected the same way `internal/values.ts` rejects one on the write side.
function isDenseArray(value: readonly unknown[]): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return isDenseArray(value) && value.every(isJson);
  return isPlainObject(value) && Object.values(value).every(isJson);
}

function isStringArray(value: readonly unknown[]): boolean {
  return isDenseArray(value) && value.every((item) => typeof item === 'string');
}

function validateValue(meta: FieldMeta, value: unknown): asserts value is PortableValue {
  if (value === null) {
    if (meta.nullable) return;
    invalid(`field "${meta.name}" is not nullable`);
  }
  if (meta.isArray) {
    if (Array.isArray(value) && isStringArray(value)) return;
    invalid(`field "${meta.name}" expects a string array`);
  }
  if (meta.base === 'json' && isJson(value)) return;
  if (meta.base === 'string' && typeof value === 'string') return;
  if (meta.base === 'boolean' && typeof value === 'boolean') return;
  if (meta.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return;
  invalid(`field "${meta.name}" expects ${meta.base}`);
}

function metaFor(definition: NormalizedModelDefinition, name: string): FieldMeta {
  if (!Object.hasOwn(definition.fields, name)) invalid(`unknown query field "${name}"`);
  return definition.fields[name];
}

function resolveCondition(meta: FieldMeta, value: unknown): WhereCondition {
  if (value === null) {
    return { field: meta.name, op: 'is_null' };
  }
  if (!isObject(value)) {
    validateValue(meta, value);
    return { field: meta.name, op: 'eq', value };
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) invalid(`field "${meta.name}" has an invalid operator`);
  const [operator] = keys;
  const operand = value[operator];
  if (operator === 'in') {
    if (!Array.isArray(operand) || !isDenseArray(operand)) {
      invalid(`field "${meta.name}" requires an in array`);
    }
    for (const item of operand) {
      if (item !== null) validateValue(meta, item);
    }
    return { field: meta.name, op: 'in', values: operand };
  }
  if (operator === 'has' && meta.isArray && typeof operand === 'string') {
    return { field: meta.name, op: 'has', value: operand };
  }
  if (
    operator === 'startsWith' &&
    !meta.isArray &&
    meta.base === 'string' &&
    typeof operand === 'string'
  ) {
    return { field: meta.name, op: 'starts_with', value: operand };
  }
  invalid(`field "${meta.name}" does not support operator "${operator}"`);
}

function resolveWhere(definition: NormalizedModelDefinition, where: unknown): WhereClause {
  if (!isPlainObject(where)) invalid('where must be a plain object');
  return Object.freeze(
    Object.entries(where).map(([name, value]) =>
      resolveCondition(metaFor(definition, name), value),
    ),
  );
}

function resolveOrderBy(definition: NormalizedModelDefinition, value: unknown) {
  if (!isPlainObject(value)) invalid('orderBy must be a plain object');
  return Object.freeze(
    Object.entries(value).map(([field, direction]) => {
      metaFor(definition, field);
      if (direction !== 'asc' && direction !== 'desc')
        invalid('order direction must be asc or desc');
      return Object.freeze({ field, direction });
    }),
  );
}

function resolveLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_LIMIT ||
    value > MAX_LIMIT
  ) {
    invalid(`limit must be an integer between ${MIN_LIMIT} and ${MAX_LIMIT}`);
  }
  return value;
}

function resolveOffset(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    invalid('offset must be a non-negative integer');
  }
  return value;
}

function resolveQuery(definition: NormalizedModelDefinition, query: unknown): ResolvedQuery {
  if (!isPlainObject(query)) invalid('query must be a plain object');
  for (const key of Object.keys(query)) {
    if (!['where', 'orderBy', 'limit', 'offset'].includes(key))
      invalid(`unknown query option "${key}"`);
  }
  const result: {
    where?: WhereClause;
    orderBy?: ResolvedQuery['orderBy'];
    limit: number;
    offset?: number;
  } = { limit: resolveLimit(query.limit) };
  if (query.where !== undefined) result.where = resolveWhere(definition, query.where);
  if (query.orderBy !== undefined) result.orderBy = resolveOrderBy(definition, query.orderBy);
  const offset = resolveOffset(query.offset);
  if (offset !== undefined) result.offset = offset;
  return Object.freeze(result);
}

/** Resolves the `{ where }`-only query shape `Model#count`/`Model#exists` accept. Paging and
 *  ordering are rejected rather than ignored: `limit: 1` asks a different question than "how many
 *  rows match", and answering it silently would be a wrong answer, not a lenient one. An omitted
 *  `where` means every row. */
function resolveWhereOnly(definition: NormalizedModelDefinition, query: unknown): WhereClause {
  if (!isPlainObject(query)) invalid('query must be a plain object');
  for (const key of Object.keys(query)) {
    if (key !== 'where') invalid(`unknown query option "${key}"`);
  }
  if (query.where === undefined) return Object.freeze([]);
  return resolveWhere(definition, query.where);
}

export { resolveQuery, resolveWhere, resolveWhereOnly };
