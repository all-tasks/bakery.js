// Managed native SQL facade for SQLite: what `openSqliteSession()` installs as the session's
// `native`. Every statement runs through the session's one `SqliteTransactionOwner` (see
// transaction.ts) - there is no second transaction coordinator here, so a plain `query()`/`run()`
// call and a model write can never disagree about what "the current transaction" is. Top-level
// `query()`/`run()` go through the owner's autocommit channel (`runAutocommit()`), not `run()`: they
// queue behind whatever transaction is open on this connection but never open one of their own, so
// driver-native autocommit statements illegal inside a transaction (e.g. `VACUUM`) still work. A
// `transaction()` callback receives a facade built directly over the owner's own handle rather than
// calling `owner.run()` again per statement inside it; only a genuine second `transaction()` call
// (true reentrancy, including one made through `Data#native` instead of the callback's `tx`) goes
// back through `owner.run()`, which is what makes it throw the same "nested transactions are not
// supported" error a nested model write already does (see transaction.ts).
//
// Every SQL error - from a top-level `query()`/`run()` or from a statement run through `tx` inside
// `transaction()` - passes through the same `sqliteError()` mapping at the point the driver is
// touched, so the same bad SQL always maps to the same `DataError` code regardless of which of the
// three methods ran it; a non-driver error (a validation `TypeError`, a stale-handle `DataError`, or
// the callback's own thrown error - including a `SQLiteError` the callback raised itself) is never
// touched by that mapping and reaches the caller unchanged (see transaction.ts's `#execute()`).

import type { SQLQueryBindings } from 'bun:sqlite';

import { assertNativeParams, assertNativeSql } from '../../internal/nativeArgs.js';
import type { SqlNative } from '../../internal/ports.js';
import { sqliteError } from './errors.js';
import type { SqliteTransaction, SqliteTransactionOwner } from './transaction.js';

function assertBinding(value: unknown, index: number): SQLQueryBindings {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(`native SQL parameter at index ${index} has an unsupported type`);
}

/** Validates params synchronously - a non-array `params` (checked by the shared
 *  `assertNativeParams()`) or, for each element, an unbindable value throws before any driver call
 *  is scheduled, matching `query()`/`run()`'s contract that argument mistakes fail synchronously
 *  rather than as a rejected promise. */
function toBindings(params: readonly unknown[] | undefined): SQLQueryBindings[] {
  assertNativeParams(params);
  if (params === undefined) return [];
  return params.map((value, index) => assertBinding(value, index));
}

function queryOnHandle(
  handle: SqliteTransaction,
  sql: string,
  bindings: SQLQueryBindings[],
): readonly Record<string, unknown>[] {
  try {
    return Object.freeze(handle.query(sql).all(...bindings));
  } catch (error) {
    throw sqliteError(error);
  }
}

function runOnHandle(handle: SqliteTransaction, sql: string, bindings: SQLQueryBindings[]): void {
  try {
    handle.run(sql, bindings);
  } catch (error) {
    throw sqliteError(error);
  }
}

/** The facade handed to a `transaction()` callback. `query()`/`run()` run directly against the
 *  owner's live handle - not `owner.run()` again - so they participate in the already-open
 *  transaction instead of being rejected as reentrant. Driver errors are converted to rejections
 *  (not synchronous throws) via `Promise.resolve().then()`, matching the top-level facade's async
 *  error contract even though `bun:sqlite` itself runs synchronously. A second `.transaction()`
 *  call from in here does go back through `owner.run()`, so it hits the real reentrancy guard. */
function buildTransactionFacade(
  handle: SqliteTransaction,
  transactions: SqliteTransactionOwner,
): SqlNative {
  return {
    query(sql, params) {
      assertNativeSql(sql);
      const bindings = toBindings(params);
      return Promise.resolve().then(() => queryOnHandle(handle, sql, bindings));
    },
    run(sql, params) {
      assertNativeSql(sql);
      const bindings = toBindings(params);
      return Promise.resolve().then(() => runOnHandle(handle, sql, bindings));
    },
    // `async` (rather than a synchronous body returning `transactions.run(...)`) on purpose: it
    // turns `handle.assertActive()`'s synchronous throw into a rejected promise, matching
    // query()/run()'s async stale-handle contract instead of throwing before the caller ever gets
    // a promise to await. `handle` may be a stale reference kept past its transaction's
    // commit/rollback - checking the same generation guard query()/run() already check, before
    // ever reaching the owner, is what stops a settled `tx` from opening a brand new transaction
    // (see transaction.ts's `assertActive()`).
    async transaction(fn) {
      handle.assertActive();
      return transactions.run((nested) => fn(buildTransactionFacade(nested, transactions)));
    },
  };
}

/** Builds the `SqlNative` facade `openSqliteSession()` installs as the session's `native`. Takes
 *  the session's own `SqliteTransactionOwner` rather than constructing one, so managed native SQL
 *  and model writes share the sole transaction coordinator for this connection (see this file's
 *  header and `open.ts`'s `transactionOwner()`). Top-level `query()`/`run()` go through
 *  `runAutocommit()`, not `run()`: they still queue behind whatever transaction is open on this
 *  connection, but do not open one of their own, so driver-native autocommit statements illegal
 *  inside a transaction (e.g. `VACUUM`) work the same way they would on a bare `bun:sqlite`
 *  connection. Only an explicit `transaction()` call opens a real `BEGIN`/`COMMIT`. */
function buildSqliteNative(transactions: SqliteTransactionOwner): SqlNative {
  return {
    query(sql, params) {
      assertNativeSql(sql);
      const bindings = toBindings(params);
      return transactions.runAutocommit((handle) => queryOnHandle(handle, sql, bindings));
    },
    run(sql, params) {
      assertNativeSql(sql);
      const bindings = toBindings(params);
      return transactions.runAutocommit((handle) => runOnHandle(handle, sql, bindings));
    },
    transaction(fn) {
      return transactions.run((handle) => fn(buildTransactionFacade(handle, transactions)));
    },
  };
}

export { buildSqliteNative };
