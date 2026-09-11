// Blocker regression matrix for modules/data Phase 1 (sqlite) - one test per BLOCKER confirmed by
// the third codex review (docs.local/R0907-data-phase1-codex-review-3.md: B-01/B-02/B-03 in §4,
// C-01/C-02/C-03 in §5). Every test asserts the *fixed* behavior, so it fails against the
// defective implementation and stays green once the fix lands; the BLOCKER id is part of the test
// name for traceability back to that report. C-02 has two tests because the leak it describes is
// not observable through the public API alone - see the second one.
//
// Deliberately standalone (not routed through tests/modules/data/suite.js or dialect.test.js,
// which are owned by the parallel fix pass): each test builds its own `new Data()` over a fresh
// sqlite database and closes it in `finally`, so no state is shared between tests, between files,
// or with the in-flight source changes under modules/data.
//
// Framework: bun:test (not vitest) - run with
//   bun test tests/modules/data/blocker-regressions.test.js

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Data from '#modules/data';

/** A fresh `Data` with one registered in-memory sqlite database named "main". */
function createData() {
  const data = new Data();
  data.register('main', { dialect: 'sqlite', file: ':memory:' });
  return data;
}

describe('module "data" - BLOCKER regressions (codex review round 3)', () => {
  test('B-03: where __proto__ filters exactly one row (findMany/update/delete)', async () => {
    const data = createData();
    try {
      await data.connect();
      const scope = data.scope('protoScope', { database: 'main' });
      // Computed keys are mandatory throughout this test: a *literal* `{ __proto__: 'string' }`
      // key is special ECMAScript syntax that sets the object's prototype instead of creating an
      // own property, so it would silently declare/query nothing at all.
      const model = scope.model('protoItem', {
        fields: { ['__proto__']: 'string', name: 'string' },
      });

      const keep = await model.create({ ['__proto__']: 'keep', name: 'keep' });
      await model.create({ ['__proto__']: 'other', name: 'other' });

      // Defect: query.ts builds the resolved WhereClause with a plain `{}`, so
      // `resolved['__proto__'] = condition` reassigns the *prototype* and the filter silently
      // vanishes - findMany returns both rows (and the writes below hit the whole table).
      const found = await model.findMany({ where: { ['__proto__']: 'keep' } });
      expect(found.length).toBe(1);
      expect(found[0].id).toBe(keep.id);

      const updated = await model.update({ where: { ['__proto__']: 'keep' } }, { name: 'renamed' });
      expect(updated.affected).toBe(1);

      const removed = await model.delete({ where: { ['__proto__']: 'other' } });
      expect(removed).toBe(1);
      expect(await model.count()).toBe(1);
    } finally {
      await data.close();
    }
  });

  test('B-02: connect("") and close("") throw TypeError synchronously', () => {
    const data = createData();

    // Sync assertion on purpose (never `.rejects`): the contract is that an invalid *argument* is
    // rejected before any asynchronous work starts. The defensive `.catch` below is unreachable
    // once fixed - it only exists so the defective async failure cannot outlive the assertion as
    // an unhandled rejection that would pollute the rest of the run.
    expect(() => {
      const pending = data.connect('');
      if (pending && typeof pending.then === 'function') {
        pending.catch((error) =>
          console.warn(
            '[B-02] connect("") failed asynchronously instead of throwing:',
            String(error),
          ),
        );
      }
    }).toThrow(TypeError);

    expect(() => {
      const pending = data.close('');
      if (pending && typeof pending.then === 'function') {
        pending.catch((error) =>
          console.warn(
            '[B-02] close("") failed asynchronously instead of throwing:',
            String(error),
          ),
        );
      }
    }).toThrow(TypeError);
  });

  test('B-01: an object whose toJSON() returns itself can be written to a json field', async () => {
    const data = createData();
    try {
      await data.connect();
      const model = data.scope('jsonScope', { database: 'main' }).model('jsonItem', {
        fields: { meta: 'json' },
      });

      const meta = {
        value: 1,
        toJSON() {
          return this;
        },
      };
      // The platform baseline this contract mirrors: native JSON.stringify handles a
      // self-returning toJSON() by serializing the object's own enumerable properties.
      expect(JSON.stringify(meta)).toBe('{"value":1}');

      // Defect: fields.ts pushes the object onto its recursion stack *before* calling toJSON(),
      // so the `toJSON() { return this }` call re-enters the same object and is misreported as a
      // circular reference - create() throws a synchronous TypeError for perfectly valid JSON.
      const row = await model.create({ meta });
      expect(row.meta.value).toBe(1);

      const reread = await model.findById(row.id);
      expect(reread.meta.value).toBe(1);
    } finally {
      await data.close();
    }
  });

  test('C-01: a model first used inside a transaction recovers after it ends', async () => {
    const data = createData();
    try {
      await data.connect();
      const scope = data.scope('freshScope', { database: 'main' });
      // Never touched before this test: its very first use is the one inside the transaction
      // below, which is exactly what makes ensureModel() run (and fail) at that moment.
      const model = scope.model('freshItem', { fields: { name: 'string' } });
      const db = data.db('main');

      // First use of a brand-new model inside a transaction is rejected by the transaction guard
      // (a CREATE TABLE must not be swept into someone else's transaction).
      await expect(
        db.transaction(async () => {
          await model.create({ name: 'inside' });
        }),
      ).rejects.toThrow();

      // Defect: Model#ensured caches the *rejected* ensureModel() promise forever, so the same
      // model replays "transaction is in progress" for the rest of the process - even though the
      // transaction it was rejected by has already settled.
      const row = await model.create({ name: 'after' });
      expect(row.name).toBe('after');
      expect(await model.count()).toBe(1);
    } finally {
      await data.close();
    }
  });

  test('C-02: a close refused by the transaction guard does not close the database', async () => {
    const data = new Data();
    data.register('main', { dialect: 'sqlite', file: ':memory:' });
    data.register('tmpdb', { dialect: 'sqlite', file: ':memory:' });
    try {
      await data.connect();
      const db2 = data.db('tmpdb');
      // Sanity: the second database is live before the rejected close below.
      expect(await db2.raw.sql('SELECT 1')).toBeDefined();

      // Closing a database mid-transaction is refused (the close would discard the open
      // transaction).
      await expect(
        db2.transaction(async () => {
          await data.close('tmpdb');
        }),
      ).rejects.toThrow();

      // CORE INVARIANT: a close that was refused never ran, so it must not have closed anything -
      // the database is still open and its handle must still work. The defect commits
      // `entry.closed = true` *before* the real close (Data.ts#closeOne), so the refusal leaves the
      // entry permanently claiming to be closed while the sqlite connection behind it is never
      // released: from that point on, `raw.sql` fails with not_connected and no later call can ever
      // reclaim the connection ("neither open nor cleanly closed"). Asserting the open state here
      // is what makes this regression discriminate: it holds under both fix shapes the review
      // allows (commit `closed` only after a successful dialect close, or a closing single-flight
      // that restores a retryable - i.e. still open - state when the attempt fails).
      try {
        await db2.raw.sql('SELECT 1');
      } catch (error) {
        throw new Error(
          'C-02: a close refused by the transaction guard must leave the database OPEN and its ' +
            `handle usable, but the handle already failed with: ${String(error)}`,
          { cause: error },
        );
      }

      // With the transaction settled, close must now run for real rather than resolving as a no-op
      // on a prematurely-"closed" entry.
      await data.close('tmpdb');

      // ...and the old handle must be dead once that close actually happened.
      await expect(db2.raw.sql('SELECT 1')).rejects.toThrow();
    } finally {
      await data.close();
    }
  });

  test('C-02: a refused close must not leak the connection (reclamation)', async () => {
    // Same invariant as the test above, but measured on something the public API cannot show: a
    // `:memory:` connection that is never released is invisible, while a file-backed one in WAL
    // mode leaves `-wal`/`-shm` side files behind for as long as a connection to it is open (sqlite
    // unlinks them when the last one closes). This is the only way to tell "the second close really
    // released the connection" apart from "the second close resolved as a no-op" - measured on this
    // machine, the defective build still holds an open fd and both side files after every close,
    // including a whole-instance `data.close()`.
    const dir = mkdtempSync(join(tmpdir(), 'bakery-data-c02-'));
    const dbPath = join(dir, 'tmpdb.sqlite');
    const controlPath = join(dir, 'control.sqlite');
    const data = new Data();
    data.register('main', { dialect: 'sqlite', file: ':memory:' });
    data.register('tmpdb', { dialect: 'sqlite', file: dbPath });
    try {
      await data.connect();

      // Control: proves the side-file check below is a real "connection released" signal in this
      // environment (a file-backed WAL database whose only connection was closed cleanly leaves
      // neither `-wal` nor `-shm` behind, so their absence is not trivially true).
      const control = new Data();
      control.register('main', { dialect: 'sqlite', file: controlPath });
      await control.connect();
      const controlDb = control.db('main');
      await controlDb.raw.sql('PRAGMA journal_mode = WAL');
      await controlDb.raw.sql('CREATE TABLE control_row (id TEXT)');
      expect(existsSync(`${controlPath}-shm`)).toBe(true);
      await control.close('main');
      expect(existsSync(`${controlPath}-wal`)).toBe(false);
      expect(existsSync(`${controlPath}-shm`)).toBe(false);

      const db2 = data.db('tmpdb');
      await db2.raw.sql('PRAGMA journal_mode = WAL');
      await db2.raw.sql('CREATE TABLE subject_row (id TEXT)');
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      await expect(
        db2.transaction(async () => {
          await data.close('tmpdb');
        }),
      ).rejects.toThrow();

      // The refused close released nothing: the connection (and therefore its side files) is still
      // there.
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      await data.close('tmpdb');

      // The retried close must really reclaim the connection.
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
      await expect(db2.raw.sql('SELECT 1')).rejects.toThrow();
    } finally {
      await data
        .close()
        .catch((error) => console.warn('[C-02] cleanup close failed:', String(error)));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('C-03: raw BEGIN then a failed transaction() leaves the connection recoverable', async () => {
    const data = createData();
    const db = data.db('main');
    try {
      await data.connect();
      // Open a connection-level transaction by hand, so transaction()'s own BEGIN is the statement
      // that fails.
      await db.raw.run('BEGIN');

      await expect(db.transaction(async () => 'body')).rejects.toThrow();

      // Defect: runTransaction() assigns its tx token *before* BEGIN and only clears it on the
      // commit/rollback paths, so a failed BEGIN leaks the token and this connection refuses every
      // later raw call (including the ROLLBACK that would clean the connection up) forever.
      await expect(db.raw.run('ROLLBACK')).resolves.toBeDefined();
    } finally {
      try {
        await data.close();
      } catch (error) {
        // Reported rather than swallowed: in the defective state close() is refused by the very
        // same leaked token this test is about, so cleanup cannot be assumed to succeed.
        console.warn('[C-03] cleanup failed:', String(error));
      }
    }
  });
});
