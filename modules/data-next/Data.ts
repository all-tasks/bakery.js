// The public `Data` class (INC-2 scope): one configured backend resource with an explicit,
// awaitable open()/close() lifecycle. Construction only validates and stores configuration - zero
// I/O until open() runs (see internal/lifecycle.ts's DataLifecycle, the single point that owns
// state and gates native/raw access). model() declares models synchronously and may be called
// before or after open() (see internal/declaration.ts); its returned Model binds on first command.
//
// The runtime `Model` class, its constructor token, and the factory that builds an instance all
// live below as module-private state, reachable only from this file. `Data#model()` is the sole
// way to obtain a `Model`: nothing outside this module can import the class or forge the token, so
// `new someModel.constructor(...)` fails the same as `new` on a name nobody can even write down.
// `./Model.ts` exports only the public structural type - no runtime value - for other modules
// (`internal/context.ts`, this module's tests) to name the instance shape against.
//
// A Bakery-driven awaitable close callback (registering `Data#close` with a host lifecycle so a
// shutting-down Bakery can await it) is deferred until Bakery grows that lifecycle API - see this
// module's README, "Not implemented yet".

import { DataError } from './errors.js';
import { createContextStep } from './internal/context.js';
import { declareModel } from './internal/declaration.js';
import { DataLifecycle } from './internal/lifecycle.js';
import { ManagedSqlNative } from './internal/managedNative.js';
import { establishSession } from './internal/openers.js';
import type {
  BackendSession,
  ModelStore,
  MongoNative,
  NormalizedModelDefinition,
  PortableRow,
  ResolvedQuery,
  SqlNative,
} from './internal/ports.js';
import { resolveQuery } from './internal/query.js';
import { normalizeUserValues } from './internal/values.js';
import type Model from './Model.js';
import type { DataConfig, FieldsDef, IndexDefinition } from './types.js';

interface ModelDeclaration {
  readonly fields: FieldsDef;
  readonly storage?: string;
  readonly indexes?: readonly IndexDefinition[];
}

function assertSqliteConfig(record: Record<string, unknown>): void {
  if (record.file !== undefined && typeof record.file !== 'string') {
    throw new TypeError('sqlite Data configuration "file" must be a string');
  }
}

function assertPostgresConfig(record: Record<string, unknown>): void {
  if (typeof record.url !== 'string' || !record.url) {
    throw new TypeError('postgres Data configuration requires a non-empty "url"');
  }
}

function assertMongoConfig(record: Record<string, unknown>): void {
  if (typeof record.url !== 'string' || !record.url) {
    throw new TypeError('mongo Data configuration requires a non-empty "url"');
  }
  if (typeof record.database !== 'string' || !record.database) {
    throw new TypeError('mongo Data configuration requires a non-empty "database"');
  }
}

const DIALECT_VALIDATORS: Readonly<Record<string, (record: Record<string, unknown>) => void>> = {
  sqlite: assertSqliteConfig,
  postgres: assertPostgresConfig,
  mongo: assertMongoConfig,
};

function assertValidConfig(config: unknown): asserts config is DataConfig {
  if (typeof config !== 'object' || config === null) {
    throw new TypeError('Data configuration must be an object');
  }
  const record = config as Record<string, unknown>;
  if (typeof record.name !== 'string' || !record.name) {
    throw new TypeError('Data configuration requires a non-empty "name"');
  }

  const dialect = typeof record.dialect === 'string' ? record.dialect : undefined;
  const validate = dialect ? DIALECT_VALIDATORS[dialect] : undefined;
  if (!validate) {
    throw new TypeError(
      "Data configuration \"dialect\" must be one of 'sqlite' | 'postgres' | 'mongo', " +
        `got ${String(record.dialect)}`,
    );
  }
  validate(record);
}

// `MongoNative.collection()` is synchronous by contract (see internal/ports.ts), which a
// lease-gated (necessarily async) facade cannot honor - and `establishSession()` does not
// implement `mongo` yet, so `open()` always rejects first and this can never actually be reached
// through the public API. A plain always-`unsupported` stand-in keeps `native`'s return type
// honest without building a facade for an unreachable case (see internal/managedNative.ts's header).
function buildUnsupportedMongoNative(): MongoNative {
  const unsupported = (): never => {
    throw new DataError('unsupported', 'Data dialect "mongo" is not implemented yet');
  };
  return {
    collection: unsupported,
    command: async () => unsupported(),
  };
}

// ------------------------------------------------------------------------------------------------
// `Model` - module-private runtime class. See the file header for why nothing outside this module
// can reach either the class or `MODEL_TOKEN` below.
// ------------------------------------------------------------------------------------------------

function defaultId(): string {
  if (typeof Bun !== 'undefined' && typeof Bun.randomUUIDv7 === 'function') {
    return Bun.randomUUIDv7();
  }
  return `${Date.now().toString(36).padStart(10, '0')}-${crypto.randomUUID()}`;
}

// Guards the constructor so `data.model()` (via `createModel()` below) is the only way to obtain a
// `Model` - not just by omission from the public barrel (an application could otherwise still
// reach the class through `someModel.constructor` and call `new` on it directly), but by requiring
// a value nothing outside this module can produce. A plain private field wouldn't help here: the
// check has to run inside the constructor itself, before `this` is usable at all.
const MODEL_TOKEN: unique symbol = Symbol('data-next Model constructor token');

// Command-envelope checks: the shape of the command itself (which row, how to write it), decided
// without ever consulting a model's field definitions. These throw synchronously, before any
// Promise is created, matching the repository convention that a caller's own argument mistake is a
// `TypeError`. The query DSL (`where`/`orderBy`/`limit`/`offset`) is the same kind of mistake - a
// caller passed something malformed - and is resolved synchronously too, via
// `internal/query.ts#resolveQuery()`, before any I/O path starts. Only the *business content* of a
// create/update payload (unknown/mistyped field values) depends on data already committed to the
// backend in spirit only, not in fact - declared fields live in memory - but stays an async
// `DataError('invalid_data')` raised from inside the async I/O path below, to keep create/update
// and their surrounding transaction semantics uniform - see `internal/values.ts`.
function assertId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id) throw new TypeError('id must be a non-empty string');
}

function assertPlainInput(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

interface FindOneQuery {
  readonly where?: unknown;
}

function assertFindOneQuery(query: unknown): asserts query is FindOneQuery {
  assertPlainInput(query, 'findOne query');
  for (const key of Object.keys(query)) {
    if (key !== 'where') throw new TypeError(`findOne does not support query option "${key}"`);
  }
}

function parseUpdateOptions(options: unknown): number | undefined {
  if (options === undefined) return undefined;
  assertPlainInput(options, 'update options');
  if (!Object.hasOwn(options, 'revision')) {
    for (const key of Object.keys(options)) throw new TypeError(`unknown update option "${key}"`);
    return undefined;
  }
  if (Object.keys(options).length !== 1) throw new TypeError('unknown update option');
  const revision = options.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new TypeError('revision must be a non-negative safe integer');
  }
  return revision;
}

class ModelImpl {
  readonly #definition: NormalizedModelDefinition;
  readonly #lifecycle: DataLifecycle;

  constructor(
    token: typeof MODEL_TOKEN,
    definition: NormalizedModelDefinition,
    lifecycle: DataLifecycle,
  ) {
    if (token !== MODEL_TOKEN) {
      throw new TypeError('Model cannot be constructed directly; use Data#model() instead');
    }
    this.#definition = definition;
    this.#lifecycle = lifecycle;
  }

  #store: ModelStore | undefined;
  #preparation: Promise<ModelStore> | undefined;

  create(input: unknown): Promise<PortableRow> {
    assertPlainInput(input, 'create input');
    return this.#create(input);
  }

  findById(id: unknown): Promise<PortableRow | null> {
    assertId(id);
    const query = resolveQuery(this.#definition, { where: { id } });
    return this.#firstOf(query);
  }

  findOne(query: unknown): Promise<PortableRow | null> {
    assertFindOneQuery(query);
    const resolved = resolveQuery(this.#definition, query);
    return this.#firstOf(resolved);
  }

  findMany(query: unknown = {}): Promise<readonly PortableRow[]> {
    assertPlainInput(query, 'findMany query');
    const resolved = resolveQuery(this.#definition, query);
    return this.#withStore((store) => store.find(resolved));
  }

  updateById(id: unknown, patch: unknown, options?: unknown): Promise<PortableRow> {
    assertId(id);
    assertPlainInput(patch, 'update patch');
    const expectedRevision = parseUpdateOptions(options);
    return this.#updateById(id, patch, expectedRevision);
  }

  deleteById(id: unknown): Promise<boolean> {
    assertId(id);
    return this.#deleteById(id);
  }

  async #create(input: Record<string, unknown>): Promise<PortableRow> {
    const values = normalizeUserValues(this.#definition, input, true);
    const now = Date.now();
    const row = Object.freeze({
      ...values,
      id: defaultId(),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    return this.#withStore((store) => store.insert(row));
  }

  async #firstOf(query: ResolvedQuery): Promise<PortableRow | null> {
    const rows = await this.#withStore((store) => store.find(query));
    return rows[0] ?? null;
  }

  async #updateById(
    id: string,
    patch: Record<string, unknown>,
    expectedRevision: number | undefined,
  ): Promise<PortableRow> {
    const changes = normalizeUserValues(this.#definition, patch, false);
    const outcome = await this.#withStore((store) =>
      store.updateById({
        id,
        changes,
        expectedRevision,
        updatedAt: Date.now(),
      }),
    );
    if (outcome.kind === 'updated') return outcome.row;
    throw new DataError(outcome.kind, `model "${this.#definition.name}" row was ${outcome.kind}`);
  }

  async #deleteById(id: string): Promise<boolean> {
    return this.#withStore((store) => store.removeById(id));
  }

  async #withStore<T>(operation: (store: ModelStore) => Promise<T>): Promise<T> {
    return this.#lifecycle.withSession(async (session) => operation(await this.#prepare(session)));
  }

  async #prepare(session: BackendSession): Promise<ModelStore> {
    if (this.#store) return this.#store;
    if (this.#preparation) return this.#preparation;
    const store = session.bindModel(this.#definition);
    const preparation = store.prepare().then(() => store);
    this.#preparation = preparation;
    try {
      await preparation;
      this.#store = store;
      return store;
    } catch (error) {
      if (this.#preparation === preparation) this.#preparation = undefined;
      throw error;
    }
  }
}

/** The only way to obtain a `Model` - `Data#model()` calls this, never `new ModelImpl()` directly,
 *  so every live instance is provably backed by a real declaration and lifecycle. See
 *  `MODEL_TOKEN` above for what actually enforces that at runtime. */
function createModel(definition: NormalizedModelDefinition, lifecycle: DataLifecycle): Model {
  return new ModelImpl(MODEL_TOKEN, definition, lifecycle);
}

class Data {
  readonly #config: DataConfig;
  readonly #lifecycle = new DataLifecycle();
  readonly #models = new Map<string, Model>();
  readonly #nativeFacade: SqlNative | MongoNative;

  constructor(config: DataConfig) {
    assertValidConfig(config);
    this.#config = config;
    this.#nativeFacade =
      config.dialect === 'mongo'
        ? buildUnsupportedMongoNative()
        : new ManagedSqlNative(this.#lifecycle);
  }

  get state() {
    return this.#lifecycle.state;
  }

  async open(): Promise<this> {
    await this.#lifecycle.open(() => establishSession(this.#config));
    return this;
  }

  async close(): Promise<this> {
    await this.#lifecycle.close();
    return this;
  }

  model(name: string, definition: ModelDeclaration): Model {
    if (this.#models.has(name)) {
      throw new TypeError(`model "${name}" is already declared on this Data instance`);
    }
    const model = createModel(declareModel(name, definition), this.#lifecycle);
    this.#models.set(name, model);
    return model;
  }

  context(options: { readonly as?: string } = {}) {
    return createContextStep(this.#config.name, this.#models, options);
  }

  /** Returns the lifecycle-owned native facade - stable across calls, but every one of its
   *  methods independently re-checks the open/closing/closed gate through `DataLifecycle#
   *  withSession()` on each call (see internal/managedNative.ts). This getter itself still throws
   *  `DataError('not_connected')` outside `open` - but unlike `raw` below, a reference obtained
   *  while `open` stays gated after `close()` starts, instead of only the read that produced it. */
  get native(): SqlNative | MongoNative {
    this.#lifecycle.requireSession();
    return this.#nativeFacade;
  }

  get raw(): unknown {
    return this.#lifecycle.requireSession().raw;
  }
}

export default Data;
export type { ModelDeclaration };
