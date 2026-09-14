// Lifecycle-owned native facades: what `Data#native` returns for each dialect. Each method call
// goes through `DataLifecycle` itself - acquiring a lease, checking the gate, and releasing in
// `finally` (or, for a synchronous method, `requireSession()`'s one-shot check) - rather than
// reading the session once and handing out its raw `native` object. That is what makes a handle
// obtained while `open` safe to reuse after `close()` starts: every call re-checks the gate,
// instead of only the one `data.native` read that produced the handle.
//
// `ManagedSqlNative` (`sqlite`/`postgres`, both declaring the same `SqlNative` shape):
// `transaction()` passes the lease-held `withSession()` call straight through to the session's own
// `native.transaction()`, so the lease covers the entire callback, not just the call that starts it.
//
// `ManagedMongoNative` (`mongo`): `collection()` is synchronous by contract (see
// adapters/mongo/native.ts's header) - a lease-gated, necessarily async `withSession()` call
// cannot honor that, so it re-checks the same synchronous `requireSession()` gate `Data#raw` uses
// instead, on every call, rather than caching a handle. `command()` stays async and goes through
// `withSession()` like the SQL facade's methods.

import type { DataLifecycle } from './lifecycle.js';
import { assertNativeParams, assertNativeSql } from './nativeArgs.js';
import type { BackendSession, MongoNative, SqlNative } from './ports.js';

function asSqlNative(session: BackendSession): SqlNative {
  if (session.kind === 'mongo') {
    throw new Error('internal error: SQL native facade received a mongo session');
  }
  return session.native;
}

function asMongoNative(session: BackendSession): MongoNative {
  if (session.kind !== 'mongo') {
    throw new Error('internal error: Mongo native facade received a non-mongo session');
  }
  return session.native;
}

class ManagedSqlNative implements SqlNative {
  readonly #lifecycle: DataLifecycle;

  constructor(lifecycle: DataLifecycle) {
    this.#lifecycle = lifecycle;
  }

  /** Validates `sql`/`params` before acquiring a session lease, so a bad argument throws
   *  synchronously - matching the adapter facade's own contract (see adapters/sqlite/native.ts) -
   *  instead of becoming a rejected promise from inside `withSession()`'s async boundary. */
  query(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    assertNativeSql(sql);
    assertNativeParams(params);
    return this.#lifecycle.withSession((session) => asSqlNative(session).query(sql, params));
  }

  run(sql: string, params?: readonly unknown[]): Promise<void> {
    assertNativeSql(sql);
    assertNativeParams(params);
    return this.#lifecycle.withSession((session) => asSqlNative(session).run(sql, params));
  }

  transaction<T>(fn: (tx: SqlNative) => Promise<T>): Promise<T> {
    return this.#lifecycle.withSession((session) => asSqlNative(session).transaction(fn));
  }
}

/** `Data#native` for the `mongo` dialect. `collection()` re-checks `DataLifecycle#requireSession()`
 *  synchronously on every call instead of caching the live driver `Collection` it returns - the
 *  same gate `Data#raw` uses - so a handle obtained while `open` is rejected the same way a fresh
 *  access would be once `close()` starts. `command()` acquires a lease across the whole async call
 *  like `ManagedSqlNative#run()` does. */
class ManagedMongoNative implements MongoNative {
  readonly #lifecycle: DataLifecycle;

  constructor(lifecycle: DataLifecycle) {
    this.#lifecycle = lifecycle;
  }

  collection(name: string): unknown {
    return asMongoNative(this.#lifecycle.requireSession()).collection(name);
  }

  command(command: Readonly<Record<string, unknown>>): Promise<unknown> {
    return this.#lifecycle.withSession((session) => asMongoNative(session).command(command));
  }
}

export { ManagedMongoNative, ManagedSqlNative };
