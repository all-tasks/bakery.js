import type { StandardSchemaV1 } from './types.js';
import { isStandardSchema } from './types.js';

// Same character set as OpenAPI's `components.schemas` key names, so `export()`'s result can be
// dropped into an OpenAPI document without renaming anything - see modules/schema/README.md §id.
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface SchemaRegistryOptions {
  /** Optional JSON Schema converter, e.g. `(s) => z.toJSONSchema(s)`. See `toJSONSchema()`. */
  toJSONSchema?: (schema: StandardSchemaV1) => unknown;
}

interface SchemaListEntry {
  id: string;
  vendor: string;
  version: number;
}

/**
 * SchemaRegistry - Owns an id -> Standard Schema map for one application. Not a module-level
 *                   singleton (this codebase has none - see README): applications `new` an
 *                   instance and pass it explicitly to `validate({ registry })`.
 */
class SchemaRegistry {
  #schemas = new Map<string, StandardSchemaV1>();

  #toJSONSchema?: (schema: StandardSchemaV1) => unknown;

  constructor(options: SchemaRegistryOptions = {}) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    if (options.toJSONSchema !== undefined && typeof options.toJSONSchema !== 'function') {
      throw new TypeError('options.toJSONSchema must be a function');
    }

    this.#toJSONSchema = options.toJSONSchema;

    Object.defineProperties(this, {
      size: {
        enumerable: true,
        get: () => this.#schemas.size,
      },
    });
  }

  readonly size!: number;

  /** Registers `schema` under `id`. Chainable. */
  register(id: string, schema: StandardSchemaV1): this {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      throw new TypeError('id must be a non-empty string matching /^[A-Za-z0-9][A-Za-z0-9._-]*$/');
    }
    if (!isStandardSchema(schema)) {
      throw new TypeError(
        `schema "${id}" does not satisfy the Standard Schema v1 interface (missing "~standard.validate")`,
      );
    }
    if (this.#schemas.has(id)) {
      throw new Error(`schema "${id}" is already registered`);
    }

    this.#schemas.set(id, schema);

    return this;
  }

  /** Registers every `{ id: schema }` entry. Same semantics as N calls to `register()` - throws
   *  on the first invalid/duplicate entry and does NOT roll back entries already registered. */
  registerAll(entries: Record<string, StandardSchemaV1>): this {
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) {
      throw new TypeError('entries must be an object of { id: schema }');
    }

    Object.entries(entries).forEach(([id, schema]) => {
      this.register(id, schema);
    });

    return this;
  }

  has(id: string): boolean {
    return this.#schemas.has(id);
  }

  get(id: string): StandardSchemaV1 | undefined {
    return this.#schemas.get(id);
  }

  /** Like `get()`, but throws instead of returning `undefined` for an unknown id. */
  resolve(id: string): StandardSchemaV1 {
    const schema = this.#schemas.get(id);

    if (schema === undefined) {
      throw new Error(`schema "${id}" is not registered`);
    }

    return schema;
  }

  /** JSON-serializable, read-only summary of every registered schema - for IR-lite / startup
   *  logging / Console, not for validation. */
  list(): ReadonlyArray<SchemaListEntry> {
    return Object.freeze(
      [...this.#schemas.entries()].map(([id, schema]) =>
        Object.freeze({
          id,
          vendor: schema['~standard'].vendor,
          version: schema['~standard'].version,
        }),
      ),
    );
  }

  /** Exports `id`'s schema as JSON Schema. Resolution order: (1) the converter injected at
   *  construction, if any; (2) a stripped structured clone, if the schema is TypeBox-shaped
   *  (`~standard.vendor === 'typebox'` - checked by vendor, not by duck-typing the shape, since
   *  other vendors like Valibot also carry `type`/`kind` keys); (3) throws, naming the vendor -
   *  never sniffs an optional `import('zod')`, that would be a hidden runtime dependency. */
  toJSONSchema(id: string): unknown {
    const schema = this.resolve(id);
    const standard = schema['~standard'];

    if (this.#toJSONSchema) {
      return this.#toJSONSchema(schema);
    }

    if (standard.vendor === 'typebox') {
      // Strip "~standard" before structuredClone - it holds a function, and structuredClone
      // throws DataCloneError on functions. Order matters: clone-then-strip fails first.
      const { '~standard': _standard, ...rest } = schema as unknown as Record<string, unknown>;
      return structuredClone(rest);
    }

    throw new Error(
      `cannot export JSON Schema for schema "${id}" (vendor "${standard.vendor}"): register a toJSONSchema converter`,
    );
  }

  /** `{ [id]: jsonSchema }` for every registered schema - the OpenAPI `components.schemas` shape.
   *  Throws (the whole call) if any registered schema cannot be converted, rather than silently
   *  skipping it - the only consumer is documentation/Console export, where a silent gap is
   *  harder to debug than an upfront error. */
  export(): Record<string, unknown> {
    return Object.fromEntries([...this.#schemas.keys()].map((id) => [id, this.toJSONSchema(id)]));
  }
}

export default SchemaRegistry;

export type { SchemaRegistryOptions };
export { SchemaRegistry };
