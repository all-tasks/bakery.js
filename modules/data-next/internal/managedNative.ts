// Lifecycle-owned SQL native facade: what `Data#native` returns for the `sqlite`/`postgres`
// dialects (both declare the same `SqlNative` shape). Each method call goes through
// `DataLifecycle#withSession()` itself - acquiring a lease, checking the gate, and releasing in
// `finally` - rather than reading the session once and handing out its raw `native` object. That is
// what makes a handle obtained while `open` safe to reuse after `close()` starts: every call
// re-checks the gate, instead of only the one `data.native` read that produced the handle.
// `transaction()` passes the lease-held `withSession()` call straight through to the session's own
// `native.transaction()`, so the lease covers the entire callback, not just the call that starts it.
//
// `mongo` has no equivalent here: its `MongoNative.collection()` is synchronous by contract, which
// a lease-gated (necessarily async) facade cannot honor, and `establishSession()` (see
// ./openers.ts) does not implement `mongo` yet - `open()` always rejects first, so `Data#native`
// can never actually be read for a mongo-dialect instance. `Data.ts` builds a plain
// always-`unsupported` stand-in for that case instead of a facade here.

import type { DataLifecycle } from './lifecycle.js';
import { assertNativeParams, assertNativeSql } from './nativeArgs.js';
import type { BackendSession, SqlNative } from './ports.js';

function asSqlNative(session: BackendSession): SqlNative {
  if (session.kind === 'mongo') {
    throw new Error('internal error: SQL native facade received a mongo session');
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

export { ManagedSqlNative };
