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

  test('the transaction handle is stale immediately after the transaction settles', async () => {
    const session = await openSqliteSession({ name: 'stale', dialect: 'sqlite', file: fixture() });
    let capturedTx;
    await session.native.transaction(async (tx) => {
      capturedTx = tx;
      await tx.run('CREATE TABLE t (id TEXT)');
    });
    await expect(capturedTx.query('SELECT 1')).rejects.toMatchObject({ code: 'invalid_data' });
    await expect(capturedTx.run('SELECT 1')).rejects.toMatchObject({ code: 'invalid_data' });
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

describe('error normalization is consistent across query(), run() and transaction() (INC-5 prerequisite)', () => {
  test('the same bad SQL maps to the same DataError code through all three entry points', async () => {
    const session = await openSqliteSession({
      name: 'consistency',
      dialect: 'sqlite',
      file: fixture(),
    });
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
    }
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
