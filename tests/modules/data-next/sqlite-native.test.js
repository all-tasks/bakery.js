// Behavior contract for modules/data-next's INC-5 managed native SQL on SQLite: real `query()`/
// `run()`/`transaction()` execution, synchronous parameter validation, transaction commit/rollback
// (including that a callback's own thrown error survives unchanged), stale-handle rejection,
// nested-transaction rejection (INC-4 policy, exercised both via the callback's own `tx` and via
// the top-level facade reached from inside the callback), consistent error normalization across
// all three methods, a real cross-connection busy lock, and - the two INC-4-review-mandated
// prerequisites for this increment - proof that native SQL shares the session's single transaction
// owner with model writes, and the real `Data` lifecycle gating (closing/close/cached-handle) for
// the real implementation rather than the stub it replaces.
//
// Framework: bun:test - run with
//   bun test tests/modules/data-next/sqlite-native.test.js

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteSession } from '../../../modules/data-next/adapters/sqlite/open.js';
import { SqliteTransactionOwner } from '../../../modules/data-next/adapters/sqlite/transaction.js';
import Data, { DataError } from '../../../modules/data-next/index.js';

const directories = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-native-'));
  directories.push(directory);
  return join(directory, 'data.sqlite');
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Awaits `run()` and hands back the rejection, so a test can assert on the exact error object
 *  (identity, not just message) instead of letting `expect().rejects` re-wrap it. */
async function captureRejection(run) {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the operation to reject');
}

function macrotask(delayMs = 10) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

describe('query() and run() execute real SQL', () => {
  test('run() creates a table and inserts a row; query() reads it back verbatim (driver shape)', async () => {
    const session = await openSqliteSession({ name: 'exec', dialect: 'sqlite', file: fixture() });
    await session.native.run('CREATE TABLE widget (id TEXT PRIMARY KEY, active INTEGER)');
    await session.native.run('INSERT INTO widget (id, active) VALUES (?, ?)', ['w1', 1]);
    const rows = await session.native.query('SELECT * FROM widget ORDER BY id');
    expect(rows).toEqual([{ id: 'w1', active: 1 }]);
    await session.close();
  });

  test('query() maps a syntax error to invalid_data with the driver error as cause', async () => {
    const session = await openSqliteSession({ name: 'syntax', dialect: 'sqlite', file: fixture() });
    await expect(session.native.query('SELECT FROM')).rejects.toMatchObject({
      code: 'invalid_data',
      cause: expect.any(Error),
    });
    await session.close();
  });
});

describe('parameter validation is synchronous', () => {
  test('query()/run() throw synchronously for a non-string or blank sql', async () => {
    const session = await openSqliteSession({ name: 'v1', dialect: 'sqlite', file: fixture() });
    expect(() => session.native.query('')).toThrow(TypeError);
    expect(() => session.native.query('   ')).toThrow(TypeError);
    expect(() => session.native.run('')).toThrow(TypeError);
    await session.close();
  });

  test('query()/run() throw synchronously when params is not an array', async () => {
    const session = await openSqliteSession({ name: 'v2', dialect: 'sqlite', file: fixture() });
    expect(() => session.native.query('SELECT 1', 'not-array')).toThrow(TypeError);
    expect(() => session.native.run('SELECT 1', { bad: true })).toThrow(TypeError);
    await session.close();
  });

  test('query()/run() throw synchronously for an unbindable param value', async () => {
    const session = await openSqliteSession({ name: 'v3', dialect: 'sqlite', file: fixture() });
    expect(() => session.native.query('SELECT ?', [{ nested: true }])).toThrow(TypeError);
    expect(() => session.native.query('SELECT ?', [Symbol('bad')])).toThrow(TypeError);
    await session.close();
  });

  test('tx.query()/tx.run() inside a transaction validate synchronously too', async () => {
    const session = await openSqliteSession({ name: 'v4', dialect: 'sqlite', file: fixture() });
    await session.native.transaction(async (tx) => {
      expect(() => tx.query('')).toThrow(TypeError);
      expect(() => tx.run('SELECT 1', 'nope')).toThrow(TypeError);
    });
    await session.close();
  });
});

describe('the public Data#native facade validates synchronously too (P0-3)', () => {
  // `Data#native` (internal/managedNative.ts's `ManagedSqlNative`) is a different code path from
  // `session.native` above: every call goes through `DataLifecycle#withSession()`, an `async`
  // method. Before the fix this meant a bad `sql`/`params` argument only surfaced once
  // `withSession()`'s promise rejected - i.e. `data.native.query('')` looked synchronous but
  // actually returned an already-rejected promise instead of throwing. These three cases each
  // assert the call throws before any promise is even created, matching `session.native`'s
  // contract and the README's documented behavior.
  async function openedData() {
    const data = new Data({ name: 'sync-facade', dialect: 'sqlite', file: fixture() });
    await data.open();
    return data;
  }

  test('data.native.query()/run() throw synchronously for a blank sql string', async () => {
    const data = await openedData();
    expect(() => data.native.query('')).toThrow(TypeError);
    expect(() => data.native.query('   ')).toThrow(TypeError);
    expect(() => data.native.run('')).toThrow(TypeError);
    await data.close();
  });

  test('data.native.query()/run() throw synchronously for a non-string sql', async () => {
    const data = await openedData();
    expect(() => data.native.query(42)).toThrow(TypeError);
    expect(() => data.native.run(null)).toThrow(TypeError);
    await data.close();
  });

  test('data.native.query()/run() throw synchronously when params is not an array', async () => {
    const data = await openedData();
    expect(() => data.native.query('SELECT 1', 'not-array')).toThrow(TypeError);
    expect(() => data.native.run('SELECT 1', { bad: true })).toThrow(TypeError);
    await data.close();
  });
});

describe('transaction()', () => {
  test('commits when the callback resolves; writes are visible afterward', async () => {
    const session = await openSqliteSession({ name: 'commit', dialect: 'sqlite', file: fixture() });
    await session.native.run('CREATE TABLE t (id TEXT)');
    const result = await session.native.transaction(async (tx) => {
      await tx.run('INSERT INTO t (id) VALUES (?)', ['a']);
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(await session.native.query('SELECT * FROM t')).toEqual([{ id: 'a' }]);
    await session.close();
  });

  test('rolls back and rethrows the callback error unchanged (not wrapped, not swallowed)', async () => {
    const session = await openSqliteSession({
      name: 'rollback',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT)');
    class CustomFailure extends Error {}
    const failure = new CustomFailure('business rule violated');

    await expect(
      session.native.transaction(async (tx) => {
        await tx.run('INSERT INTO t (id) VALUES (?)', ['b']);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await session.native.query('SELECT * FROM t')).toEqual([]);
    await session.close();
  });

  test('rolls back after a deferred foreign-key COMMIT failure and restores autocommit', async () => {
    const data = new Data({ name: 'failed-commit', dialect: 'sqlite', file: fixture() });
    await data.open();
    data.raw.run('PRAGMA foreign_keys = ON');
    await data.native.run('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    await data.native.run(
      'CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
    );

    const error = await captureRejection(() =>
      data.native.transaction(async (tx) => {
        await tx.run('INSERT INTO child (parent_id) VALUES (?)', [1]);
      }),
    );
    expect(error).toBeInstanceOf(DataError);
    expect(error.code).toBe('invalid_data');
    expect(data.raw.inTransaction).toBe(false);
    await expect(data.native.run('VACUUM')).resolves.toBeUndefined();
    await data.close();
  });

  test('all three tx methods are stale immediately after the transaction commits (P0-2)', async () => {
    const session = await openSqliteSession({ name: 'stale', dialect: 'sqlite', file: fixture() });
    let capturedTx;
    await session.native.transaction(async (tx) => {
      capturedTx = tx;
      await tx.run('CREATE TABLE t (id TEXT)');
    });
    await expect(capturedTx.query('SELECT 1')).rejects.toMatchObject({ code: 'invalid_data' });
    await expect(capturedTx.run('SELECT 1')).rejects.toMatchObject({ code: 'invalid_data' });
    // Regression: `transaction()` used to skip the generation guard entirely and reach the owner
    // directly, so a `tx` kept past commit could open a brand new transaction instead of failing.
    await expect(capturedTx.transaction(async () => {})).rejects.toMatchObject({
      code: 'invalid_data',
    });
    await session.close();
  });

  test('all three tx methods are stale immediately after the transaction rolls back (P0-2)', async () => {
    const session = await openSqliteSession({
      name: 'stale-rollback',
      dialect: 'sqlite',
      file: fixture(),
    });
    let capturedTx;
    const failure = new Error('deliberate rollback');
    await expect(
      session.native.transaction(async (tx) => {
        capturedTx = tx;
        await tx.run('CREATE TABLE t (id TEXT)');
        throw failure;
      }),
    ).rejects.toBe(failure);

    await expect(capturedTx.query('SELECT 1')).rejects.toMatchObject({ code: 'invalid_data' });
    await expect(capturedTx.run('SELECT 1')).rejects.toMatchObject({ code: 'invalid_data' });
    await expect(capturedTx.transaction(async () => {})).rejects.toMatchObject({
      code: 'invalid_data',
    });
    // The stale handle could not have opened a new transaction: no second attempt landed.
    const tables = await session.native.query(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    expect(tables).toEqual([]);
    await session.close();
  });

  test("a second transaction() call from the callback's own tx is rejected as reentrant", async () => {
    const session = await openSqliteSession({ name: 'nested', dialect: 'sqlite', file: fixture() });
    await session.native.transaction(async (tx) => {
      await expect(tx.transaction(async () => {})).rejects.toMatchObject({
        code: 'invalid_data',
        message: expect.stringContaining('nested SQLite transactions'),
      });
    });
    await session.close();
  });

  test('the top-level facade reached from inside an active transaction is rejected the same way', async () => {
    const session = await openSqliteSession({
      name: 'nested2',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.transaction(async (tx) => {
      await tx.run('CREATE TABLE kept (id TEXT)');
      await expect(session.native.run('CREATE TABLE not_kept (id TEXT)')).rejects.toMatchObject({
        code: 'invalid_data',
        message: expect.stringContaining('nested SQLite transactions'),
      });
    });
    const tables = await session.native.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('kept', 'not_kept')",
    );
    expect(tables).toEqual([{ name: 'kept' }]);
    await session.close();
  });
});

describe('a SQLiteError the callback raises itself passes through by identity (P0-4)', () => {
  test('a real SQLiteError thrown from the transaction callback is rethrown unchanged, not remapped', async () => {
    const session = await openSqliteSession({
      name: 'callback-sqlite-error',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT)');

    // Capture a real driver error via the raw escape hatch first, so the identity check below
    // compares against an actual `SQLiteError` instance rather than a lookalike.
    let captured;
    try {
      session.raw.run('not valid sql');
    } catch (error) {
      captured = error;
    }
    expect(captured.name).toBe('SQLiteError');

    const rejection = await captureRejection(() =>
      session.native.transaction(async (tx) => {
        await tx.run('INSERT INTO t (id) VALUES (?)', ['x']);
        throw captured;
      }),
    );
    // Regression: the owner used to catch every `SQLiteError`, including one the callback threw
    // itself, and rewrite it into a `DataError('invalid_data')` - losing identity entirely.
    expect(rejection).toBe(captured);
    expect(await session.native.query('SELECT * FROM t')).toEqual([]);
    await session.close();
  });
});

describe('top-level query()/run() are autocommit, not implicitly transactional (P0-1)', () => {
  test('VACUUM succeeds through the public Data#native facade', async () => {
    const data = new Data({ name: 'vacuum', dialect: 'sqlite', file: fixture() });
    await data.open();
    await data.native.run('CREATE TABLE t (id TEXT)');
    await expect(data.native.run('VACUUM')).resolves.toBeUndefined();
    await data.close();
  });

  test('VACUUM succeeds directly on session.native too', async () => {
    const session = await openSqliteSession({
      name: 'vacuum2',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT)');
    await expect(session.native.run('VACUUM')).resolves.toBeUndefined();
    await session.close();
  });

  test('an explicit transaction queued behind a pending autocommit statement still serializes', async () => {
    const session = await openSqliteSession({
      name: 'interleave',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT)');
    const owner = session.transactionOwner();
    const order = [];

    let releaseAutocommit;
    const gate = new Promise((resolve) => {
      releaseAutocommit = resolve;
    });
    const autocommitPromise = owner.runAutocommit(async () => {
      order.push('autocommit-begin');
      await gate;
      order.push('autocommit-end');
    });
    await macrotask();

    let txStarted = false;
    const txPromise = session.native.transaction(async (tx) => {
      txStarted = true;
      order.push('tx-begin');
      await tx.run('INSERT INTO t (id) VALUES (?)', ['a']);
      order.push('tx-end');
    });
    await macrotask();
    expect(txStarted).toBe(false);

    releaseAutocommit();
    await autocommitPromise;
    await txPromise;
    expect(order).toEqual(['autocommit-begin', 'autocommit-end', 'tx-begin', 'tx-end']);
    await session.close();
  });
});

describe('error normalization is consistent across query(), run() and transaction() (INC-5 prerequisite)', () => {
  test('a missing table maps to invalid_data with a codeless driver cause and leaves data unchanged through all entry points', async () => {
    const session = await openSqliteSession({
      name: 'consistency',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT)');
    await session.native.run('INSERT INTO t (id) VALUES (?)', ['kept']);
    const badSql = 'SELECT * FROM this_table_does_not_exist';

    const fromQuery = await captureRejection(() => session.native.query(badSql));
    const fromRun = await captureRejection(() => session.native.run(badSql));
    const fromTransaction = await captureRejection(() =>
      session.native.transaction(async (tx) => tx.run(badSql)),
    );

    for (const error of [fromQuery, fromRun, fromTransaction]) {
      expect(error).toBeInstanceOf(DataError);
      expect(error.code).toBe('invalid_data');
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.code).toBeUndefined();
    }
    expect(await session.native.query('SELECT * FROM t')).toEqual([{ id: 'kept' }]);
    await session.close();
  });
});

describe('three categories of bad SQL, per entry point, leave data unchanged (P1-5)', () => {
  async function rejectionsThroughAllEntryPoints(session, sql) {
    const fromQuery = await captureRejection(() => session.native.query(sql));
    const fromRun = await captureRejection(() => session.native.run(sql));
    const fromTransaction = await captureRejection(() =>
      session.native.transaction(async (tx) => tx.run(sql)),
    );
    return { fromQuery, fromRun, fromTransaction };
  }

  test('a syntax error maps to invalid_data with a codeless driver cause, through all three entry points', async () => {
    const session = await openSqliteSession({
      name: 'syntax-all',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT)');
    await session.native.run('INSERT INTO t (id) VALUES (?)', ['kept']);

    const errors = await rejectionsThroughAllEntryPoints(session, 'not valid sql');
    for (const error of Object.values(errors)) {
      expect(error).toBeInstanceOf(DataError);
      expect(error.code).toBe('invalid_data');
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.code).toBeUndefined();
    }
    expect(await session.native.query('SELECT * FROM t')).toEqual([{ id: 'kept' }]);
    await session.close();
  });

  test('a STRICT-table type error maps to invalid_data with the driver constraint code, through all three entry points', async () => {
    const session = await openSqliteSession({
      name: 'strict-all',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER) STRICT');
    await session.native.run('INSERT INTO t (id, n) VALUES (?, ?)', ['kept', 1]);
    const badSql = "INSERT INTO t (id, n) VALUES ('new', 'not-a-number')";

    const errors = await rejectionsThroughAllEntryPoints(session, badSql);
    for (const error of Object.values(errors)) {
      expect(error).toBeInstanceOf(DataError);
      expect(error.code).toBe('invalid_data');
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.code).toBe('SQLITE_CONSTRAINT_DATATYPE');
    }
    expect(await session.native.query('SELECT * FROM t')).toEqual([{ id: 'kept', n: 1 }]);
    await session.close();
  });

  test('a unique-constraint violation via native SQL maps to unique_violation, not busy, and leaves data unchanged', async () => {
    const session = await openSqliteSession({
      name: 'unique-all',
      dialect: 'sqlite',
      file: fixture(),
    });
    await session.native.run('CREATE TABLE t (id TEXT PRIMARY KEY)');
    await session.native.run('INSERT INTO t (id) VALUES (?)', ['dup']);
    const badSql = "INSERT INTO t (id) VALUES ('dup')";

    const errors = await rejectionsThroughAllEntryPoints(session, badSql);
    for (const error of Object.values(errors)) {
      expect(error).toBeInstanceOf(DataError);
      expect(error.code).toBe('unique_violation');
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.code).toBe('SQLITE_CONSTRAINT_PRIMARYKEY');
    }
    expect(await session.native.query('SELECT * FROM t')).toEqual([{ id: 'dup' }]);
    await session.close();
  });
});

describe('a real cross-connection lock maps to busy', () => {
  test("query() and run() both map SQLITE_BUSY from another connection's lock", async () => {
    const file = fixture();
    const first = await openSqliteSession({ name: 'first', dialect: 'sqlite', file });
    const second = await openSqliteSession({ name: 'second', dialect: 'sqlite', file });
    first.raw.run('BEGIN EXCLUSIVE');
    try {
      await expect(second.native.query('SELECT 1')).rejects.toMatchObject({
        code: 'busy',
        cause: expect.any(Error),
      });
      await expect(second.native.run('SELECT 1')).rejects.toMatchObject({ code: 'busy' });
    } finally {
      first.raw.run('ROLLBACK');
    }
    await first.close();
    await second.close();
  });
});

describe('native SQL and model writes share one transaction owner (INC-4 review prerequisite)', () => {
  test("a native query queues behind an open transaction on the session's owner instead of racing it", async () => {
    const session = await openSqliteSession({
      name: 'shared-owner',
      dialect: 'sqlite',
      file: fixture(),
    });
    // Uses the exact seam `bindModel()` injects into every ModelStore (see open.ts's
    // `transactionOwner()`), so this stands in for "a model write is mid-transaction".
    const owner = session.transactionOwner();

    let releaseHold;
    const holdGate = new Promise((resolve) => {
      releaseHold = resolve;
    });
    const holdPromise = owner.run(async (transaction) => {
      transaction.run('CREATE TABLE queued (id TEXT)');
      await holdGate;
    });
    await macrotask();

    let queryResolved = false;
    const queryPromise = session.native.query('SELECT 1').then(() => {
      queryResolved = true;
    });
    await macrotask();
    expect(queryResolved).toBe(false);

    releaseHold();
    await holdPromise;
    await queryPromise;
    expect(queryResolved).toBe(true);
    await session.close();
  });

  test('contrast: an independently-constructed second owner on the same connection collides at the driver level', async () => {
    const session = await openSqliteSession({
      name: 'rogue-owner',
      dialect: 'sqlite',
      file: fixture(),
    });
    const rogueOwner = new SqliteTransactionOwner(session.raw);
    expect(rogueOwner).not.toBe(session.transactionOwner());

    let releaseTx;
    const gate = new Promise((resolve) => {
      releaseTx = resolve;
    });
    const txPromise = session.native.transaction(async (tx) => {
      await tx.run('CREATE TABLE rogue_check (id TEXT)');
      await gate;
    });
    await macrotask();

    const collision = await captureRejection(() => rogueOwner.run(() => undefined));
    expect(collision).toBeInstanceOf(DataError);
    expect(collision.code).toBe('invalid_data');
    expect(collision.cause).toBeInstanceOf(Error);
    expect(collision.cause.message).toMatch(/transaction within a transaction/i);

    releaseTx();
    await txPromise;
    await session.close();
  });
});

describe('Data lifecycle integration for the real implementation (not the retired stub)', () => {
  test('raw access before open() throws not_connected', () => {
    const data = new Data({ name: 'raw-gate', dialect: 'sqlite', file: ':memory:' });
    expect(() => data.raw).toThrow(DataError);
    try {
      data.raw;
    } catch (error) {
      expect(error.code).toBe('not_connected');
    }
  });

  test('a native handle cached before close() is rejected after close() on a real backend', async () => {
    const data = new Data({ name: 'cached-native', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    const native = data.native;
    await data.close();
    await expect(native.query('SELECT 1')).rejects.toMatchObject({ code: 'not_connected' });
  });

  test('closing while a transaction is in-flight rejects a new transaction() attempt without leaking a lease', async () => {
    const data = new Data({ name: 'closing-tx', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    const native = data.native;

    let releaseTx;
    const gate = new Promise((resolve) => {
      releaseTx = resolve;
    });
    const txPromise = native.transaction(async (tx) => {
      await tx.run('CREATE TABLE closing_check (id TEXT)');
      await gate;
      return 'done';
    });
    await macrotask();

    const closePromise = data.close();
    expect(data.state).toBe('closing');

    await expect(native.transaction(async () => {})).rejects.toMatchObject({
      code: 'not_connected',
    });

    releaseTx();
    expect(await txPromise).toBe('done');
    await closePromise;
    expect(data.state).toBe('closed');
  });
});
