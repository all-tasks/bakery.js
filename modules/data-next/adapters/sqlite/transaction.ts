import type { Database } from 'bun:sqlite';

import { DataError } from '../../errors.js';
import { sqliteError } from './errors.js';

/** Owns the sole connection-local transaction state for both model writes and future native SQL. */
class SqliteTransactionOwner {
  #active = false;
  #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  run<T>(operation: () => T): T {
    if (this.#active)
      throw new DataError('invalid_data', 'nested SQLite transactions are not supported');
    this.#active = true;
    try {
      this.#database.run('BEGIN IMMEDIATE');
      const result = operation();
      this.#database.run('COMMIT');
      return result;
    } catch (error) {
      this.rollback();
      if (error instanceof DataError || !isSqliteDriverError(error)) throw error;
      throw sqliteError(error);
    } finally {
      this.#active = false;
    }
  }

  rollback(): void {
    try {
      this.#database.run('ROLLBACK');
    } catch {
      // BEGIN can fail before a transaction exists; preserve the original error.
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

export { SqliteTransactionOwner };
