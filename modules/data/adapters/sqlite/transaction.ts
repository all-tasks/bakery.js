import type { Database, SQLQueryBindings, Statement } from 'bun:sqlite';

import { SQLiteError } from 'bun:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';

import { DataError } from '../../errors.js';
import { sqliteError } from './errors.js';

/** Work deferred until inside one transaction. The owner awaits this to settlement before it
 *  commits, so a callback that rejects after an `await` still rolls the whole transaction back. */
type TransactionOperation<T> = (transaction: SqliteTransaction) => T | Promise<T>;

const INACTIVE = 'SQLite transaction handle is no longer active';

/** A statement compiled inside one transaction generation. Every use re-checks the owner's token,
 *  so a statement that outlives its transaction fails loudly instead of silently running outside
 *  the transaction it was compiled in. Params stay `SQLQueryBindings[]` on purpose: the facade
 *  mirrors `bun:sqlite`'s array binding instead of re-deriving its conditional tuple type, which
 *  no honest caller can satisfy. */
class SqliteStatement<Row extends Record<string, unknown>> {
  #assertActive: () => void;
  #statement: Statement<Row, SQLQueryBindings[]>;

  constructor(statement: Statement<Row, SQLQueryBindings[]>, assertActive: () => void) {
    this.#statement = statement;
    this.#assertActive = assertActive;
  }

  get(...params: SQLQueryBindings[]): Row | null {
    this.#assertActive();
    return this.#statement.get(...params);
  }

  all(...params: SQLQueryBindings[]): Row[] {
    this.#assertActive();
    return this.#statement.all(...params);
  }

  run(...params: SQLQueryBindings[]): void {
    this.#assertActive();
    this.#statement.run(...params);
  }
}

/** The handle an owner hands to one callback. It carries no state of its own: every method asks
 *  the owner whether its generation is still the active one. */
class SqliteTransaction {
  #assertActive: () => void;
  #database: Database;

  constructor(database: Database, assertActive: () => void) {
    this.#database = database;
    this.#assertActive = assertActive;
  }

  /** Internal seam (not part of the public barrel): lets a facade built over this handle - e.g.
   *  `buildTransactionFacade()`'s `transaction()` in native.ts, which otherwise never touches the
   *  handle before delegating to the owner - check the same generation guard `query()`/`run()`
   *  already check, so a `tx` reference kept past commit/rollback cannot open a brand new
   *  transaction on the owner. */
  assertActive(): void {
    this.#assertActive();
  }

  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
  ): SqliteStatement<Row> {
    this.#assertActive();
    return new SqliteStatement<Row>(
      this.#database.query<Row, SQLQueryBindings[]>(sql),
      this.#assertActive,
    );
  }

  run(sql: string, params: SQLQueryBindings[] = []): void {
    this.#assertActive();
    this.#database.run(sql, params);
  }
}

/** Owns the sole connection-local transaction state for model writes and managed native SQL - one
 *  instance per open session, injected wherever a transaction is needed, so a second coordinator
 *  for the same connection cannot exist. Concurrent callers on the same session are queued one at a
 *  time on `#queue` regardless of which method they call: `run()` wraps its turn in `BEGIN
 *  IMMEDIATE`/`COMMIT`, `runAutocommit()` does not (see that method) - so an autocommit statement
 *  and an explicit transaction still serialize against each other instead of racing the
 *  connection's transaction state, which is what lets `Promise.all([a.run(), b.run()])` on one
 *  `Data` succeed. */
class SqliteTransactionOwner {
  #activeToken: symbol | undefined;
  #database: Database;
  #queue: Promise<void> = Promise.resolve();
  #reentrancy = new AsyncLocalStorage<symbol>();
  #unusable: DataError | undefined;

  constructor(database: Database) {
    this.#database = database;
  }

  /** Runs `operation` in one `BEGIN IMMEDIATE` transaction. It commits only after the operation
   *  settles; any rejection - including one raised after an `await` - rolls the whole transaction
   *  back. If cleanup succeeds, the callback error is rethrown by identity; if ROLLBACK cleanup
   *  fails, its normalized `DataError` is thrown instead (see `#execute()`). Every handle created
   *  here is invalid once this promise settles.
   *
   *  A call made from outside any currently-running `operation` (a separate `Data.create()` call
   *  racing another, say) is queued behind the active transaction and runs once its turn comes -
   *  it is concurrent, not nested. A call made from inside a currently-running `operation` (the
   *  same logical call stack, `AsyncLocalStorage`-tracked across `await`) is true reentrancy on
   *  one connection that can never hold two open transactions, so it is rejected immediately. */
  async run<T>(operation: TransactionOperation<T>): Promise<T> {
    return this.#schedule(operation, true);
  }

  /** Runs `operation` without `BEGIN`/`COMMIT` - queued behind whatever this owner is already
   *  doing (transactional or not), so it still serializes with explicit transactions on this
   *  connection, but does not open one of its own. This is the autocommit channel top-level
   *  `native.query()`/`run()` use: SQLite statements that are illegal inside a transaction (e.g.
   *  `VACUUM`) need a caller that never wraps them in `BEGIN IMMEDIATE`. */
  async runAutocommit<T>(operation: TransactionOperation<T>): Promise<T> {
    return this.#schedule(operation, false);
  }

  async #schedule<T>(operation: TransactionOperation<T>, transactional: boolean): Promise<T> {
    if (this.#unusable !== undefined) throw this.#unusable;
    if (this.#reentrancy.getStore() !== undefined) {
      throw new DataError('invalid_data', 'nested SQLite transactions are not supported');
    }
    const token = Symbol('sqlite transaction');
    const turn = this.#queue.then(() => {
      if (this.#unusable !== undefined) throw this.#unusable;
      return this.#reentrancy.run(token, () =>
        transactional ? this.#execute(token, operation) : this.#executeAutocommit(token, operation),
      );
    });
    this.#queue = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  /** Runs `operation` directly against the connection with no `BEGIN`/`COMMIT` of its own - the
   *  active-token bookkeeping still applies so a handle used past this call is rejected the same
   *  way a settled transaction's handle is, but there is nothing here for `operation`'s own error
   *  to unwind: it is neither caught nor renormalized, it simply propagates. */
  async #executeAutocommit<T>(token: symbol, operation: TransactionOperation<T>): Promise<T> {
    this.#activeToken = token;
    const transaction = new SqliteTransaction(this.#database, () => this.#assertActive(token));
    try {
      return await operation(transaction);
    } finally {
      this.#activeToken = undefined;
    }
  }

  /** `BEGIN IMMEDIATE`/`COMMIT` are this owner's own driver operations, so their failures are
   *  normalized through `sqliteError()` here - the same judgment `#runOwnerStatement()` makes.
   *  `operation`'s rejection is a different thing entirely: it is caught only to trigger a
   *  rollback. If cleanup succeeds, it is rethrown by strict identity regardless of its type,
   *  including a `SQLiteError` the callback raised itself. A failed ROLLBACK instead returns its
   *  normalized `DataError` with the driver error as its cause. */
  async #execute<T>(token: symbol, operation: TransactionOperation<T>): Promise<T> {
    this.#runOwnerStatement('BEGIN IMMEDIATE');
    this.#activeToken = token;
    const transaction = new SqliteTransaction(this.#database, () => this.#assertActive(token));
    let result: T;
    try {
      result = await operation(transaction);
    } catch (operationError) {
      this.#activeToken = undefined;
      const rollbackError = this.#rollback();
      if (rollbackError !== undefined) throw rollbackError;
      throw operationError;
    }
    this.#activeToken = undefined;
    try {
      this.#runOwnerStatement('COMMIT');
    } catch (commitError) {
      const rollbackError = this.#rollback();
      if (rollbackError !== undefined) {
        throw new DataError(
          'invalid_data',
          `SQLite COMMIT failed and ROLLBACK cleanup failed: ${String(commitError)}`,
          { cause: rollbackError.cause },
        );
      }
      throw commitError;
    }
    return result;
  }

  /** Runs one of the owner's own driver statements (`BEGIN IMMEDIATE`/`COMMIT`). Gate on
   *  `instanceof SQLiteError` - the driver's own error class - rather than a `code` prefix: Bun
   *  leaves `code` undefined for syntax errors and missing tables, so a prefix check would let
   *  those slip through unmapped while `sqliteError()`'s own fallback happily maps anything. */
  #runOwnerStatement(sql: string): void {
    try {
      this.#database.run(sql);
    } catch (error) {
      throw error instanceof SQLiteError ? sqliteError(error) : error;
    }
  }

  /** Runs `fn` inside a `SAVEPOINT` on this connection - nested inside whatever `BEGIN` this owner
   *  (or a user's native transaction, once INC-5 lets one wrap `prepare()`) may already have open,
   *  or standalone as its own implicit transaction otherwise. Deliberately bypasses `run()`'s queue
   *  and reentrancy gate: a savepoint is not a second transaction coordinator competing with the
   *  owner's `BEGIN IMMEDIATE`, it is the owner's own tool for nesting inside one, so schema setup
   *  never needs (and must never grow) a second, competing notion of "what transaction is active". */
  savepoint<T>(name: string, fn: () => T): T {
    this.#database.run(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.#database.run(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      this.#database.run(`ROLLBACK TO SAVEPOINT ${name}`);
      this.#database.run(`RELEASE SAVEPOINT ${name}`);
      throw error;
    }
  }

  #assertActive(token: symbol): void {
    if (this.#activeToken !== token) throw new DataError('invalid_data', INACTIVE);
  }

  /** Rolls back after a callback or COMMIT failure. A failed rollback leaves the connection's
   *  transaction state unknown, so it is normalized and permanently rejects future owner work
   *  instead of merely logging and letting later statements inherit that unknown state. */
  #rollback(): DataError | undefined {
    try {
      this.#database.run('ROLLBACK');
      return undefined;
    } catch (rollbackError) {
      const error =
        rollbackError instanceof DataError
          ? rollbackError
          : rollbackError instanceof SQLiteError
            ? sqliteError(rollbackError)
            : new DataError('invalid_data', 'SQLite ROLLBACK cleanup failed', {
                cause: rollbackError,
              });
      this.#unusable = error;
      return error;
    }
  }
}

export type { SqliteStatement, SqliteTransaction };
export { SqliteTransactionOwner };
