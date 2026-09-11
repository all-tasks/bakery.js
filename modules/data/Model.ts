// Model - channel 1 (uniform CRUD) for one document-shaped model. Argument mistakes are rejected
// synchronously as TypeError (see modules/data/README.md's method table); everything that can only
// fail against a real database surfaces as DataError. Storage <-> domain value translation (json
// stringify/parse, boolean 0/1) lives in the Dialect - this file only ever sees domain-shaped rows.
//
// Every public method below is deliberately declared *without* `async` even though it returns a
// Promise: an `async function` converts even a synchronous `throw` at the top of its body into a
// rejected Promise, which violates the "argument errors throw synchronously" contract
// (`expect(() => model.findById(1)).toThrow(TypeError)` must work, not require `.rejects`). Each
// method does its own synchronous validation/resolution up front and then returns (without
// awaiting) a private `async` helper that does the actual dialect I/O.

import { DataError } from './errors.js';
import { isPlainObject, normalizeFieldValue } from './fields.js';
import { resolveLimit, resolveOffset, resolveOrderBy, resolveWhere } from './query.js';

import type {
  CountQuery,
  Dialect,
  DialectRow,
  FieldMeta,
  FieldsDef,
  FindManyQuery,
  FindOneQuery,
  ModelDef,
  ModelFields,
  ModelRow,
  ReadOnlyModel,
  ResolvedQuery,
  UpdateByIdOptions,
  UpdateResult,
  WhereClause,
  WhereQuery,
} from './types.js';
import { AUTO_FIELD_NAMES } from './types.js';

const AUTO_FIELD_SET: ReadonlySet<string> = new Set(AUTO_FIELD_NAMES);
const DEFAULT_ORDER = [{ field: 'id', direction: 'asc' as const }];

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

/** update()/delete() must not silently treat "no `where` key at all" as "match everything" - only
 *  an *explicit* `{ where: {} }` means that (without this check, `delete({})` would delete the
 *  whole table because `resolveWhere(undefined)` resolves to "no filter"). Read methods
 *  (findOne/findMany/count/exists) are unaffected - an omitted `where` there is intentionally
 *  "match everything". */
function assertHasWhere(query: Record<string, unknown>): void {
  if (!Object.hasOwn(query, 'where') || !isPlainObject(query.where)) {
    throw new TypeError(
      'query.where is required for write operations (pass { where: {} } to target every row)',
    );
  }
}

interface ModelDeps {
  readonly getDialect: () => Promise<Dialect>;
  readonly idGen: () => string;
  readonly nowFn: () => number;
}

/** Verifies a `DialectRow` against `fields` field-by-field (auto fields included), throwing
 *  `DataError('invalid_data')` on the first mismatch. This is the one place `ModelRow<F>`'s
 *  generic shape and a dynamically-read/assembled row meet.
 *
 *  Declared as a TypeScript *assertion function* (`asserts row is ModelRow<F>`) rather than a
 *  function that builds and returns a new object cast with `as`: an assertion function needs no
 *  cast at all - it either throws or returns `void`, and the type system narrows the *caller's*
 *  already-existing binding to `ModelRow<F>` from the point of the call onward purely from the
 *  function's declared signature. The narrowing reflects a real check (every property validated
 *  against its declared runtime type), not an unfounded assertion. Numbers additionally reject
 *  non-finite values and booleans reject non-boolean values here as a second line of defense -
 *  dialects/sqlite.ts's `fromStorageValue` already rejects both at the storage boundary, but a row
 *  assembled by `#prepareForCreate`/`#prepareForPatch` reaches this function too, before ever
 *  touching storage. */
function assertIsModelRow<F extends FieldsDef>(
  fields: ReadonlyMap<string, FieldMeta>,
  row: DialectRow,
  context: string,
): asserts row is ModelRow<F> {
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
  fields.forEach((meta, name) => {
    const value = row[name];

    if (value === null) {
      if (!meta.nullable) {
        throw new DataError('invalid_data', `${context}: field "${name}" is null but not nullable`);
      }
      return;
    }
    if (value === undefined) {
      throw new DataError('invalid_data', `${context}: field "${name}" is missing`);
    }
    if (meta.isArray) {
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
        throw new DataError(
          'invalid_data',
          `${context}: field "${name}" must be an array of strings`,
        );
      }
      return;
    }
    if (meta.base === 'string' && typeof value !== 'string') {
      throw new DataError('invalid_data', `${context}: field "${name}" must be a string`);
    }
    if (meta.base === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new DataError('invalid_data', `${context}: field "${name}" must be a finite number`);
    }
    if (meta.base === 'boolean' && typeof value !== 'boolean') {
      throw new DataError('invalid_data', `${context}: field "${name}" must be a boolean`);
    }
    // 'json' fields accept any already-JSON-decoded value here (object/array/string/number/
    // boolean) - there is no narrower runtime type to check beyond "present and not undefined".
  });
}

class Model<F extends FieldsDef> implements ReadOnlyModel<ModelRow<F>> {
  readonly #def: ModelDef;
  readonly #getDialect: () => Promise<Dialect>;
  readonly #idGen: () => string;
  readonly #nowFn: () => number;
  #ensured: Promise<Dialect> | undefined;

  constructor(def: ModelDef, deps: ModelDeps) {
    this.#def = def;
    this.#getDialect = deps.getDialect;
    this.#idGen = deps.idGen;
    this.#nowFn = deps.nowFn;
  }

  #toRow(row: DialectRow): ModelRow<F> {
    assertIsModelRow<F>(this.#def.fields, row, `${this.#def.scope}.${this.#def.name}`);
    return row;
  }

  async #ready(): Promise<Dialect> {
    const dialect = await this.#getDialect();
    if (!this.#ensured) {
      const ensuring: Promise<Dialect> = dialect.ensureModel(this.#def).then(
        () => dialect,
        (error: unknown) => {
          // Single-flight, but only for success: a rejection - e.g. ensureModel() rejected
          // because a transaction was in progress - must not be cached forever. Only clear the
          // field if it still points at *this* attempt: a concurrent
          // caller may already have installed a newer attempt by the time this one settles, and
          // clearing that newer one out from under it would defeat the single-flight guarantee.
          if (this.#ensured === ensuring) {
            this.#ensured = undefined;
          }
          throw error;
        },
      );
      this.#ensured = ensuring;
    }
    return this.#ensured;
  }

  #prepareForCreate(data: unknown): DialectRow {
    assertRecord(data, 'data');

    Object.keys(data).forEach((key) => {
      if (AUTO_FIELD_SET.has(key)) {
        throw new TypeError(`field "${key}" is framework-managed and cannot be set on create`);
      }
      if (!this.#def.fields.has(key)) {
        throw new TypeError(`unknown field "${key}"`);
      }
    });

    // `Object.create(null)` rather than `{}`: `field` comes from
    // declared model fields, and a field literally named `__proto__` is a syntactically valid
    // identifier - `row['__proto__'] = value` on an ordinary object literal reassigns the
    // object's prototype instead of creating an own property, silently corrupting the row.
    const row: DialectRow = Object.create(null);
    this.#def.fields.forEach((meta, field) => {
      if (AUTO_FIELD_SET.has(field)) {
        return;
      }
      if (Object.hasOwn(data, field)) {
        row[field] = normalizeFieldValue(meta, data[field], field);
      } else if (meta.nullable) {
        row[field] = null;
      } else {
        throw new TypeError(`field "${field}" is required`);
      }
    });

    row.id = this.#idGen();
    row.revision = 1;
    row.createdAt = this.#nowFn();
    row.updatedAt = row.createdAt;
    return row;
  }

  #prepareForPatch(patch: unknown): DialectRow {
    assertRecord(patch, 'patch');

    const row: DialectRow = Object.create(null); // see #prepareForCreate's comment above
    Object.entries(patch).forEach(([field, value]) => {
      if (value === undefined) {
        return; // undefined = "leave this field alone", not "set it to undefined"
      }
      if (AUTO_FIELD_SET.has(field)) {
        throw new TypeError(`patch.${field} is framework-managed and cannot be set directly`);
      }
      const meta = this.#def.fields.get(field);
      if (!meta) {
        throw new TypeError(`unknown field "${field}"`);
      }
      row[field] = normalizeFieldValue(meta, value, field);
    });

    row.updatedAt = this.#nowFn();
    return row;
  }

  findById(id: unknown): Promise<ModelRow<F> | null> {
    if (typeof id !== 'string' || !id) {
      throw new TypeError('id must be a non-empty string');
    }
    const where = resolveWhere(this.#def.fields, { id });
    return this.#selectOne(where);
  }

  findOne(query: FindOneQuery = {}): Promise<ModelRow<F> | null> {
    assertRecord(query, 'query');
    const where = resolveWhere(this.#def.fields, query.where);
    return this.#selectOne(where);
  }

  async #selectOne(where: WhereClause): Promise<ModelRow<F> | null> {
    const dialect = await this.#ready();
    const rows = await dialect.select(this.#def, {
      where,
      orderBy: DEFAULT_ORDER,
      limit: 1,
      offset: 0,
    });
    return rows.length ? this.#toRow(rows[0]) : null;
  }

  findMany(query: FindManyQuery = {}): Promise<ModelRow<F>[]> {
    assertRecord(query, 'query');
    const resolved: ResolvedQuery = {
      where: resolveWhere(this.#def.fields, query.where),
      orderBy: resolveOrderBy(this.#def.fields, query.orderBy),
      limit: resolveLimit(query.limit),
      offset: resolveOffset(query.offset),
    };
    return this.#selectMany(resolved);
  }

  async #selectMany(resolved: ResolvedQuery): Promise<ModelRow<F>[]> {
    const dialect = await this.#ready();
    const rows = await dialect.select(this.#def, resolved);
    return rows.map((row) => this.#toRow(row));
  }

  count(query: CountQuery = {}): Promise<number> {
    assertRecord(query, 'query');
    const where = resolveWhere(this.#def.fields, query.where);
    return this.#countWhere(where);
  }

  async #countWhere(where: WhereClause): Promise<number> {
    const dialect = await this.#ready();
    return dialect.count(this.#def, where);
  }

  exists(query: CountQuery = {}): Promise<boolean> {
    assertRecord(query, 'query');
    const where = resolveWhere(this.#def.fields, query.where);
    return this.#existsWhere(where);
  }

  async #existsWhere(where: WhereClause): Promise<boolean> {
    const dialect = await this.#ready();
    return dialect.exists(this.#def, where);
  }

  create(data: ModelFields<F>): Promise<ModelRow<F>> {
    const row = this.#prepareForCreate(data);
    return this.#insert(row);
  }

  async #insert(row: DialectRow): Promise<ModelRow<F>> {
    const dialect = await this.#ready();
    const inserted = await dialect.insert(this.#def, row);
    return this.#toRow(inserted);
  }

  createMany(items: readonly ModelFields<F>[]): Promise<ModelRow<F>[]> {
    if (!Array.isArray(items) || items.length === 0) {
      throw new TypeError('createMany expects a non-empty array');
    }
    const rows = items.map((item) => this.#prepareForCreate(item));
    return this.#insertMany(rows);
  }

  async #insertMany(rows: DialectRow[]): Promise<ModelRow<F>[]> {
    const dialect = await this.#ready();
    const inserted = await dialect.insertMany(this.#def, rows);
    return inserted.map((row) => this.#toRow(row));
  }

  update(query: WhereQuery, patch: Partial<ModelFields<F>>): Promise<UpdateResult<ModelRow<F>>> {
    assertRecord(query, 'query');
    assertHasWhere(query);
    const where = resolveWhere(this.#def.fields, query.where);
    const patchRow = this.#prepareForPatch(patch);
    return this.#applyPatch(where, patchRow);
  }

  async #applyPatch(where: WhereClause, patchRow: DialectRow): Promise<UpdateResult<ModelRow<F>>> {
    const dialect = await this.#ready();
    const result = await dialect.patch(this.#def, where, patchRow);
    if (result.row) {
      return { affected: result.affected, row: this.#toRow(result.row) };
    }
    return { affected: result.affected };
  }

  updateById(
    id: unknown,
    patch: Partial<ModelFields<F>>,
    options: UpdateByIdOptions = {},
  ): Promise<UpdateResult<ModelRow<F>>> {
    if (typeof id !== 'string' || !id) {
      throw new TypeError('id must be a non-empty string');
    }
    assertRecord(options, 'options');
    if (
      options.revision !== undefined &&
      (typeof options.revision !== 'number' || !Number.isInteger(options.revision))
    ) {
      throw new TypeError('options.revision must be an integer');
    }
    const patchRow = this.#prepareForPatch(patch);
    return this.#updateByIdImpl(id, patchRow, options.revision);
  }

  // Delegates to `Dialect.patchById()` - a single dialect call that decides updated/conflict/
  // not_found atomically - rather than composing `#applyPatch()` (a guarded UPDATE) with a
  // separate, later `#existsWhere()` call. Those were two independent `await`ed dialect
  // operations with a window between them where a concurrent write could land: a revision-
  // mismatch update racing a delete of the same row could see "row now missing" at the `exists()`
  // step and misreport `not_found`, even though the row existed - and the mismatch was real - at
  // the moment the UPDATE itself ran.
  async #updateByIdImpl(
    id: string,
    patchRow: DialectRow,
    revision: number | undefined,
  ): Promise<UpdateResult<ModelRow<F>>> {
    const dialect = await this.#ready();
    const result = await dialect.patchById(this.#def, id, revision, patchRow);
    if (result.status === 'updated') {
      return { affected: 1, row: this.#toRow(result.row) };
    }
    if (result.status === 'conflict') {
      throw new DataError('conflict', `model row "${id}": revision mismatch`);
    }
    throw new DataError('not_found', `model row "${id}" not found`);
  }

  delete(query: WhereQuery): Promise<number> {
    assertRecord(query, 'query');
    assertHasWhere(query);
    const where = resolveWhere(this.#def.fields, query.where);
    return this.#remove(where);
  }

  async #remove(where: WhereClause): Promise<number> {
    const dialect = await this.#ready();
    return dialect.remove(this.#def, where);
  }

  deleteById(id: unknown): Promise<number> {
    if (typeof id !== 'string' || !id) {
      throw new TypeError('id must be a non-empty string');
    }
    const where = resolveWhere(this.#def.fields, { id });
    return this.#remove(where);
  }

  /**
   * Builds the object actually mounted at `context.data.<model>` (see Scope.ts/Data.ts). A plain
   * object with only the five read methods bound - `implements ReadOnlyModel` on the class itself
   * only hides create/update/delete from the *type checker*; since TypeScript erases at compile
   * time, handing out `this` directly would still let request-time code call them at runtime. This
   * is the actual enforcement point.
   */
  readOnly(): ReadOnlyModel<ModelRow<F>> {
    return Object.freeze({
      findById: (id: string) => this.findById(id),
      findOne: (query?: FindOneQuery) => this.findOne(query),
      findMany: (query?: FindManyQuery) => this.findMany(query),
      count: (query?: CountQuery) => this.count(query),
      exists: (query?: CountQuery) => this.exists(query),
    });
  }
}

export default Model;

export { Model };
