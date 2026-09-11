// Pure, zero-I/O model declaration validation: turns a raw model declaration into a frozen,
// normalized `ModelDefinition` (see ../types.ts). No driver dependency, no import of the old
// `modules/data/**` implementation - this is the first seam of the new data-next architecture
// (docs.local/agent-session-data-architecture/internal-architecture-draft.md).

import type {
  FieldMeta,
  FieldsDef,
  FieldType,
  IndexDefinition,
  ModelDefinition,
} from '../types.js';
import { SYSTEM_FIELD_NAMES } from '../types.js';

/** Raw input to `declareModel()` - the object shape an application passes to `data.model(name, ..)`
 *  (see docs/superpowers/specs/2026-09-11-data-external-api-design.md, §Models). Not part of the
 *  public barrel: only the normalized `ModelDefinition` it produces is a public type. */
interface ModelDeclarationInput {
  readonly fields: unknown;
  readonly storage?: unknown;
  readonly indexes?: unknown;
}

const SCALAR_BASE_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'json']);
const SYSTEM_FIELD_NAME_SET: ReadonlySet<string> = new Set(SYSTEM_FIELD_NAMES);

// A model/storage/field name becomes a bare identifier in every adapter's DDL and driver calls
// (see the internal architecture draft's adapter layout). Same strictness up front, before any
// adapter exists, so a future adapter never has to re-derive this rule under time pressure.
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SYSTEM_FIELD_META: Readonly<Record<string, FieldMeta>> = Object.freeze({
  id: Object.freeze({ name: 'id', base: 'string', nullable: false, isArray: false }),
  revision: Object.freeze({ name: 'revision', base: 'number', nullable: false, isArray: false }),
  createdAt: Object.freeze({ name: 'createdAt', base: 'number', nullable: false, isArray: false }),
  updatedAt: Object.freeze({ name: 'updatedAt', base: 'number', nullable: false, isArray: false }),
});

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

function parseFieldType(name: string, raw: FieldType): FieldMeta {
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

  if (!SCALAR_BASE_TYPES.has(base)) {
    throw new TypeError(
      `field "${name}": type must be one of 'string' | 'number' | 'boolean' | 'json' | ` +
        `['string'] (optionally suffixed with '?'), got "${raw}"`,
    );
  }

  return Object.freeze({
    name,
    base: base as FieldMeta['base'],
    nullable,
    isArray: false,
  });
}

/** Builds frozen field metadata for the four system fields plus every declared field, rejecting
 *  a redeclared/renamed system field and any structurally invalid field up front. */
function buildFieldsMeta(fields: unknown): Readonly<Record<string, FieldMeta>> {
  if (!isPlainObject(fields)) {
    throw new TypeError('fields must be an object');
  }

  const meta: Record<string, FieldMeta> = { ...SYSTEM_FIELD_META };

  for (const [name, raw] of Object.entries(fields as FieldsDef)) {
    if (!name) {
      throw new TypeError('field name must be a non-empty string');
    }
    if (SYSTEM_FIELD_NAME_SET.has(name)) {
      throw new TypeError(
        `field "${name}" is a system field (${SYSTEM_FIELD_NAMES.join('/')}) and cannot be ` +
          'redeclared, renamed, or disabled',
      );
    }
    assertValidIdentifier(name, 'field name');
    meta[name] = parseFieldType(name, raw);
  }

  return Object.freeze(meta);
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

/** Validates and normalizes a raw model declaration into a frozen `ModelDefinition`. Pure and
 *  synchronous: no I/O, no driver dependency. Throws `TypeError` describing the first problem
 *  found. */
function declareModel(name: string, input: ModelDeclarationInput): ModelDefinition {
  if (typeof name !== 'string' || !name) {
    throw new TypeError('model name must be a non-empty string');
  }
  assertValidIdentifier(name, 'model name');
  if (!isPlainObject(input)) {
    throw new TypeError('model definition must be an object');
  }

  const fields = buildFieldsMeta(input.fields);
  const storage = resolveStorage(name, input.storage);
  const indexes = validateIndexes(input.indexes, new Set(Object.keys(fields)));

  return Object.freeze({ name, storage, fields, indexes });
}

export type { ModelDeclarationInput };
export { declareModel };
