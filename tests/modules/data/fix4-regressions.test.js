// Regression matrix for the fix-4 pass over modules/data Phase 1 (sqlite), covering the three new
// findings from the codex mid-point review that fix-3 did not yet address:
//
//   N-01 `patchById` used to decode the updated row (`rowFromStorage`) AFTER `COMMIT`. When that
//        decode failed (a value that only reachable through the channel-2 raw escape hatch could
//        make invalid), the row was already durably written, and the `catch` block's unconditional
//        `ROLLBACK` then failed with sqlite's own "cannot rollback - no transaction is active" -
//        replacing the real `DataError('invalid_data')` with an unrelated, unnormalized error and
//        leaving the caller unable to tell that its write actually landed.
//   N-02 `SQLITE_BUSY`/`SQLITE_LOCKED` (another connection or transaction holding a conflicting
//        lock on the same database) used to escape every dialect entry point as a bare
//        `SQLiteError`, violating the module's "runtime failures normalize to `DataError`"
//        contract (modules/data/README.md).
//   N-03 `transaction()`'s `catch` also issued an unconditional `ROLLBACK`, which fails the same
//        way as N-01 if the callback already ended the transaction itself through the raw escape
//        hatch (a manual `COMMIT`/`ROLLBACK`) before throwing.
//
// Deliberately standalone (not routed through tests/modules/data/suite.js or dialect.test.js) and
// independent from tests/modules/data/blocker-regressions.test.js /
// tests/modules/data/c04-cross-connection.test.js (owned by a parallel fix pass) - each test builds
// its own `Data` instance(s) over a fresh sqlite database and closes them in `finally`.
//
// Framework: bun:test (not vitest) - run with
//   bun test tests/modules/data/fix4-regressions.test.js

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Data, { DataError } from '#modules/data';

/** A fresh `Data` with one registered in-memory sqlite database named "main". */
function createMemoryData() {
  const data = new Data();
  data.register('main', { dialect: 'sqlite', file: ':memory:' });
  return data;
}

describe('module "data" - fix-4 regressions (N-01/N-02/N-03)', () => {
  test('N-01: a corrupted json column makes updateById throw invalid_data, not commit a partial write', async () => {
    const data = createMemoryData();
    try {
      await data.connect();
      const scope = data.scope('fix4Scope', { database: 'main' });
      const model = scope.model('n01Item', { fields: { name: 'string', meta: 'json' } });

      const row = await model.create({ name: 'original', meta: { ok: true } });

      // Only reachable through the channel-2 raw escape hatch - channel 1 always writes back what
      // it itself validated and stringified, so this is the only way a stored value can stop
      // matching its field's declared type.
      await data
        .db('main')
        .raw.run('UPDATE fix4Scope_n01Item SET meta = ? WHERE id = ?', ['{broken', row.id]);

      let thrown;
      try {
        await model.updateById(row.id, { name: 'patched' }, { revision: row.revision });
      } catch (error) {
        thrown = error;
      }

      // Must be the real, normalized decode failure - not sqlite's "cannot rollback - no
      // transaction is active" from a ROLLBACK that ran after an already-committed write.
      expect(thrown).toBeInstanceOf(DataError);
      expect(thrown.code).toBe('invalid_data');

      // The row must be unmodified: the write must not have been committed before the decode that
      // rejects it ran.
      const [stored] = await data
        .db('main')
        .raw.sql('SELECT name, revision FROM fix4Scope_n01Item WHERE id = ?', [row.id]);
      expect(stored.name).toBe('original');
      expect(stored.revision).toBe(row.revision);
    } finally {
      await data.close();
    }
  });

  test('N-02: SQLITE_BUSY from a second connection normalizes to DataError("busy")', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bakery-data-fix4-'));
    const file = join(dir, 'tmpdb.sqlite');
    const dataA = new Data();
    const dataB = new Data();
    dataA.register('main', { dialect: 'sqlite', file });
    dataB.register('main', { dialect: 'sqlite', file });

    try {
      await dataA.connect();
      await dataB.connect();

      const modelA = dataA
        .scope('fix4Scope', { database: 'main' })
        .model('n02Item', { fields: { name: 'string' } });
      const modelB = dataB
        .scope('fix4Scope', { database: 'main' })
        .model('n02Item', { fields: { name: 'string' } });

      const row = await modelA.create({ name: 'a' });

      // Hold connection A's write lock open past its own transaction() call: the UPDATE inside the
      // callback upgrades sqlite's lock immediately, and it stays held until the callback settles.
      let releaseA;
      const gate = new Promise((resolve) => {
        releaseA = resolve;
      });
      const txPromise = dataA.db('main').transaction(async (tx) => {
        await tx.run('UPDATE fix4Scope_n02Item SET name = ? WHERE id = ?', ['locked', row.id]);
        await gate;
      });

      let caught;
      try {
        // Connection B never waits (the driver's default busy timeout is 0), so this fails
        // immediately with SQLITE_BUSY at the dialect's own BEGIN IMMEDIATE.
        await modelB.updateById(row.id, { name: 'b' }, { revision: row.revision });
      } catch (error) {
        caught = error;
      } finally {
        releaseA();
        await txPromise;
      }

      expect(caught).toBeInstanceOf(DataError);
      expect(caught.code).toBe('busy');
    } finally {
      await dataA.close();
      await dataB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('N-03: transaction() callback ending the transaction early does not mask its own thrown error', async () => {
    const data = createMemoryData();
    try {
      await data.connect();
      const db = data.db('main');
      await db.raw.run('CREATE TABLE n03_probe (id TEXT)');

      let thrown;
      try {
        await db.transaction(async (tx) => {
          // Ends the transaction through the raw escape hatch before the callback throws - the
          // outer catch's ROLLBACK must not run against an already-closed transaction and mask
          // this error the way it would with an unconditional ROLLBACK.
          await tx.run('COMMIT');
          throw new Error('boom-after-early-commit');
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toBe('boom-after-early-commit');
    } finally {
      await data.close();
    }
  });
});
