import type { Database, SQLQueryBindings, Statement } from 'bun:sqlite';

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
 *  for the same connection cannot exist. */
class SqliteTransactionOwner {
  #activeToken: symbol | undefined;
  #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  /** Runs `operation` in one `BEGIN IMMEDIATE` transaction. It commits only after the operation
   *  settles; any rejection - including one raised after an `await` - rolls the whole transaction
   *  back. Every handle created here is invalid once this promise settles. */
  async run<T>(operation: TransactionOperation<T>): Promise<T> {
    if (this.#activeToken !== undefined) {
      throw new DataError('invalid_data', 'nested SQLite transactions are not supported');
    }
    const token = Symbol('sqlite transaction');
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
      if (began && !this.rollback()) {
        // The connection never returned to a known state, so surface the error the caller produced
        // instead of a mapping of it.
        throw error;
      }
      if (error instanceof DataError || !isSqliteDriverError(error)) throw error;
      throw sqliteError(error);
    } finally {
      this.#activeToken = undefined;
    }
  }

  #assertActive(token: symbol): void {
    if (this.#activeToken !== token) throw new DataError('invalid_data', INACTIVE);
  }

  /** Rolls back and reports whether the connection returned to a known state. The callback's own
   *  error always survives; a rollback failure is recorded here, never rethrown in its place. */
  rollback(): boolean {
    try {
      this.#database.run('ROLLBACK');
      return true;
    } catch (rollbackError) {
      console.warn('data-next: sqlite ROLLBACK failed; connection state is unknown', rollbackError);
      return false;
    }
  }
}

function isSqliteDriverError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('SQLITE_')
  );
}

export type { SqliteStatement, SqliteTransaction };
export { SqliteTransactionOwner };
