// Establishes a `bun:sqlite` session for one Data instance: connection creation, and the raw/
// native shapes a `BackendSession` exposes. Schema inspection, reads, writes, and transactions are
// a later increment - `native.query/run/transaction` and `bindModel()` below are stubs that throw
// `DataError('unsupported')` until that lands. `open.ts` only loads/configures the driver and
// composes the session object; it must never grow CRUD logic itself.
//
// `bun:sqlite` is loaded with a dynamic import (value-level) behind a type-only import (type-
// level, erased at compile time) so this file never forces a top-level `bun:sqlite` resolution -
// only `openSqliteSession()` calling it does, and only Bun ever calls that.

import type { Database as SqliteDatabase } from 'bun:sqlite';

import { DataError } from '../../errors.js';
import type { BackendSession, SqlNative } from '../../internal/ports.js';
import type { SqliteConfig } from '../../types.js';

function notImplemented(operation: string): never {
  throw new DataError(
    'unsupported',
    `Data native.${operation}() is not implemented yet (planned for a later data-next increment)`,
  );
}

// `SqlNative`'s methods are declared `Promise`-returning (see internal/ports.ts), so the stub
// rejects rather than throwing synchronously - a caller doing `await data.native.query(...)` gets
// a rejected promise either way, but one that does not also break a bare (non-awaited) call.
function buildNative(): SqlNative {
  return {
    query: async () => notImplemented('query'),
    run: async () => notImplemented('run'),
    transaction: async () => notImplemented('transaction'),
  };
}

/** Establishes a `bun:sqlite` connection and wraps it in a `BackendSession`. `config.file`
 *  defaults to `:memory:` (no file left on disk) when omitted. */
async function openSqliteSession(config: SqliteConfig): Promise<BackendSession> {
  const { Database } = await import('bun:sqlite');
  const database: SqliteDatabase = new Database(config.file ?? ':memory:');

  return Object.freeze({
    kind: 'sqlite' as const,
    native: buildNative(),
    raw: database,
    bindModel: () => notImplemented('bindModel'),
    async close(): Promise<void> {
      database.close();
    },
  });
}

export { openSqliteSession };
