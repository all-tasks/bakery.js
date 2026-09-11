// Pure, zero-I/O model declaration validation: turns a raw model declaration into a frozen,
// normalized `NormalizedModelDefinition` (see ./ports.ts). No driver dependency, no import of the
// old `modules/data/**` implementation - this is the first seam of the new data-next architecture
// (docs.local/agent-session-data-architecture/internal-architecture-draft.md).

import type { IndexDefinition, ScalarBaseType } from '../types.js';
import { SYSTEM_FIELD_NAMES } from '../types.js';
import type { FieldMeta, NormalizedModelDefinition } from './ports.js';

/** Raw input to `declareModel()` - the object shape an application passes to `data.model(name, ..)`
 *  (see docs/superpowers/specs/2026-09-11-data-external-api-design.md, §Models). Not part of the
 *  public barrel: only the normalized `NormalizedModelDefinition` it produces is a (non-public,
 *  see ./ports.ts) internal type. */
interface ModelDeclarationInput {
  readonly fields: unknown;
  readonly storage?: unknown;
  readonly indexes?: unknown;
}

const SCALAR_BASE_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'json']);

// A model/storage/field name becomes a bare identifier in every adapter's DDL and driver calls
// (see the internal architecture draft's adapter layout). Same strictness up front, before any
// adapter exists, so a future adapter never has to re-derive this rule under time pressure.
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const MODEL_DECLARATION_KEYS: ReadonlySet<string> = new Set(['fields', 'storage', 'indexes']);
const INDEX_DECLARATION_KEYS: ReadonlySet<string> = new Set(['fields', 'unique']);

const SYSTEM_FIELD_META: Readonly<Record<string, FieldMeta>> = Object.freeze({
  id: Object.freeze({ name: 'id', base: 'string', nullable: false, isArray: false }),
  revision: Object.freeze({ name: 'revision', base: 'number', nullable: false, isArray: false }),
  createdAt: Object.freeze({ name: 'createdAt', base: 'number', nullable: false, isArray: false }),
  updatedAt: Object.freeze({ name: 'updatedAt', base: 'number', nullable: false, isArray: false }),
});

// Case-fold lookup for system-field-name collisions. The most permissive target backend (SQLite)
// treats column names as case-insensitive - `CREATE TABLE t ("id" TEXT, "ID" TEXT)` fails with
// "duplicate column name: ID" - so an exact-match check alone lets a declaration pass here only to
// explode inside an adapter. ASCII case-fold at declaration time instead, and name the colliding
// system field in the error so the fix is obvious.
const SYSTEM_FIELD_NAME_BY_LOWER: ReadonlyMap<string, string> = new Map(
  SYSTEM_FIELD_NAMES.map((name) => [name.toLowerCase(), name]),
);

function assertValidIdentifier(name: string, label: string): void {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new TypeError(
      `${label} "${name}" is not a valid identifier (must match ${IDENTIFIER_PATTERN})`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError(
        `${label} has unknown option "${key}" (allowed: ${[...allowed].join(', ')})`,
      );
    }
  }
}

function isScalarBaseType(value: unknown): value is ScalarBaseType {
  return typeof value === 'string' && SCALAR_BASE_TYPES.has(value);
}

function parseFieldType(name: string, raw: unknown): FieldMeta {
  if (Array.isArray(raw)) {
    if (raw.length !== 1 || raw[0] !== 'string') {
      throw new TypeError(`field "${name}": array fields must be declared as ['string']`);
    }
    return Object.freeze({ name, base: 'string', nullable: false, isArray: true });
  }

  if (typeof raw !== 'string') {
    throw new TypeError(`field "${name}": invalid field type`);
  }

  const nullable = raw.endsWith('?');
  const base = nullable ? raw.slice(0, -1) : raw;

  if (!isScalarBaseType(base)) {
    throw new TypeError(
      `field "${name}": type must be one of 'string' | 'number' | 'boolean' | 'json' | ` +
        `['string'] (optionally suffixed with '?'), got "${raw}"`,
    );
  }

  return Object.freeze({ name, base, nullable, isArray: false });
}

/** Builds frozen field metadata for the four system fields plus every declared field, rejecting a
 *  redeclared/renamed system field (including ASCII case-insensitive variants) and any
 *  structurally invalid field up front. Uses `Object.fromEntries()` rather than `meta[name] = ...`
 *  bracket assignment on a plain object: a user field literally named `__proto__` (e.g. from
 *  `JSON.parse('{"__proto__":"string"}')`, which creates it as a genuine own property) would
 *  otherwise hit `Object.prototype`'s `__proto__` setter instead of becoming an own property,
 *  silently vanishing from the result. `Object.fromEntries()` defines properties directly and is
 *  not subject to that trap. */
function buildFieldsMeta(fields: unknown): Readonly<Record<string, FieldMeta>> {
  if (!isPlainObject(fields)) {
    throw new TypeError('fields must be an object');
  }

  const userEntries: Array<readonly [string, FieldMeta]> = [];

  for (const [name, raw] of Object.entries(fields)) {
    if (!name) {
      throw new TypeError('field name must be a non-empty string');
    }
    const systemCollision = SYSTEM_FIELD_NAME_BY_LOWER.get(name.toLowerCase());
    if (systemCollision) {
      throw new TypeError(
        `field "${name}" collides with system field "${systemCollision}" (case-insensitive; ` +
          `system fields are ${SYSTEM_FIELD_NAMES.join('/')}) and cannot be redeclared, renamed, ` +
          'or disabled',
      );
    }
    assertValidIdentifier(name, 'field name');
    userEntries.push([name, parseFieldType(name, raw)]);
  }

  return Object.freeze(Object.fromEntries([...Object.entries(SYSTEM_FIELD_META), ...userEntries]));
}

function validateIndexes(
  indexes: unknown,
  fieldNames: ReadonlySet<string>,
): readonly IndexDefinition[] {
  if (indexes === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(indexes)) {
    throw new TypeError('indexes must be an array');
  }

  return Object.freeze(
    indexes.map((index, position) => {
      if (!isPlainObject(index) || !Array.isArray(index.fields) || index.fields.length === 0) {
        throw new TypeError(`indexes[${position}] must be { fields: string[], unique?: boolean }`);
      }
      assertNoUnknownKeys(index, INDEX_DECLARATION_KEYS, `indexes[${position}]`);
      const fields = Object.freeze(
        index.fields.map((field) => {
          if (typeof field !== 'string' || !fieldNames.has(field)) {
            throw new TypeError(`indexes[${position}] references unknown field "${String(field)}"`);
          }
          return field;
        }),
      );
      if (index.unique !== undefined && typeof index.unique !== 'boolean') {
        throw new TypeError(`indexes[${position}].unique must be a boolean`);
      }
      return Object.freeze({ fields, unique: index.unique === true });
    }),
  );
}

function resolveStorage(name: string, storage: unknown): string {
  if (storage === undefined) {
    return name;
  }
  if (typeof storage !== 'string' || !storage) {
    throw new TypeError('storage must be a non-empty string');
  }
  assertValidIdentifier(storage, 'storage');
  return storage;
}

/** Validates and normalizes a raw model declaration into a frozen `NormalizedModelDefinition`.
 *  Pure and synchronous: no I/O, no driver dependency. Throws `TypeError` describing the first
 *  problem found. */
function declareModel(name: string, input: ModelDeclarationInput): NormalizedModelDefinition {
  if (typeof name !== 'string' || !name) {
    throw new TypeError('model name must be a non-empty string');
  }
  assertValidIdentifier(name, 'model name');
  if (!isPlainObject(input)) {
    throw new TypeError('model definition must be an object');
  }
  assertNoUnknownKeys(input, MODEL_DECLARATION_KEYS, 'model definition');

  const fields = buildFieldsMeta(input.fields);
  const storage = resolveStorage(name, input.storage);
  const indexes = validateIndexes(input.indexes, new Set(Object.keys(fields)));

  return Object.freeze({ name, storage, fields, indexes });
}

export type { ModelDeclarationInput };
export { declareModel };
