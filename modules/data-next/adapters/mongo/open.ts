// Establishes a MongoDB session for one Data instance and composes its private ModelStore seam plus
// the managed native facade - the same "open.ts only loads/configures the driver and composes
// ports" contract the PostgreSQL adapter's own open.ts follows. "mongodb" is an optional peer
// dependency (see package.json): it is loaded with a dynamic `import()`, so a consumer who never
// configures a `mongo` dialect Data instance never needs it installed, and a consumer who does gets
// a `DataError('unsupported')` naming the missing package and the install command instead of a raw
// module-resolution crash.

import { DataError } from '../../errors.js';
import type {
  BackendSession,
  ModelStore,
  NormalizedModelDefinition,
} from '../../internal/ports.js';
import type { MongoConfig } from '../../types.js';
import { mongoError } from './errors.js';
import type { MongoDbLike } from './native.js';
import { buildMongoNative } from './native.js';
import { buildReadPort, type MongoCollectionLike } from './read.js';
import { ensure } from './schema.js';
import { buildWritePort, type MongoWriteCollectionLike } from './write.js';

interface MongoCollectionHandle extends MongoCollectionLike, MongoWriteCollectionLike {
  createIndex(
    spec: Record<string, 1>,
    options: { readonly unique: boolean; readonly name: string },
  ): Promise<string>;
  listIndexes(): {
    toArray(): Promise<{ readonly key: Record<string, unknown>; readonly unique?: boolean }[]>;
  };
}
interface MongoDatabaseHandle extends MongoDbLike {
  collection(name: string): MongoCollectionHandle;
  command(command: Record<string, unknown>): Promise<Record<string, unknown>>;
}
interface MongoClientLike {
  connect(): Promise<unknown>;
  close(): Promise<void>;
  db(name: string): MongoDatabaseHandle;
}
interface MongoDriverModule {
  MongoClient: new (url: string) => MongoClientLike;
}

function buildStore(db: MongoDatabaseHandle, definition: NormalizedModelDefinition): ModelStore {
  const collection = db.collection(definition.storage);
  const read = buildReadPort(collection, definition);
  const write = buildWritePort(collection, definition);
  return Object.freeze({
    prepare: () => ensure(db, definition),
    find: read.find,
    count: read.count,
    exists: read.exists,
    insert: write.insert,
    updateById: write.updateById,
    removeById: write.removeById,
  });
}

async function loadDriver(): Promise<MongoDriverModule> {
  try {
    return (await import('mongodb')) as unknown as MongoDriverModule;
  } catch (error) {
    throw new DataError(
      'unsupported',
      'MongoDB support requires the optional "mongodb" package. Install it with: bun add mongodb',
      { cause: error },
    );
  }
}

/** Establishes a MongoDB connection and wraps it in a `BackendSession`. Connects and pings before
 *  returning, matching the PostgreSQL adapter's own `SELECT 1` probe, so a bad URL or unreachable
 *  server fails `open()` itself instead of surfacing on the first model command. A connection
 *  failure here is routed through `mongoError()` like every other adapter call site - an invalid
 *  port or unreachable host must reject with a portable `DataError` (`not_connected`/`busy`), never
 *  a raw driver `MongoServerSelectionError`. */
async function openMongoSession(
  config: MongoConfig,
): Promise<Extract<BackendSession, { readonly kind: 'mongo' }>> {
  const { MongoClient } = await loadDriver();
  const client = new MongoClient(config.url);
  try {
    await client.connect();
    await client.db(config.database).command({ ping: 1 });
  } catch (error) {
    await client.close().catch(() => {});
    throw mongoError(error);
  }
  const db = client.db(config.database);
  return Object.freeze({
    kind: 'mongo' as const,
    raw: client,
    native: buildMongoNative(db),
    bindModel: (definition: NormalizedModelDefinition) => buildStore(db, definition),
    close: () => client.close(),
  });
}

export { openMongoSession };
