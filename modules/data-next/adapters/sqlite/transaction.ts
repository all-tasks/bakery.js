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
 *  for the same connection cannot exist. Concurrent callers on the same session are queued and run
 *  their `BEGIN IMMEDIATE` transactions one at a time - SQLite only ever has one writer per
 *  connection, so serializing here is what lets `Promise.all([a.run(), b.run()])` on one `Data`
 *  succeed instead of racing the connection's transaction state. */
class SqliteTransactionOwner {
  #activeToken: symbol | undefined;
  #database: Database;
  #queue: Promise<void> = Promise.resolve();
  #reentrancy = new AsyncLocalStorage<symbol>();

  constructor(database: Database) {
    this.#database = database;
  }

  /** Runs `operation` in one `BEGIN IMMEDIATE` transaction. It commits only after the operation
   *  settles; any rejection - including one raised after an `await` - rolls the whole transaction
   *  back. Every handle created here is invalid once this promise settles.
   *
   *  A call made from outside any currently-running `operation` (a separate `Data.create()` call
   *  racing another, say) is queued behind the active transaction and runs once its turn comes -
   *  it is concurrent, not nested. A call made from inside a currently-running `operation` (the
   *  same logical call stack, `AsyncLocalStorage`-tracked across `await`) is true reentrancy on
   *  one connection that can never hold two open transactions, so it is rejected immediately. */
  async run<T>(operation: TransactionOperation<T>): Promise<T> {
    if (this.#reentrancy.getStore() !== undefined) {
      throw new DataError('invalid_data', 'nested SQLite transactions are not supported');
    }
    const token = Symbol('sqlite transaction');
    const turn = this.#queue.then(() =>
      this.#reentrancy.run(token, () => this.#execute(token, operation)),
    );
    this.#queue = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  async #execute<T>(token: symbol, operation: TransactionOperation<T>): Promise<T> {
    let began = false;
    try {
      this.#database.run('BEGIN IMMEDIATE');
      began = true;
      this.#activeToken = token;
      const transaction = new SqliteTransaction(this.#database, () => this.#assertActive(token));
      const result = await operation(transaction);
      this.#database.run('COMMIT');
      return result;
    } catch (error) {
      if (began && !this.#rollback()) {
        // The connection never returned to a known state, so surface the error the caller produced
        // instead of a mapping of it.
        throw error;
      }
      // Gate on `instanceof SQLiteError` - the driver's own error class - rather than a `code`
      // prefix: Bun leaves `code` undefined for syntax errors and missing tables, so a prefix check
      // let those slip through unmapped while `sqliteError()`'s own fallback happily maps anything.
      // Reusing the same class check the driver itself uses keeps this catch and `sqliteError()`
      // agreeing on what counts as "from SQLite" instead of running two different judgments.
      throw error instanceof SQLiteError ? sqliteError(error) : error;
    } finally {
      this.#activeToken = undefined;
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

  /** Rolls back and reports whether the connection returned to a known state. The callback's own
   *  error always survives; a rollback failure is recorded here, never rethrown in its place. Not
   *  part of the public contract - a caller handed a `SqliteTransaction` has no way to reach the
   *  owner behind it, so only `#execute()` can ever roll back. */
  #rollback(): boolean {
    try {
      this.#database.run('ROLLBACK');
      return true;
    } catch (rollbackError) {
      console.warn('data-next: sqlite ROLLBACK failed; connection state is unknown', rollbackError);
      return false;
    }
  }
}

export type { SqliteStatement, SqliteTransaction };
export { SqliteTransactionOwner };
