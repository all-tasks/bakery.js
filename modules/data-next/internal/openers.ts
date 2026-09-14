// Internal dialect -> opener registry. `Data.ts` calls `establishSession()` to turn a validated
// `DataConfig` into a `BackendSession`; the registry is deliberately not part of the public barrel
// (`index.ts` never re-exports this file). `setOpenerForTesting()` lets a test substitute a fake
// opener for one dialect - the one seam architecture verification allows a fake at - so integration
// tests can exercise the real `Data` lifecycle and native facade end to end without a real driver.
// Tests reach it with a relative import, the same way this file reaches `../adapters/sqlite/open.js`
// - never through the public `#modules/data-next` import alias.

import { openMongoSession } from '../adapters/mongo/open.js';
import { openPostgresSession } from '../adapters/postgres/open.js';
import { openSqliteSession } from '../adapters/sqlite/open.js';
import { DataError } from '../errors.js';
import type { DataConfig, MongoConfig, PostgresConfig, SqliteConfig } from '../types.js';
import type { BackendSession } from './ports.js';

type Opener = (config: DataConfig) => Promise<BackendSession>;

const openers = new Map<string, Opener>([
  ['sqlite', (config) => openSqliteSession(config as SqliteConfig)],
  ['postgres', (config) => openPostgresSession(config as PostgresConfig)],
  ['mongo', (config) => openMongoSession(config as MongoConfig)],
]);

function establishSession(config: DataConfig): Promise<BackendSession> {
  const opener = openers.get(config.dialect);
  if (!opener) {
    throw new DataError('unsupported', `Data dialect "${config.dialect}" is not implemented yet`);
  }
  return opener(config);
}

/** Test-only seam: temporarily replaces the opener registered for `dialect` and returns a restore
 *  function. Not exported from `index.ts` - a test reaches this file directly. */
function setOpenerForTesting(dialect: string, opener: Opener): () => void {
  const previous = openers.get(dialect);
  openers.set(dialect, opener);
  return () => {
    if (previous) {
      openers.set(dialect, previous);
    } else {
      openers.delete(dialect);
    }
  };
}

export type { Opener };
export { establishSession, setOpenerForTesting };
