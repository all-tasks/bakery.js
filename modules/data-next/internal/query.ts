import { DataError } from '../errors.js';
import type {
  FieldMeta,
  JsonValue,
  NormalizedModelDefinition,
  PortableValue,
  ResolvedQuery,
  WhereClause,
  WhereCondition,
} from './ports.js';

function invalid(cause: unknown): never {
  throw new DataError('invalid_data', 'query is invalid', { cause });
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return isJsonObject(value) && Object.values(value).every(isJson);
}

function validateValue(meta: FieldMeta, value: unknown): asserts value is PortableValue {
  if (value === null) {
    if (meta.nullable) return;
    invalid(new TypeError(`field "${meta.name}" is not nullable`));
  }
  if (meta.isArray) {
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return;
    invalid(new TypeError(`field "${meta.name}" expects a string array`));
  }
  if (meta.base === 'json' && isJson(value)) return;
  if (meta.base === 'string' && typeof value === 'string') return;
  if (meta.base === 'boolean' && typeof value === 'boolean') return;
  if (meta.base === 'number' && typeof value === 'number' && Number.isFinite(value)) return;
  invalid(new TypeError(`field "${meta.name}" expects ${meta.base}`));
}

function metaFor(definition: NormalizedModelDefinition, name: string): FieldMeta {
  if (!Object.hasOwn(definition.fields, name))
    invalid(new TypeError(`unknown query field "${name}"`));
  const meta = definition.fields[name];
  return meta;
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
  if (keys.length !== 1) invalid(new TypeError(`field "${meta.name}" has an invalid operator`));
  const [operator] = keys;
  const operand = value[operator];
  if (operator === 'in') {
    if (!Array.isArray(operand))
      invalid(new TypeError(`field "${meta.name}" requires an in array`));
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
  invalid(new TypeError(`field "${meta.name}" does not support operator "${operator}"`));
}

function resolveWhere(definition: NormalizedModelDefinition, where: unknown): WhereClause {
  if (!isObject(where)) invalid(new TypeError('where must be an object'));
  return Object.freeze(
    Object.entries(where).map(([name, value]) =>
      resolveCondition(metaFor(definition, name), value),
    ),
  );
}

function resolveOrderBy(definition: NormalizedModelDefinition, value: unknown) {
  if (!isObject(value)) invalid(new TypeError('orderBy must be an object'));
  return Object.freeze(
    Object.entries(value).map(([field, direction]) => {
      metaFor(definition, field);
      if (direction !== 'asc' && direction !== 'desc')
        invalid(new TypeError('order direction must be asc or desc'));
      return Object.freeze({ field, direction });
    }),
  );
}

function resolveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    invalid(new TypeError(`${label} must be a non-negative integer`));
  return value;
}

function resolveQuery(definition: NormalizedModelDefinition, query: unknown): ResolvedQuery {
  if (!isObject(query)) invalid(new TypeError('query must be an object'));
  for (const key of Object.keys(query)) {
    if (!['where', 'orderBy', 'limit', 'offset'].includes(key))
      invalid(new TypeError(`unknown query option "${key}"`));
  }
  const result: {
    where?: WhereClause;
    orderBy?: ResolvedQuery['orderBy'];
    limit?: number;
    offset?: number;
  } = {};
  if (query.where !== undefined) result.where = resolveWhere(definition, query.where);
  if (query.orderBy !== undefined) result.orderBy = resolveOrderBy(definition, query.orderBy);
  if (query.limit !== undefined) result.limit = resolveInteger(query.limit, 'limit');
  if (query.offset !== undefined) result.offset = resolveInteger(query.offset, 'offset');
  return Object.freeze(result);
}

export { resolveQuery, resolveWhere };
