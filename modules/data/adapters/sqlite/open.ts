// Establishes a `bun:sqlite` session for one Data instance and composes its private ModelStore
// seam plus the managed native SQL facade. `open.ts` only loads/configures the driver and composes
// ports; it must never grow CRUD or native-SQL logic itself - see write.ts/read.ts/native.ts.
//
// `bun:sqlite` is loaded with a dynamic import (value-level) behind a type-only import (type-
// level, erased at compile time) so this file never forces a top-level `bun:sqlite` resolution -
// only `openSqliteSession()` calling it does, and only Bun ever calls that.

import type { Database as SqliteDatabase } from 'bun:sqlite';

import type {
  BackendSession,
  ModelStore,
  NormalizedModelDefinition,
} from '../../internal/ports.js';
import type { SqliteConfig } from '../../types.js';
import { buildSqliteNative } from './native.js';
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

// Deliberately a pure pass-through: `find`/`count`/`exists` accept only an already-resolved
// `ResolvedQuery`/`WhereClause` (see internal/ports.ts's `ModelStore`). Query resolution against
// public, unknown-shaped input happens exactly once, in `Model` (see ../../Model.ts) - this store
// must never parse a raw query itself, or a future PostgreSQL/Mongo adapter would each have to
// reimplement the same public-facing parsing rules.
function buildStore(
  database: SqliteDatabase,
  definition: NormalizedModelDefinition,
  transactions: SqliteTransactionOwner,
): ModelStore {
  const read = buildReadPort(database, definition);
  const write = buildWritePort(definition, transactions);
  return Object.freeze({
    prepare: () => ensure(database, definition, transactions),
    find: read.find,
    count: read.count,
    exists: read.exists,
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
    native: buildSqliteNative(transactions),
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
