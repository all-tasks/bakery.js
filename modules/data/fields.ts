// Field declaration parsing + value validation - shared by Model.ts (create/patch payloads) and
// query.ts (where/orderBy). Kept dialect-agnostic: this file never touches SQL.

import type { FieldMeta, FieldsDef, FieldType, ScalarBaseType } from './types.js';
import { AUTO_FIELD_NAMES } from './types.js';

const SCALAR_BASE_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'json']);

const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(AUTO_FIELD_NAMES);

// A field name becomes a bare (double-quoted) SQL identifier verbatim in dialects/sqlite.ts
// (column names, index definitions). Without this check, a field name such as
// `x" TEXT); CREATE TABLE injected(z TEXT); --` closes the quoted identifier early and injects
// arbitrary DDL into `CREATE TABLE`/`CREATE INDEX` (confirmed reproducible without this check).
// Same strictness as Scope.ts's `TABLE_NAME_PATTERN` for table names.
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertValidIdentifier(name: string, label: string): void {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new TypeError(
      `${label} "${name}" is not a valid identifier (must match ${IDENTIFIER_PATTERN})`,
    );
  }
}

function parseFieldType(name: string, raw: FieldType): FieldMeta {
  if (Array.isArray(raw)) {
    if (raw.length !== 1 || raw[0] !== 'string') {
      throw new TypeError(`field "${name}": array fields must be declared as ['string']`);
    }
    return { name, base: 'string', nullable: false, isArray: true };
  }

  if (typeof raw !== 'string') {
    throw new TypeError(`field "${name}": invalid field type`);
  }

  const nullable = raw.endsWith('?');
  const base = nullable ? raw.slice(0, -1) : raw;

  if (!SCALAR_BASE_TYPES.has(base)) {
    throw new TypeError(
      `field "${name}": type must be one of 'string' | 'number' | 'boolean' | 'json' | ['string'] (optionally suffixed with '?'), got "${raw}"`,
    );
  }

  return { name, base: base as ScalarBaseType, nullable, isArray: false };
}

/** Builds field metadata for every declared field plus the four auto fields, validating names and
 *  types up front (TypeError on the first problem). */
function buildFieldsMeta(fields: unknown): Map<string, FieldMeta> {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    throw new TypeError('fields must be an object');
  }

  const meta = new Map<string, FieldMeta>([
    ['id', { name: 'id', base: 'string', nullable: false, isArray: false }],
    ['revision', { name: 'revision', base: 'number', nullable: false, isArray: false }],
    ['createdAt', { name: 'createdAt', base: 'number', nullable: false, isArray: false }],
    ['updatedAt', { name: 'updatedAt', base: 'number', nullable: false, isArray: false }],
  ]);

  Object.entries(fields as FieldsDef).forEach(([name, raw]) => {
    if (!name) {
      throw new TypeError('field name must be a non-empty string');
    }
    if (RESERVED_FIELD_NAMES.has(name)) {
      throw new TypeError(
        `field "${name}" is reserved for the automatic id/revision/createdAt/updatedAt fields`,
      );
    }
    assertValidIdentifier(name, 'field name');
    meta.set(name, parseFieldType(name, raw));
  });

  return meta;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBoxedBigInt(value: object): boolean {
  // `Object(1n)` has typeof 'object' (not 'bigint') and zero own enumerable properties, so a plain
  // recursive walk over its properties finds nothing to object to and silently accepts it - it
  // then reaches `JSON.stringify` as an empty-looking object, which either throws late (native
  // "cannot serialize BigInt") or, on engines that don't special-case it, silently serializes to
  // `{}` (a walk that only inspects own enumerable properties never sees the internal
  // [[BigIntData]] slot). `Object.prototype.toString` is the reliable, realm-independent way to
  // identify that slot either way.
  return Object.prototype.toString.call(value) === '[object BigInt]';
}

function isToJsonAccessor(key: string, entryValue: unknown): boolean {
  // The `toJSON` accessor itself is not user data - it is the very mechanism `resolveJsonValue`
  // just invoked to resolve its holder. A self-returning `toJSON(){ return this }` is legal and
  // accepted by the real `JSON.stringify` (which never re-invokes it and simply omits its own
  // function value like any other function-valued property); walking that same accessor here as
  // if it were an ordinary field would otherwise misreport it as an invalid function value. Every
  // other function-valued property is still rejected below.
  return key === 'toJSON' && typeof entryValue === 'function';
}

type JsonPrimitiveResult = { primitive: true; value: unknown } | { primitive: false };

function classifyJsonPrimitive(value: unknown, path: string): JsonPrimitiveResult {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { primitive: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `field "${path}" contains a non-finite number (NaN/Infinity), which is not valid JSON`,
      );
    }
    return { primitive: true, value };
  }
  if (typeof value !== 'object') {
    // 'undefined' | 'function' | 'symbol' | 'bigint' (primitive) here.
    throw new TypeError(
      `field "${path}" contains a value that cannot be represented in JSON (${typeof value})`,
    );
  }
  if (isBoxedBigInt(value)) {
    throw new TypeError(
      `field "${path}" contains a boxed BigInt, which cannot be represented in JSON`,
    );
  }
  return { primitive: false };
}

/** Validates a value destined for a 'json' field and returns its fully-resolved, storage-ready
 *  form in the same pass, calling any given object's `toJSON()` at most once - the resolved value
 *  is what the caller must actually write, not the original, so a stateful `toJSON` is never
 *  invoked a second time later by the dialect's own `JSON.stringify` call.
 *
 *  Still rejects everything the real `JSON.stringify` would silently lose or distort instead of
 *  throwing: `undefined`/functions/symbols/BigInt (dropped from objects, turned into `null` inside
 *  arrays), non-finite numbers (`NaN`/`Infinity` silently become JSON `null`), and circular
 *  references - by design, stricter than native here (see this module's create()/update() tests).
 *
 *  Cycle detection tracks the *current recursion path* (added on entry, removed in a `finally` on
 *  exit) over post-`toJSON` container values only - not the *pre-`toJSON`* object (which would
 *  misreport a legal `toJSON(){ return this }` as circular), and not an ever-growing "have we ever
 *  seen this object" set (which would misreport two independent, non-circular references to the
 *  same shared object - e.g. `{ left: shared, right: shared }`, which `JSON.stringify` serializes
 *  without complaint - as circular the second time they were visited). */
function resolveJsonValue(value: unknown, path: string, stack: Set<object> = new Set()): unknown {
  const outer = classifyJsonPrimitive(value, path);
  if (outer.primitive) {
    return outer.value;
  }

  const toJson = (value as { toJSON?: unknown }).toJSON;
  const resolved = typeof toJson === 'function' ? toJson.call(value) : value;

  const inner = classifyJsonPrimitive(resolved, path);
  if (inner.primitive) {
    return inner.value;
  }
  const container = resolved as object;

  if (stack.has(container)) {
    throw new TypeError(`field "${path}" contains a circular reference, which is not valid JSON`);
  }

  stack.add(container);
  try {
    if (Array.isArray(container)) {
      return container.map((item, index) => resolveJsonValue(item, `${path}[${index}]`, stack));
    }
    const out: Record<string, unknown> = {};
    Object.entries(container).forEach(([key, entryValue]) => {
      if (isToJsonAccessor(key, entryValue)) return;
      out[key] = resolveJsonValue(entryValue, `${path}.${key}`, stack);
    });
    return out;
  } finally {
    stack.delete(container);
  }
}

/** Validates a single field's value against its declared type and returns the value the caller
 *  must actually store - identical to `value` for every scalar/array field, but the *resolved*
 *  form (see `resolveJsonValue`) for a 'json' field, so callers never re-derive a JSON value from
 *  the original, unresolved input. `null` is only accepted for nullable fields. Throws TypeError
 *  describing the mismatch. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
function normalizeFieldValue(meta: FieldMeta, value: unknown, path: string): unknown {
  if (value === null) {
    if (!meta.nullable) {
      throw new TypeError(`field "${path}" is not nullable`);
    }
    return null;
  }

  if (meta.isArray) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw new TypeError(`field "${path}" must be an array of strings`);
    }
    return value;
  }

  if (meta.base === 'string' && typeof value !== 'string') {
    throw new TypeError(`field "${path}" must be a string`);
  }
  if (meta.base === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new TypeError(`field "${path}" must be a finite number`);
  }
  if (meta.base === 'boolean' && typeof value !== 'boolean') {
    throw new TypeError(`field "${path}" must be a boolean`);
  }
  if (meta.base === 'json') {
    const resolved = resolveJsonValue(value, path);
    // Belt-and-suspenders on top of the recursive walk above: calling the real `JSON.stringify`
    // here, synchronously, inside a function every create()/update()
    // path already calls before touching storage, means any edge case the hand-written walker
    // still misses throws *here* - as a synchronous TypeError - rather than surfacing later, async,
    // out of dialects/sqlite.ts's own `JSON.stringify` call during the actual write. `resolved` no
    // longer carries any custom `toJSON` methods, so this cannot invoke one a second time.
    try {
      JSON.stringify(resolved);
    } catch (cause) {
      throw new TypeError(`field "${path}" is not valid JSON: ${(cause as Error).message}`, {
        cause,
      });
    }
    return resolved;
  }
  return value;
}

export {
  assertValidIdentifier,
  buildFieldsMeta,
  IDENTIFIER_PATTERN,
  isPlainObject,
  normalizeFieldValue,
  parseFieldType,
  resolveJsonValue,
};
