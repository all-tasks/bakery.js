// Scope - a namespace prefix bound to one registered database (D21). Declares document-shaped
// models via `model()`; table naming and per-model id()/now() injection live here, one level above
// Model's CRUD logic. Duplicate bare model names are rejected through `registerModel` (owned by
// Data - see modules/data/Data.ts - since `context.data` keys models by bare name across scopes).

import { buildFieldsMeta, IDENTIFIER_PATTERN } from './fields.js';
import { createId, now as defaultNow } from './id.js';
import Model from './Model.js';

import type {
  Dialect,
  FieldsDef,
  IndexDef,
  ModelDef,
  ModelDefInput,
  ReadOnlyModel,
} from './types.js';

// Same strictness as fields.ts's field-name check (B-01): a table name flows verbatim into
// dialects/sqlite.ts's quoted DDL identifiers too.
const TABLE_NAME_PATTERN = IDENTIFIER_PATTERN;

interface ScopeOptions {
  readonly name: string;
  readonly getDialect: () => Promise<Dialect>;
  readonly registerModel: (modelName: string, view: ReadOnlyModel) => void;
  readonly id?: () => string;
  readonly now?: () => number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateIndexes(indexes: unknown, fieldNames: ReadonlySet<string>): readonly IndexDef[] {
  if (indexes === undefined) {
    return [];
  }
  if (!Array.isArray(indexes)) {
    throw new TypeError('indexes must be an array');
  }

  return indexes.map((index, position) => {
    if (!isPlainObject(index) || !Array.isArray(index.fields) || index.fields.length === 0) {
      throw new TypeError(`indexes[${position}] must be { fields: string[], unique?: boolean }`);
    }
    const fields = index.fields.map((field) => {
      if (typeof field !== 'string' || !fieldNames.has(field)) {
        throw new TypeError(`indexes[${position}] references unknown field "${String(field)}"`);
      }
      return field;
    });
    if (index.unique !== undefined && typeof index.unique !== 'boolean') {
      throw new TypeError(`indexes[${position}].unique must be a boolean`);
    }
    return { fields, unique: index.unique === true };
  });
}

class Scope {
  readonly #name: string;
  readonly #getDialect: () => Promise<Dialect>;
  readonly #registerModel: (modelName: string, view: ReadOnlyModel) => void;
  readonly #idGen: () => string;
  readonly #nowFn: () => number;

  constructor(options: ScopeOptions) {
    this.#name = options.name;
    this.#getDialect = options.getDialect;
    this.#registerModel = options.registerModel;
    this.#idGen = options.id ?? createId;
    this.#nowFn = options.now ?? defaultNow;
  }

  model<F extends FieldsDef>(name: string, def: ModelDefInput<F>): Model<F> {
    if (typeof name !== 'string' || !name) {
      throw new TypeError('model name must be a non-empty string');
    }
    if (!isPlainObject(def)) {
      throw new TypeError('model definition must be an object');
    }

    const fields = buildFieldsMeta(def.fields);

    const table = def.table ?? `${this.#name}_${name}`;
    if (typeof table !== 'string' || !TABLE_NAME_PATTERN.test(table)) {
      throw new TypeError(`model "${name}": table name "${table}" is invalid`);
    }

    const indexes = validateIndexes(def.indexes, new Set(fields.keys()));

    if (def.collection !== undefined && (typeof def.collection !== 'string' || !def.collection)) {
      throw new TypeError(`model "${name}": collection must be a non-empty string`);
    }
    if (def.id !== undefined && typeof def.id !== 'function') {
      throw new TypeError(`model "${name}": id must be a function`);
    }
    if (def.now !== undefined && typeof def.now !== 'function') {
      throw new TypeError(`model "${name}": now must be a function`);
    }

    const modelDef: ModelDef = {
      scope: this.#name,
      name,
      table,
      collection: def.collection,
      fields,
      indexes,
    };
    const model = new Model<F>(modelDef, {
      getDialect: this.#getDialect,
      idGen: def.id ?? this.#idGen,
      nowFn: def.now ?? this.#nowFn,
    });

    // Registering before returning means a name collision leaves no half-registered model behind.
    this.#registerModel(name, model.readOnly());
    return model;
  }
}

export default Scope;

export { Scope };
