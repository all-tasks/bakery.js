// Data - top-level entry point: database registration/connect/close, the scope/model factory, the
// channel-2 db() escape hatch, and the context() request-time injection Step. See
// modules/data/README.md for the public contract.

import type { Context, Step } from '#lib/types';
import { createSqliteDialect } from './dialects/sqlite.js';
import { DataError } from './errors.js';
import Scope from './Scope.js';
import type { DatabaseConfig, Db, Dialect, RawHandle, ReadOnlyModel } from './types.js';

interface DatabaseEntry {
  readonly config: DatabaseConfig;
  dialect?: Dialect;
  /** Set while `#connectOne` is establishing the connection for this entry - concurrent callers
   *  await this same promise instead of each racing to build their own `Dialect` (without this,
   *  two concurrent first-uses of the same database would each create their own sqlite connection
   *  - for `:memory:` two *entirely separate, empty* databases - and whichever one lost the race
   *  to assign `entry.dialect` last would leak, never reachable to close). */
  connecting?: Promise<Dialect>;
  /** Set while `#closeOne` is closing this entry - concurrent callers await this same attempt
   *  instead of each racing their own `close()`. Also lets a *failed* close (e.g. rejected by an
   *  in-progress transaction) be retried for real: `closed` only flips to `true` once this promise
   *  actually succeeds. */
  closing?: Promise<void>;
  closed: boolean;
}

interface ModelRegistration {
  readonly scope: string;
  readonly view: ReadOnlyModel;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates and narrows a raw `register()` config into the discriminated `DatabaseConfig` union
 *  - narrowing via destructure + `typeof` guards rather than casting (see modules/data's Phase 1
 *  retrospective decision log for why). */
function validateConfig(config: unknown): DatabaseConfig {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }

  if (config.dialect === 'sqlite') {
    const { file, options } = config;
    if (file !== undefined && typeof file !== 'string') {
      throw new TypeError('sqlite config.file must be a string');
    }
    return { dialect: 'sqlite', file, options };
  }

  if (config.dialect === 'postgres') {
    const { url, options } = config;
    if (typeof url !== 'string' || !url) {
      throw new TypeError('postgres config.url must be a non-empty string');
    }
    return { dialect: 'postgres', url, options };
  }

  if (config.dialect === 'mongo') {
    const { url, database, options } = config;
    if (typeof url !== 'string' || !url) {
      throw new TypeError('mongo config.url must be a non-empty string');
    }
    if (typeof database !== 'string' || !database) {
      throw new TypeError('mongo config.database must be a non-empty string');
    }
    return { dialect: 'mongo', url, database, options };
  }

  throw new TypeError('config.dialect must be one of "sqlite" | "postgres" | "mongo"');
}

class Data {
  readonly #databases = new Map<string, DatabaseEntry>();
  readonly #models = new Map<string, ModelRegistration>();
  #contextMounted = false;

  register(config: DatabaseConfig): this;
  register(name: string, config: DatabaseConfig): this;
  register(nameOrConfig: unknown, maybeConfig?: unknown): this {
    const name = typeof nameOrConfig === 'string' ? nameOrConfig : 'main';
    const rawConfig = typeof nameOrConfig === 'string' ? maybeConfig : nameOrConfig;

    if (!name) {
      throw new TypeError('database name must be a non-empty string');
    }
    if (this.#databases.has(name)) {
      throw new Error(`database "${name}" is already registered`);
    }

    const config = validateConfig(rawConfig);
    this.#databases.set(name, { config, closed: false });
    return this;
  }

  // Non-async wrapper: argument errors must throw synchronously, matching Model.ts's contract -
  // an `async` method would instead turn e.g. `connect(123)` into a *rejected promise*. Actual
  // connection work is delegated to a private `async` implementation.
  connect(name?: string): Promise<this> {
    if (name !== undefined && (typeof name !== 'string' || !name)) {
      throw new TypeError('database name must be a non-empty string');
    }
    return this.#connectImpl(name);
  }

  async #connectImpl(name?: string): Promise<this> {
    if (name !== undefined) {
      await this.#connectOne(name);
      return this;
    }
    for (const registered of this.#databases.keys()) {
      await this.#connectOne(registered);
    }
    return this;
  }

  async #connectOne(name: string): Promise<Dialect> {
    const entry = this.#databases.get(name);
    if (!entry) {
      throw new DataError('not_connected', `database "${name}" is not registered`);
    }
    if (entry.closed) {
      throw new DataError('not_connected', `database "${name}" is closed`);
    }
    if (entry.dialect) {
      return entry.dialect;
    }
    if (entry.connecting) {
      // Single-flight: join the in-progress attempt rather than starting a second one. Safe to
      // reach this branch concurrently because everything up to and including assigning
      // `entry.connecting` below runs synchronously, with no `await` in between - the first
      // caller of a given tick always wins the race to set it before a second caller can check it.
      return entry.connecting;
    }
    // Narrowed into a local `const` rather than checked on `entry.config` directly: TypeScript
    // does not carry a narrowing on a property access into a nested closure (the async IIFE
    // below), only on a local binding.
    const { config } = entry;
    if (config.dialect !== 'sqlite') {
      throw new DataError(
        'unsupported',
        `dialect "${config.dialect}" is not implemented yet (Phase 2) - database "${name}"`,
      );
    }

    const connecting = (async () => {
      const dialect = await createSqliteDialect(config);
      await dialect.connect();
      return dialect;
    })();
    entry.connecting = connecting;

    try {
      const dialect = await connecting;
      entry.dialect = dialect;
      return dialect;
    } finally {
      entry.connecting = undefined;
    }
  }

  db(name = 'main'): Db {
    if (typeof name !== 'string' || !name) {
      throw new TypeError('database name must be a non-empty string');
    }
    const getDialect = () => this.#connectOne(name);

    // Non-async wrappers: `sql`/`run`/`transaction` validate their own arguments synchronously
    // before ever awaiting the (possibly still-connecting) dialect. Parameters keep
    // `RawHandle`/`Db`'s own declared types (rather than `unknown` + a cast) so the runtime
    // `typeof`/`Array.isArray` checks below are defensive validation on top of the static type,
    // not a substitute for it - no `as` needed anywhere in this method.
    return {
      raw: {
        sql<T = unknown>(sql: string, params?: readonly unknown[]): Promise<T[]> {
          if (typeof sql !== 'string' || !sql) {
            throw new TypeError('sql must be a non-empty string');
          }
          if (params !== undefined && !Array.isArray(params)) {
            throw new TypeError('params must be an array');
          }
          return (async () => (await getDialect()).raw.sql<T>(sql, params))();
        },
        run(sql: string, params?: readonly unknown[]): Promise<{ affected: number }> {
          if (typeof sql !== 'string' || !sql) {
            throw new TypeError('sql must be a non-empty string');
          }
          if (params !== undefined && !Array.isArray(params)) {
            throw new TypeError('params must be an array');
          }
          return (async () => (await getDialect()).raw.run(sql, params))();
        },
      },
      transaction<T>(fn: (tx: RawHandle) => Promise<T>): Promise<T> {
        if (typeof fn !== 'function') {
          throw new TypeError('transaction callback must be a function');
        }
        return (async () => (await getDialect()).transaction(fn))();
      },
    };
  }

  scope(
    name: string,
    options: { database?: string; id?: () => string; now?: () => number } = {},
  ): Scope {
    if (typeof name !== 'string' || !name) {
      throw new TypeError('scope name must be a non-empty string');
    }
    if (!isPlainObject(options)) {
      throw new TypeError('scope options must be an object');
    }
    const database = options.database ?? 'main';
    if (typeof database !== 'string' || !database) {
      throw new TypeError('scope database must be a non-empty string');
    }
    if (!this.#databases.has(database)) {
      throw new TypeError(`database "${database}" is not registered`);
    }
    if (options.id !== undefined && typeof options.id !== 'function') {
      throw new TypeError('scope options.id must be a function');
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new TypeError('scope options.now must be a function');
    }

    return new Scope({
      name,
      getDialect: () => this.#connectOne(database),
      registerModel: (modelName, view) => this.#registerModel(name, modelName, view),
      id: options.id,
      now: options.now,
    });
  }

  #registerModel(scopeName: string, modelName: string, view: ReadOnlyModel): void {
    const existing = this.#models.get(modelName);
    if (existing) {
      throw new Error(
        `model "${modelName}" is already registered (scope "${existing.scope}") - ` +
          'context.data keys models by bare name across every scope',
      );
    }
    this.#models.set(modelName, { scope: scopeName, view });
  }

  close(name?: string): Promise<this> {
    if (name !== undefined && (typeof name !== 'string' || !name)) {
      throw new TypeError('database name must be a non-empty string');
    }
    return this.#closeImpl(name);
  }

  async #closeImpl(name?: string): Promise<this> {
    if (name !== undefined) {
      await this.#closeOne(name);
      return this;
    }
    for (const registered of this.#databases.keys()) {
      await this.#closeOne(registered);
    }
    return this;
  }

  closeAll(): Promise<this> {
    return this.close();
  }

  async #closeOne(name: string): Promise<void> {
    const entry = this.#databases.get(name);
    if (!entry || entry.closed) {
      return; // idempotent - unregistered or already-closed names are silently no-ops on close
    }
    if (entry.closing) {
      // Single-flight: join the in-progress close instead of racing a second attempt.
      return entry.closing;
    }

    const closing = (async () => {
      let dialect = entry.dialect;
      if (entry.connecting) {
        // Consume the in-flight connection attempt's own outcome explicitly instead of a
        // comment-only `catch {}` that would silently discard it. A rejected attempt never opened
        // anything, so there is nothing here to close - whoever
        // originally awaited #connectOne already observed that same rejection. A *fulfilled*
        // attempt hands back its dialect directly, so this can close it even if `entry.dialect`
        // itself hasn't been assigned yet (avoiding a race with #connectOne's own assignment,
        // which runs immediately after the same await).
        const outcome = await entry.connecting.then(
          (connected): { ok: true; dialect: Dialect } => ({ ok: true, dialect: connected }),
          (): { ok: false } => ({ ok: false }),
        );
        if (!outcome.ok) {
          return;
        }
        dialect = outcome.dialect;
      }
      if (dialect) {
        await dialect.close();
        entry.dialect = undefined;
      }
    })();
    entry.closing = closing;

    try {
      await closing;
      // Only committed once the dialect has genuinely finished closing: marking `closed` up front
      // would let a failed close (e.g. rejected because a transaction was in progress) leave the
      // entry stuck - `closed: true` forever, `entry.dialect` still set, and a second close() call
      // silently no-op-succeeding on the early return above without ever retrying the real close.
      entry.closed = true;
    } finally {
      entry.closing = undefined;
    }
  }

  context(): Step {
    if (this.#contextMounted) {
      throw new Error('data.context() has already been mounted once on this Data instance');
    }
    this.#contextMounted = true;

    const models = this.#models;

    return function dataContext(this: Context, context: Context) {
      // `Object.create(null)` rather than `{}`: a model name is only
      // required to be a non-empty string, so `data.scope('s').model('__proto__', ...)` is a
      // legal declaration. `view['__proto__'] = ...` on an ordinary object literal doesn't create
      // an own property named "__proto__" - it reassigns the object's *prototype* instead, which
      // then makes `context.provide('data', view)` reject `view` outright ("initial must be an
      // object", since its prototype is no longer `Object.prototype`). A null-prototype object has
      // no such special-cased setter, so bracket assignment always behaves like a normal property,
      // for any key.
      const view: Record<string, ReadOnlyModel> = Object.create(null);
      models.forEach((registration, modelName) => {
        view[modelName] = registration.view;
      });
      context.provide('data', view);
      return context.steps.next();
    };
  }
}

export default Data;

export { Data };
