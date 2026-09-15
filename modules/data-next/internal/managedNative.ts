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
// instead. That gate alone only protects the `collection()` call itself, though: the live driver
// `Collection` it returns exposes many methods (`find`, `insertOne`, ...), and a caller that stores
// that reference and calls a method on it later - after `close()` - would otherwise reach the raw
// driver directly, no gate in between. `collection()` therefore wraps the raw handle in a `Proxy`
// that re-checks `requireSession()` on every method call, not just the one that obtained the
// handle - a cached reference is exactly as gated as a fresh `data.native.collection(name)` call
// would be. `command()` stays async and goes through `withSession()` like the SQL facade's methods.
//
// Not every gated method is async, though: `find()`/`aggregate()`/`listIndexes()` return a cursor
// *synchronously* - the query only runs once the cursor is iterated (`toArray()`, `next()`, ...).
// A gate failure can only surface once that terminal call actually happens, not at the sync
// cursor-factory call itself - returning a rejected `Promise` from `find()` would silently change
// its return shape (a `Promise` has no `.toArray()`, so `find({}).toArray()` would throw a raw
// `TypeError` before the gate's own `DataError` is ever seen). `#gated()` therefore always runs the
// real method first (confirmed empirically never to throw synchronously here, closed session or
// not) and only inspects its result: a non-thenable result (a cursor) is recursively gated so
// chaining keeps working (`find(...).sort(...)`), and a thenable result is where a closed gate
// actually substitutes the lifecycle's own `DataError` for whatever the driver settled with - the
// one point where surfacing the gate's rejection cannot change the call's return shape.

import type { DataLifecycle } from './lifecycle.js';
import { assertNativeParams, assertNativeSql } from './nativeArgs.js';
import type { BackendSession, MongoNative, SqlNative } from './ports.js';

function asSqlNative(session: BackendSession): SqlNative {
  if (session.kind === 'mongo') {
    throw new Error('internal error: SQL native facade received a mongo session');
  }
  return session.native;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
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
   *  synchronously - matching the SQLite adapter's own native.ts contract - instead of becoming a
   *  rejected promise from inside `withSession()`'s async boundary. */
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
    const raw = asMongoNative(this.#lifecycle.requireSession()).collection(name);
    return this.#gated(raw);
  }

  command(command: Readonly<Record<string, unknown>>): Promise<unknown> {
    return this.#lifecycle.withSession((session) => asMongoNative(session).command(command));
  }

  /** Wraps a live driver handle in a `Proxy` that re-checks `requireSession()` on every method
   *  call, rather than only at the moment `collection()` produced the handle - see this class's
   *  header. Methods run with `this` bound to the raw `target`, never the proxy, so a driver method
   *  relying on its own private fields/internal slots still works exactly as it would unwrapped.
   *  Non-function properties and non-object handles pass through untouched.
   *
   *  The real method always runs first, gate or no gate: a cursor-factory call (`find()`,
   *  `aggregate()`, `listIndexes()`) never touches the network - it is inert until iterated - and
   *  the driver confirmed empirically to never throw synchronously from any of these methods even
   *  on an already-closed client, only reject once a terminal call (`toArray()`, `next()`, ...)
   *  actually runs. That result tells us, after the fact, whether this call was sync (a non-thenable
   *  object - a cursor - is recursively gated so a handle obtained before `close()` stays exactly as
   *  gated afterward as a fresh call would be) or async (thenable): only a thenable result is a
   *  point where a gate failure can actually surface without changing the driver's own return shape,
   *  so only there does `requireSession()` get checked, discarding the real (possibly raw,
   *  un-normalized) settlement in favor of the lifecycle's own `DataError` - the real promise is
   *  still given a no-op handler so a discarded rejection never becomes unhandled. */
  #gated(target: unknown): unknown {
    if (typeof target !== 'object' || target === null) return target;
    const lifecycle = this.#lifecycle;
    const gate = this;
    return new Proxy(target, {
      get(source, property, receiver) {
        const value = Reflect.get(source, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, source, args);
          if (!isThenable(result)) return gate.#gated(result);
          try {
            lifecycle.requireSession();
          } catch (error) {
            result.then(
              () => {},
              () => {},
            );
            return Promise.reject(error);
          }
          return result;
        };
      },
    });
  }
}

export { ManagedMongoNative, ManagedSqlNative };
