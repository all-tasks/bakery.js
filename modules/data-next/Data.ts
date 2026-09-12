// The public `Data` class (INC-2 scope): one configured backend resource with an explicit,
// awaitable open()/close() lifecycle. Construction only validates and stores configuration - zero
// I/O until open() runs (see internal/lifecycle.ts's DataLifecycle, the single point that owns
// state and gates native/raw access). model() declares models synchronously and may be called
// before or after open() (see internal/declaration.ts); its returned Model binds on first command.
//
// A Bakery-driven awaitable close callback (registering `Data#close` with a host lifecycle so a
// shutting-down Bakery can await it) is deferred until Bakery grows that lifecycle API - see this
// module's README, "Not implemented yet".

import { DataError } from './errors.js';
import { createContextStep } from './internal/context.js';
import { declareModel } from './internal/declaration.js';
import { DataLifecycle } from './internal/lifecycle.js';
import { ManagedSqlNative } from './internal/managedNative.js';
import { createModel } from './internal/model.js';
import { establishSession } from './internal/openers.js';
import type { MongoNative, SqlNative } from './internal/ports.js';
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
   *  `DataError('not_connected')` outside `open`, matching `raw` below - but unlike `raw`, a
   *  reference obtained while `open` stays gated after `close()` starts, instead of only the read
   *  that produced it. */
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
