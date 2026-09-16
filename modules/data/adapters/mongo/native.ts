// Managed native facade for MongoDB: what `openMongoSession()` installs as the session's `native`
// (see internal/ports.ts's `MongoNative`). `collection()` is synchronous by contract - it hands
// back the live driver `Collection` reference directly, the same "final escape hatch" role
// `data.raw` plays for SQL adapters - so it cannot itself hold an async lease; the lifecycle gate
// around it lives one layer up, in internal/managedNative.ts's `ManagedMongoNative`, which re-checks
// `DataLifecycle#requireSession()` (the same synchronous gate `Data#raw` uses) on every call rather
// than caching a handle. `command()` stays async and normalizes driver failures through
// `mongoError()`, matching `SqlNative#run()`'s error contract.

import type { MongoNative } from '../../internal/ports.js';
import { mongoError } from './errors.js';

interface MongoDbLike {
  collection(name: string): unknown;
  command(command: Record<string, unknown>): Promise<unknown>;
}

function assertCollectionName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new TypeError('MongoDB native collection name must be a non-empty string');
  }
}

function assertCommand(command: unknown): asserts command is Record<string, unknown> {
  if (typeof command !== 'object' || command === null || Array.isArray(command)) {
    throw new TypeError('MongoDB native command must be an object');
  }
}

function buildMongoNative(db: MongoDbLike): MongoNative {
  return {
    collection(name: string): unknown {
      assertCollectionName(name);
      return db.collection(name);
    },
    async command(command: Readonly<Record<string, unknown>>): Promise<unknown> {
      assertCommand(command);
      try {
        return await db.command(command);
      } catch (error) {
        throw mongoError(error);
      }
    },
  };
}

export type { MongoDbLike };
export { buildMongoNative };
