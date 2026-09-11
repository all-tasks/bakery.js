// Regression matrix for the fix-5 pass over modules/data Phase 1 (sqlite), covering the two
// error-normalization holes codex review round 4 found still open after fix-4:
//
//   B-01 `SQLITE_BUSY`/`SQLITE_LOCKED` was only normalized on the paths that went through
//        `wrapConstraintError`/`wrapQueryError` or a failing `BEGIN` - i.e. channel 1. A raw
//        statement (`db.raw.run`/`db.raw.sql`) and a statement issued through the `tx` handle
//        inside `db.transaction()` both handed the driver error straight back, so the exact same
//        lock contention surfaced as `DataError('busy')` to a model caller and as a bare
//        `SQLiteError` to a channel-2 caller. modules/data/README.md's error table makes no such
//        distinction: every runtime failure normalizes to `DataError`.
//   B-02 `CREATE UNIQUE INDEX IF NOT EXISTS` in `ensureModel()` ran unwrapped. Declaring a unique
//        index over a table that already holds duplicate values (raw-written, migrated or drifted
//        data) fails with `SQLITE_CONSTRAINT_UNIQUE`, which leaked out of a model's very first use
//        as a bare driver error instead of `DataError('unique_violation')`.
//
// Both tests assert `cause.code` as well as the normalized code: dropping the driver error would
// make the wrapper lossy, and asserting only `code === 'busy'` would still pass against a wrapper
// that throws away what actually happened.
//
// Deliberately standalone (not routed through tests/modules/data/suite.js or dialect.test.js) and
// independent from the other regression files - each test builds its own `Data` instance(s) over a
// fresh sqlite database and closes them in `finally`.
//
// Framework: bun:test (not vitest) - run with
//   bun test tests/modules/data/fix5-regressions.test.js

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Data, { DataError } from '#modules/data';

const B01_TABLE = 'fix5Scope_b01Item';

/**
 * Two independent `Data` connections over one shared, file-backed database (`:memory:` cannot
 * express this - every `:memory:` connection is its own empty database), with connection A holding
 * sqlite's write lock for the duration of `run(...)`.
 *
 * The lock is taken by an UPDATE inside A's `transaction()` callback, which upgrades sqlite's lock
 * immediately and keeps it until the callback settles; B never waits for it (bun:sqlite's default
 * busy timeout is 0), so every statement B attempts meanwhile fails at once with SQLITE_BUSY.
 */
async function whileConnectionAHoldsTheWriteLock(run) {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-data-fix5-'));
  const file = join(dir, 'tmpdb.sqlite');
  const dataA = new Data();
  const dataB = new Data();
  dataA.register('main', { dialect: 'sqlite', file });
  dataB.register('main', { dialect: 'sqlite', file });

  try {
    await dataA.connect();
    await dataB.connect();

    const modelA = dataA
      .scope('fix5Scope', { database: 'main' })
      .model('b01Item', { fields: { name: 'string' } });
    const row = await modelA.create({ name: 'a' });

    let releaseA;
    const gate = new Promise((resolve) => {
      releaseA = resolve;
    });
    const txPromise = dataA.db('main').transaction(async (tx) => {
      await tx.run(`UPDATE ${B01_TABLE} SET name = ? WHERE id = ?`, ['locked', row.id]);
      await gate;
    });

    try {
      return await run(dataB.db('main'), row);
    } finally {
      releaseA();
      await txPromise;
    }
  } finally {
    await dataA.close();
    await dataB.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs `call`, returning whatever it threw (or `undefined` when it did not throw). */
async function captureRejection(call) {
  try {
    await call();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('module "data" - fix-5 regressions (B-01/B-02)', () => {
  test('B-01: db.raw.run() blocked by another connection throws DataError("busy") with its cause', async () => {
    const caught = await whileConnectionAHoldsTheWriteLock((db, row) =>
      captureRejection(() =>
        db.raw.run(`UPDATE ${B01_TABLE} SET name = ? WHERE id = ?`, ['b', row.id]),
      ),
    );

    expect(caught).toBeInstanceOf(DataError);
    expect(caught.code).toBe('busy');
    // The driver error is kept, not discarded: `busy` says "retry later", `cause` says what sqlite
    // actually reported. Before the fix this *was* the thrown error.
    expect(caught.cause?.code).toBe('SQLITE_BUSY');
  });

  test('B-01: a statement inside db.transaction() blocked by another connection throws DataError("busy") with its cause', async () => {
    const caught = await whileConnectionAHoldsTheWriteLock((db, row) =>
      captureRejection(() =>
        // A deferred BEGIN takes no lock, so this reaches the callback and fails on the UPDATE -
        // the path that the fix-4 wrapping of BEGIN did not cover.
        db.transaction(async (tx) => {
          await tx.run(`UPDATE ${B01_TABLE} SET name = ? WHERE id = ?`, ['b', row.id]);
        }),
      ),
    );

    expect(caught).toBeInstanceOf(DataError);
    expect(caught.code).toBe('busy');
    expect(caught.cause?.code).toBe('SQLITE_BUSY');
  });

  test('B-01: db.raw.sql() is normalized on the same path as run()', async () => {
    // `raw.sql` and `raw.run` reach the driver through two different statement primitives
    // (`.all()` vs `.run()`), so the normalization has to be proven on both. A plain SELECT would
    // not do: sqlite only holds RESERVED while A's UPDATE is pending, which still lets readers
    // through. An `UPDATE ... RETURNING *` is a row-returning statement that needs the write lock,
    // so it goes through `.all()` and is genuinely blocked.
    const caught = await whileConnectionAHoldsTheWriteLock((db, row) =>
      captureRejection(() =>
        db.raw.sql(`UPDATE ${B01_TABLE} SET name = ? WHERE id = ? RETURNING *`, ['b', row.id]),
      ),
    );

    expect(caught).toBeInstanceOf(DataError);
    expect(caught.code).toBe('busy');
    expect(caught.cause?.code).toBe('SQLITE_BUSY');
  });

  test('B-02: declaring a unique index over pre-existing duplicates throws DataError("unique_violation"), and ensure recovers once they are gone', async () => {
    const data = new Data();
    data.register('main', { dialect: 'sqlite', file: ':memory:' });
    try {
      await data.connect();
      const db = data.db('main');

      // A table that already exists and already holds duplicate emails - the shape `ensureModel()`
      // meets after a migration/raw import, so `CREATE TABLE IF NOT EXISTS` is a no-op and the
      // drift check passes, leaving the unique index as the first statement that can fail.
      await db.raw.run(
        'CREATE TABLE fix5Scope_b02Item (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, ' +
          '"createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL, email TEXT NOT NULL)',
      );
      await db.raw.run(
        "INSERT INTO fix5Scope_b02Item VALUES ('a', 1, 0, 0, 'dup@example.com'), " +
          "('b', 1, 0, 0, 'dup@example.com')",
      );

      const model = data.scope('fix5Scope', { database: 'main' }).model('b02Item', {
        fields: { email: 'string' },
        indexes: [{ fields: ['email'], unique: true }],
      });

      const caught = await captureRejection(() => model.count());
      expect(caught).toBeInstanceOf(DataError);
      expect(caught.code).toBe('unique_violation');
      expect(caught.cause?.code).toBe('SQLITE_CONSTRAINT_UNIQUE');

      // Discriminating half: the failure is about the data, not about the declaration. Removing
      // the duplicate lets the very same model ensure for real (ensureModel is single-flight for
      // success only, so the earlier rejection must not have poisoned it).
      await db.raw.run("DELETE FROM fix5Scope_b02Item WHERE id = 'b'");
      expect(await model.count()).toBe(1);

      // ...and the index that now exists is a real one: a second row with the same email is
      // rejected through the normal channel-1 path.
      await expect(model.create({ email: 'dup@example.com' })).rejects.toMatchObject({
        code: 'unique_violation',
      });
    } finally {
      await data.close();
    }
  });
});
