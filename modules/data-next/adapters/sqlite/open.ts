// Establishes a `bun:sqlite` session for one Data instance and composes its private ModelStore
// seam. The store composes prepare/read/write; managed-native operations remain honest unsupported
// placeholders. `open.ts` only loads/configures the driver and composes ports; it must never grow
// CRUD logic itself.
//
// `bun:sqlite` is loaded with a dynamic import (value-level) behind a type-only import (type-
// level, erased at compile time) so this file never forces a top-level `bun:sqlite` resolution -
// only `openSqliteSession()` calling it does, and only Bun ever calls that.

import type { Database as SqliteDatabase } from 'bun:sqlite';

import { DataError } from '../../errors.js';
import type {
  BackendSession,
  ModelStore,
  NormalizedModelDefinition,
  SqlNative,
} from '../../internal/ports.js';
import { resolveQuery, resolveWhere } from '../../internal/query.js';
import type { SqliteConfig } from '../../types.js';
import { buildReadPort } from './read.js';
import { ensure } from './schema.js';
import { SqliteTransactionOwner } from './transaction.js';
import { buildWritePort } from './write.js';

/** The session `openSqliteSession()` returns. `transactionOwner()` is an internal seam: it hands
 *  back the one owner `bindModel()` injects into every ModelStore of this session, so tests (and
 *  INC-5's managed native SQL) reuse that owner instead of building a second transaction
 *  coordinator over the same connection. Neither this type nor `openSqliteSession` is reachable
 *  from the public barrel (`index.ts`). */
type SqliteSession = Extract<BackendSession, { readonly kind: 'sqlite' }> & {
  transactionOwner(): SqliteTransactionOwner;
};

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

function buildStore(
  database: SqliteDatabase,
  definition: NormalizedModelDefinition,
  transactions: SqliteTransactionOwner,
): ModelStore {
  const read = buildReadPort(database, definition);
  const write = buildWritePort(definition, transactions);
  return Object.freeze({
    prepare: () => ensure(database, definition, transactions),
    async find(query: unknown) {
      return read.find(resolveQuery(definition, query));
    },
    async count(where: unknown) {
      return read.count(resolveWhere(definition, where));
    },
    async exists(where: unknown) {
      return read.exists(resolveWhere(definition, where));
    },
    insert: write.insert,
    updateById: write.updateById,
    removeById: write.removeById,
  });
}

/** Establishes a `bun:sqlite` connection and wraps it in a `BackendSession`. `config.file`
 *  defaults to `:memory:` (no file left on disk) when omitted. */
async function openSqliteSession(config: SqliteConfig): Promise<SqliteSession> {
  const { Database } = await import('bun:sqlite');
  const database: SqliteDatabase = new Database(config.file ?? ':memory:');
  const transactions = new SqliteTransactionOwner(database);

  return Object.freeze({
    kind: 'sqlite' as const,
    native: buildNative(),
    raw: database,
    transactionOwner: () => transactions,
    bindModel: (definition: NormalizedModelDefinition) =>
      buildStore(database, definition, transactions),
    async close(): Promise<void> {
      database.close();
    },
  });
}

export type { SqliteSession };
export { openSqliteSession };
