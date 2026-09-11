// C-04 cross-connection verification for modules/data Phase 1 (sqlite dialect).
//
// DEFECT (codex review round 3, C-04). `Model.updateById()` decides updated/conflict/not_found
// from two statements: a guarded `UPDATE ... WHERE id=? AND revision=? RETURNING *`, and - only
// when that matched nothing while a revision was supplied - a follow-up existence check that
// tells a real revision mismatch (`conflict`) apart from a missing row (`not_found`). Run as two
// independent autocommit statements the pair is not indivisible: another connection can delete
// (and later reinsert) the row in the gap between them, so the second statement answers a
// question about a different database state than the first one and turns a real `conflict` into
// a `not_found` (or, with the row reinserted first, the reverse).
//
// FIX (modules/data/dialects/sqlite.ts, `patchById`). Both statements now run inside one
// `BEGIN IMMEDIATE`/`COMMIT` critical section, so the connection holds sqlite's write lock for
// the whole guard-update-plus-existence-check sequence and no other connection can commit a
// write anywhere in that database while it runs.
//
// WHAT THIS FILE VERIFIES, AND HOW. The property above is tested against a genuinely separate
// connection in a worker thread. A separate thread is not a stylistic choice: `bun:sqlite` is a
// synchronous driver, so a second connection on the same JS thread can never run between two
// statements of one synchronous call, and no same-thread test can observe that gap at all.
// The worker repeatedly commits a one-statement write transaction and records, in its own clock,
// how long it keeps failing with SQLITE_BUSY. The measured call is made long enough to sample by
// pre-creating the model table WITHOUT a primary key or index and filling it with enough rows
// that both statements are full scans (the row count is calibrated at runtime against a target
// scan time, so the test does not depend on how fast the machine is). The metric is scale-free:
//
//   lockRatio = (longest contiguous interval during which the other connection could not commit
//                a write, measured in the worker) / (updateById's duration, measured here)
//
// Measured here (row count calibrated to ~1M, ~40ms per full scan, 1ms probe cadence):
//   fixed code  - lockRatio 0.95-0.99, and 0-1 of the worker's commits land during the call (a
//                 write can slip through only in the sub-100us window before BEGIN or after
//                 COMMIT, never inside the critical section);
//   pre-fix     - lockRatio 0.46-0.50 with 20-42 worker commits landing inside the call;
//                 verified by reverting `patchById` to its two autocommit statements in a scratch
//                 copy of the module, where the subject test failed on both the ratio and the
//                 commit-count assertion, 3 runs out of 3.
// The second test asserts that same contrast on the pre-fix shape rebuilt through the public API,
// which is what keeps the first test's assertion from being vacuously true: the metric provably
// distinguishes a guarded UPDATE and an existence check sharing one critical section from two
// statements that do not.
//
// DOCUMENTED LIMIT (measured, not assumed): the *symptom* - a real `conflict` reported as
// `not_found` - cannot be constructed deterministically from outside, in either version.
//   * The existence check takes its read snapshot when its own statement starts, so an
//     interfering DELETE that commits *during* that statement is invisible to it. The control
//     arm below lets the worker commit ~20 writes inside the existence check and its answer is
//     still correct, which is exactly this effect.
//   * To change the answer the interfering DELETE must be *committed* inside the gap between the
//     two statements - a sub-microsecond lock-free window that no external scheduler can be
//     aimed at reliably, so a symptom-based test would be flaky rather than discriminating.
//   * An interfering delete+reinsert wrapped in a single transaction can never change the answer
//     in either version: readers see either the state before it or the state after it, and the
//     row exists in both.
// So this file asserts the mechanism that removes the defect (the indivisible critical section)
// plus the verdict/row-state invariants that a second connection's traffic must not break. Those
// invariants are correctness guards; the discriminator is the lock window.
//
// Cleanup: every temp dir is removed and every connection (Data instances, worker, setup handle)
// is closed in afterAll - a file-backed database is required here because two connections must
// share one database, so `:memory:` cannot be used.
//
// Standalone on purpose (not routed through tests/modules/data/suite.js or dialect.test.js,
// which other agents own), and framework is bun:test (not vitest):
//   bun test tests/modules/data/c04-cross-connection.test.js

import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import Data from '#modules/data';

const WATCHED_ID = 'watched';
const WATCHED_REVISION = 5;
// A full scan has to last long enough that a 1ms-cadence probe samples the window it measures.
const TARGET_SCAN_MS = 25;
const MAX_ROWS = 2_000_000;
const PROBE_INTERVAL_MS = 1;
// Between arms: long enough for the worker's in-flight busy run to end, so the next measurement
// starts from a clean "this connection is not locked" state.
const COOLDOWN_MS = 25;

// Shared buffer layout. Int32 words: [0] stop flag, [1] the worker's private sleep word (only
// ever notified on shutdown), [2] done flag. Float64 slots (byte offset 16): [0] probes,
// [1] busy failures, [2] length of the run in progress, [3] longest run since the last reset,
// [4] successful commits, [5] ROLLBACK failures during the worker's own cleanup (expected to stay
// 0; reported by `close()` below rather than silently dropped).
const WORKER_SOURCE = `
import { Database } from 'bun:sqlite';
import { workerData } from 'node:worker_threads';
const db = new Database(workerData.dbPath);
// busy_timeout 0 on purpose: a probe that cannot take the write lock must report that fact
// immediately instead of waiting for it, so the worker can measure the lock as a duration.
db.exec('PRAGMA busy_timeout = 0');
const ctl = new Int32Array(workerData.shared, 0, 4);
const res = new Float64Array(workerData.shared, 16, 8);
let runStart = 0;
while (Atomics.load(ctl, 0) === 0) {
  let committed = true;
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('UPDATE probe SET n = n + 1');
    db.exec('COMMIT');
  } catch {
    committed = false;
    // The probe's own cleanup. \`db.inTransaction\` is the driver's real current state, so it tells
    // the two failure shapes apart without guessing: a BEGIN IMMEDIATE that lost the race never
    // opened a transaction (nothing to roll back, and a bare ROLLBACK would itself fail with
    // "no transaction is active"), while a failed UPDATE/COMMIT leaves one open that must go.
    if (db.inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        // Never silently dropped: a probe that cannot unwind its own transaction keeps holding a
        // lock and would distort every later measurement, so the failure is counted for the parent
        // (slot [5], reported in close()) and printed once.
        res[5] += 1;
        if (res[5] === 1) {
          console.warn('[C-04 worker] ROLLBACK failed during cleanup:', String(rollbackError));
        }
      }
    }
  }
  res[0] += 1;
  if (committed) {
    res[4] += 1;
    runStart = 0;
    res[2] = 0;
  } else {
    res[1] += 1;
    if (runStart === 0) runStart = performance.now();
    const current = performance.now() - runStart;
    res[2] = current;
    if (current > res[3]) res[3] = current;
  }
  Atomics.wait(ctl, 1, 0, ${PROBE_INTERVAL_MS});
}
db.close();
Atomics.store(ctl, 2, 1);
`;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A filler batch reusing the same id range - the table has no key, so duplicates are fine. */
function fillerBatchSql(count) {
  return `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${count})
          INSERT INTO slowItem (id, revision, "createdAt", "updatedAt", name)
          SELECT 'k' || i, i, 0, 0, 'x' FROM c`;
}

/** Times a lookup of a missing id: with no index on `id` this is a full table scan. */
function measureLookupMs(connection) {
  const startedAt = performance.now();
  connection.query('SELECT 1 FROM slowItem WHERE id = ? LIMIT 1').all('absent-id');
  return performance.now() - startedAt;
}

/**
 * One file-backed database, one `Data` connection for the subject call and one worker thread
 * holding its own `bun:sqlite` connection used as the interfering writer.
 */
async function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-data-c04-'));
  const dbPath = join(dir, 'c04.sqlite');
  const data = new Data();
  const shared = new SharedArrayBuffer(16 + 8 * 8);
  const ctl = new Int32Array(shared, 0, 4);
  const res = new Float64Array(shared, 16, 8);
  let worker;
  let exited;

  const close = async () => {
    Atomics.store(ctl, 0, 1);
    Atomics.notify(ctl, 1);
    if (exited) await exited;
    else if (worker) await worker.terminate();
    if (res[5] > 0) {
      console.warn(`[C-04] the probe worker failed to roll back ${res[5]} time(s) - see above`);
    }
    await data
      .close()
      .catch((error) => console.warn('[C-04] cleanup: data.close() failed:', String(error)));
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    data.register('main', { dialect: 'sqlite', file: dbPath });
    await data.connect();

    const setup = new Database(dbPath);
    let rows = 0;
    try {
      setup.exec('PRAGMA journal_mode = WAL');
      setup.exec('CREATE TABLE probe (n INTEGER)');
      setup.exec('INSERT INTO probe (n) VALUES (0)');
      // No primary key / no index on `id` on purpose: both statements under test then scan the
      // whole table instead of seeking, which is what makes their window measurable at all.
      setup.exec(
        'CREATE TABLE slowItem (id TEXT, revision INTEGER NOT NULL, "createdAt" INTEGER NOT NULL, ' +
          '"updatedAt" INTEGER NOT NULL, name TEXT NOT NULL)',
      );
      let scanMs = 0;
      while (scanMs < TARGET_SCAN_MS && rows < MAX_ROWS) {
        const batch = rows === 0 ? 250_000 : rows;
        setup.exec(fillerBatchSql(batch));
        rows += batch;
        scanMs = measureLookupMs(setup);
      }
      // Inserted last so the existence check has to scan the whole table to find it.
      setup.exec(
        `INSERT INTO slowItem (id, revision, "createdAt", "updatedAt", name) ` +
          `VALUES ('${WATCHED_ID}', ${WATCHED_REVISION}, 0, 0, 'x')`,
      );
    } finally {
      setup.close();
    }

    const model = data
      .scope('c04', { database: 'main' })
      .model('slowItem', { table: 'slowItem', fields: { name: 'string' } });
    await model.count(); // forces ensureModel() before the measured calls
    // The dialect opens sqlite connections with the driver's default busy timeout of 0, so
    // without this the subject call itself could fail with a raw SQLITE_BUSY the moment a probe
    // holds the lock - a real property of the module, but not what this file is measuring.
    await data.db('main').raw.sql('PRAGMA busy_timeout = 5000');

    worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { dbPath, shared } });
    exited = new Promise((resolve, reject) => {
      worker.once('exit', resolve);
      worker.once('error', reject);
    });
    await delay(60); // let the worker connect and start probing

    /** Runs one probed call and returns what the worker observed while it was in flight. */
    const measure = async (call) => {
      await delay(COOLDOWN_MS);
      res[3] = 0;
      const failuresBefore = res[1];
      const commitsBefore = res[4];
      const startedAt = performance.now();
      const outcome = await call();
      const durationMs = performance.now() - startedAt;
      // Read immediately - deliberately before any further delay: res[3] is the longest run since
      // the reset and res[2] the run that may still be going, i.e. the one covering this call.
      return {
        durationMs,
        lockMs: Math.max(res[3], res[2]),
        busyDuring: res[1] - failuresBefore,
        commitsDuring: res[4] - commitsBefore,
        outcome,
      };
    };
    return {
      measure,
      /** The subject: `updateById()` with a stale revision must answer `conflict`. */
      staleUpdateById: async () => {
        try {
          await model.updateById(
            WATCHED_ID,
            { name: 'patched' },
            { revision: WATCHED_REVISION - 1 },
          );
          return { kind: 'resolved' };
        } catch (error) {
          return { kind: 'rejected', name: error?.name, code: error?.code };
        }
      },
      /**
       * The pre-fix shape C-04 describes, rebuilt through the public API: the guarded UPDATE and
       * the existence check as two separate awaited dialect calls, each in its own autocommit
       * statement. `Model.update()` runs the same guarded `UPDATE ... RETURNING *` (revision
       * filter included) and `findById()` is the follow-up read that decides conflict vs
       * not_found. This exists to prove the metric below discriminates - it is not a claim about
       * the current source.
       */
      prefixShapeStaleUpdate: async () => {
        const patched = await model.update(
          { where: { id: WATCHED_ID, revision: WATCHED_REVISION - 1 } },
          { name: 'patched' },
        );
        const existing = await model.findById(WATCHED_ID);
        return { kind: 'resolved', affected: patched.affected, exists: existing !== null };
      },
      watchedRow: () =>
        data.db('main').raw.sql('SELECT revision, name FROM slowItem WHERE id = ?', [WATCHED_ID]),
      rows,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe('module "data" - C-04 cross-connection race (codex review round 3)', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await createFixture();
  }, 120_000);

  afterAll(async () => {
    if (fixture) await fixture.close();
  }, 60_000);

  test('C-04: updateById holds the write lock across its guard UPDATE and existence check', async () => {
    const sample = await fixture.measure(fixture.staleUpdateById);

    // Validity of the measurement itself (not the discriminator): the window under test must be
    // wide compared with the worker's 1ms probe cadence, and the worker must have actually been
    // locked out often enough to have measured something.
    expect(sample.durationMs).toBeGreaterThan(20);
    expect(sample.busyDuring).toBeGreaterThan(10);

    // THE DISCRIMINATOR: the other connection could not commit a write for essentially the whole
    // call, i.e. the guarded UPDATE and the existence check share one indivisible critical
    // section. Without `BEGIN IMMEDIATE` this ratio collapses to ~0.5 (see the control below).
    expect(sample.lockMs / sample.durationMs).toBeGreaterThanOrEqual(0.85);

    // A write can only slip past in the sub-100us window before BEGIN or after COMMIT - never
    // inside the critical section. Threshold kept well above the 0-1 measured here (that window is
    // a few tens of microseconds, but a descheduled main thread can stretch it) and well below the
    // 22-42 measured against the pre-fix mutant, so this stays a liveness-style second witness
    // rather than a second copy of the ratio assertion above.
    expect(sample.commitsDuring).toBeLessThanOrEqual(8);

    // Correctness guards around the same call: a stale revision is a real `conflict` (the exact
    // misclassification C-04 is about), and a rejected update must not have written anything.
    expect(sample.outcome).toEqual({ kind: 'rejected', name: 'DataError', code: 'conflict' });
    expect(await fixture.watchedRow()).toEqual([{ revision: WATCHED_REVISION, name: 'x' }]);
  }, 30_000);

  test('C-04 control: the metric detects the pre-fix two-statement shape', async () => {
    const sample = await fixture.measure(fixture.prefixShapeStaleUpdate);

    expect(sample.durationMs).toBeGreaterThan(20);
    expect(sample.busyDuring).toBeGreaterThan(10);

    // Two separate autocommit statements: the write lock is released the moment the guarded
    // UPDATE ends, so the interfering connection keeps writing throughout the existence check.
    // This is the same measurement that reads 0.95-0.99 above; if it ever reads >= 0.7 here the
    // first test's assertion has stopped meaning anything and this control has to be revisited.
    expect(sample.commitsDuring).toBeGreaterThanOrEqual(5);
    expect(sample.lockMs / sample.durationMs).toBeLessThanOrEqual(0.7);

    // ...and the pre-fix shape still reaches the right answer in this run, because the row is
    // still there when its existence check reads it: the defect needs the interfering DELETE to
    // be *committed* inside the gap between the two statements, which is the sub-microsecond
    // window described in the file header, not merely concurrent writes during the second one.
    expect(sample.outcome).toEqual({ kind: 'resolved', affected: 0, exists: true });
  }, 30_000);
});
