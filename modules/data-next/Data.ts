// The public `Data` class (INC-2 scope): one configured backend resource with an explicit,
// awaitable open()/close() lifecycle. Construction only validates and stores configuration - zero
// I/O until open() runs (see internal/lifecycle.ts's DataLifecycle, the single point that owns
// state and gates native/raw access). model() declares models synchronously and may be called
// before or after open() (see internal/declaration.ts); it does not return a usable Model yet -
// see this module's README for what the current increment does and does not implement.

import { openSqliteSession } from './adapters/sqlite/open.js';
import { DataError } from './errors.js';
import { declareModel } from './internal/declaration.js';
import type { CloseWithHost } from './internal/lifecycle.js';
import { DataLifecycle } from './internal/lifecycle.js';
import type { BackendSession, MongoNative, SqlNative } from './internal/ports.js';
import type { DataConfig, FieldsDef, IndexDefinition } from './types.js';

interface ModelDeclaration {
  readonly fields: FieldsDef;
  readonly storage?: string;
  readonly indexes?: readonly IndexDefinition[];
}

interface OpenOptions {
  readonly closeWith?: CloseWithHost;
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

function establishSession(config: DataConfig): Promise<BackendSession> {
  if (config.dialect === 'sqlite') {
    return openSqliteSession(config);
  }
  throw new DataError('unsupported', `Data dialect "${config.dialect}" is not implemented yet`);
}

class Data {
  readonly #config: DataConfig;
  readonly #lifecycle = new DataLifecycle();
  readonly #models = new Map<string, ReturnType<typeof declareModel>>();

  constructor(config: DataConfig) {
    assertValidConfig(config);
    this.#config = config;
  }

  get state() {
    return this.#lifecycle.state;
  }

  async open(options: OpenOptions = {}): Promise<this> {
    await this.#lifecycle.open(() => establishSession(this.#config), options.closeWith);
    return this;
  }

  async close(): Promise<this> {
    await this.#lifecycle.close();
    return this;
  }

  /** Synchronous, zero-I/O model declaration - may be called before or after `open()`. A model
   *  name may only be declared once per `Data` instance; declaring it again (even identically)
   *  throws synchronously. Does not yet return a usable `Model` - see this module's README. */
  model(name: string, definition: ModelDeclaration): void {
    if (this.#models.has(name)) {
      throw new TypeError(`model "${name}" is already declared on this Data instance`);
    }
    this.#models.set(name, declareModel(name, definition));
  }

  get native(): SqlNative | MongoNative {
    return this.#lifecycle.requireSession().native;
  }

  get raw(): unknown {
    return this.#lifecycle.requireSession().raw;
  }
}

export default Data;
export type { ModelDeclaration, OpenOptions };
