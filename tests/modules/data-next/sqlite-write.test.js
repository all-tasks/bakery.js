import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { sqliteError } from '../../../modules/data-next/adapters/sqlite/errors.js';
import { openSqliteSession } from '../../../modules/data-next/adapters/sqlite/open.js';
import { SqliteTransactionOwner } from '../../../modules/data-next/adapters/sqlite/transaction.js';
import { DataError } from '../../../modules/data-next/errors.js';
import { resolveQuery } from '../../../modules/data-next/internal/query.js';
import { createGate, GATE, postDefinition, postRow } from './sqlite-write-race.fixture.js';

/** `ModelStore.find()` only accepts an already-resolved query (see internal/ports.ts) - resolution
 *  happens once, in `Model`, above every adapter. These tests exercise the store directly, so they
 *  build the resolved AST themselves instead of relying on a raw shape the store would reject. */
function findByWhere(store, where) {
  return store.find(resolveQuery(postDefinition(), { where }));
}

const RACE_WORKER = new URL('./sqlite-write-race.worker.js', import.meta.url);
const RACE_TIMEOUT = 20_000;
const INSERT_POST =
  'INSERT INTO "post" ("id", "revision", "createdAt", "updatedAt", "title", "active", "tags") VALUES (?, ?, ?, ?, ?, ?, ?)';

const directories = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-'));
  directories.push(directory);
  return join(directory, 'data.sqlite');
}

/** Runs a call that must fail and hands back the raw error, so a test can assert the driver's own
 *  error before any mapper sees it - a crafted string can no longer be caught by the same handler
 *  it is meant to exercise. */
function captureDriverError(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function captureRejection(run) {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the operation to reject');
}

function spawnRaceWorker(file, gate, scenario, role) {
  return new Worker(RACE_WORKER, { workerData: { file, gate, role, scenario } });
}

function raceOutcome(worker) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('a race worker never reported an outcome')),
      RACE_TIMEOUT - 5_000,
    );
    worker.on('message', (message) => {
      clearTimeout(timer);
      if (message.type === 'failure') reject(new Error(`${message.role} ${message.message}`));
      else resolve({ role: message.role, outcome: message.outcome });
    });
    worker.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function raceExit(worker) {
  return new Promise((resolve) => worker.on('exit', resolve));
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('sqlite ModelStore write slice', () => {
  test('inserts a complete decoded row that can be read by id', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    expect(await store.insert(postRow('one'))).toEqual(postRow('one'));
    expect(await findByWhere(store, { id: 'one' })).toEqual([postRow('one')]);
    await session.close();
  });

  test('updates atomically and advances exact integer revisions', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));
    let outcome;
    for (let revision = 2; revision <= 4; revision++) {
      outcome = await store.updateById({
        id: 'one',
        changes: { title: `Title ${revision}` },
        updatedAt: revision,
      });
      expect(outcome).toMatchObject({ kind: 'updated', row: { revision, updatedAt: revision } });
      expect(Number.isSafeInteger(outcome.row.revision)).toBe(true);
    }
    expect(await findByWhere(store, { id: 'one' })).toEqual([outcome.row]);
    await session.close();
  });

  test('distinguishes optimistic conflicts from unversioned missing rows', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));
    expect(
      await store.updateById({ id: 'one', changes: {}, expectedRevision: 0, updatedAt: 2 }),
    ).toEqual({ kind: 'conflict' });
    expect(await store.updateById({ id: 'missing', changes: {}, updatedAt: 2 })).toEqual({
      kind: 'not_found',
    });
    await session.close();
  });

  test('treats a stale update after a same-connection deletion as a conflict', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));
    await store.removeById('one');
    expect(
      await store.updateById({ id: 'one', changes: {}, expectedRevision: 1, updatedAt: 2 }),
    ).toEqual({ kind: 'conflict' });
    await session.close();
  });

  test('removes matching rows and reports absent rows', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));
    expect(await store.removeById('one')).toBe(true);
    expect(await store.removeById('one')).toBe(false);
    await session.close();
  });

  test('maps unique violations with their SQLite cause and leaves the row count unchanged', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));
    await expect(store.insert(postRow('two'))).rejects.toMatchObject({
      code: 'unique_violation',
      cause: expect.any(Error),
    });
    expect(await store.count([])).toBe(1);
    await session.close();
  });

  test('maps a real lock to busy', async () => {
    const file = fixture();
    const first = await openSqliteSession({ name: 'first', dialect: 'sqlite', file });
    const second = await openSqliteSession({ name: 'second', dialect: 'sqlite', file });
    const firstStore = first.bindModel(postDefinition());
    const secondStore = second.bindModel(postDefinition());
    await firstStore.prepare();
    await secondStore.prepare();
    first.raw.run('BEGIN EXCLUSIVE');
    try {
      await expect(secondStore.insert(postRow('locked'))).rejects.toMatchObject({
        code: 'busy',
        cause: expect.any(Error),
      });
    } finally {
      first.raw.run('ROLLBACK');
    }
    await first.close();
    await second.close();
  });

  test('maps driver failures only after the driver error itself is captured and asserted', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));

    const syntax = captureDriverError(() => session.raw.run('not valid sql'));
    const notNull = captureDriverError(() =>
      session.raw.run(INSERT_POST, ['two', 1, 1, 1, 'Two', 1, null]),
    );
    const unique = captureDriverError(() =>
      session.raw.run(INSERT_POST, ['three', 1, 1, 1, 'First', 1, '[]']),
    );

    for (const error of [syntax, notNull, unique]) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(DataError);
    }
    expect(syntax.name).toBe('SQLiteError');
    expect(notNull.code).toBe('SQLITE_CONSTRAINT_NOTNULL');
    expect(unique.code).toBe('SQLITE_CONSTRAINT_UNIQUE');

    expect(sqliteError(syntax)).toMatchObject({ code: 'invalid_data', cause: syntax });
    expect(sqliteError(notNull)).toMatchObject({ code: 'invalid_data', cause: notNull });
    expect(sqliteError(unique)).toMatchObject({ code: 'unique_violation', cause: unique });
    expect(await store.count([])).toBe(1);
    await session.close();
  });

  test('waits for an async callback to settle, rolls back, and keeps the callback error', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const owner = session.transactionOwner();
    const failure = new Error('fail after await');
    await expect(
      owner.run(async (transaction) => {
        transaction.run(INSERT_POST, ['half', 1, 1, 1, 'Half', 1, '[]']);
        await Promise.resolve();
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await store.count([])).toBe(0);

    await expect(
      owner.run(async (transaction) => {
        transaction.run(INSERT_POST, ['later', 1, 1, 1, 'Later', 1, '[]']);
        await Promise.resolve();
      }),
    ).resolves.toBeUndefined();
    expect(await store.count([])).toBe(1);
    await expect(owner.run(() => owner.run(() => undefined))).rejects.toThrow(
      /nested SQLite transactions/,
    );
    await session.close();
  });

  test('publishes an async commit only after the callback settles', async () => {
    const file = fixture();
    const session = await openSqliteSession({ name: 'writer', dialect: 'sqlite', file });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const observer = await openSqliteSession({ name: 'observer', dialect: 'sqlite', file });
    const observerStore = observer.bindModel(postDefinition());
    await observerStore.prepare();

    let visibleDuringCallback;
    await session.transactionOwner().run(async (transaction) => {
      transaction.run(INSERT_POST, ['committed', 1, 1, 1, 'Committed', 1, '[]']);
      await Promise.resolve();
      visibleDuringCallback = await observerStore.count([]);
      await Promise.resolve();
      expect(await observerStore.count([])).toBe(0);
    });

    expect(visibleDuringCallback).toBe(0);
    expect(await observerStore.count([])).toBe(1);
    await session.close();
    await observer.close();
  });

  test('invalidates the handle and its statements once the transaction commits', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const owner = session.transactionOwner();
    let handle;
    const statement = await owner.run(async (transaction) => {
      handle = transaction;
      transaction.run(INSERT_POST, ['committed', 1, 1, 1, 'Committed', 1, '[]']);
      await Promise.resolve();
      expect(await store.count([])).toBe(1);
      return transaction.query('SELECT 1 AS value');
    });

    expect(await store.count([])).toBe(1);
    expect(() => statement.get()).toThrow(/no longer active/);
    expect(() => statement.all()).toThrow(/no longer active/);
    expect(() => statement.run()).toThrow(/no longer active/);
    expect(() => handle.query('SELECT 1 AS value')).toThrow(/no longer active/);
    expect(() => handle.run('SELECT 1')).toThrow(/no longer active/);
    await session.close();
  });

  test('invalidates the handle after rollback and still allows a later transaction', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const owner = session.transactionOwner();
    let handle;
    let statement;
    await expect(
      owner.run((transaction) => {
        handle = transaction;
        statement = transaction.query('SELECT 1 AS value');
        throw new Error('rollback me');
      }),
    ).rejects.toThrow('rollback me');

    expect(() => statement.get()).toThrow(/no longer active/);
    expect(() => handle.query('SELECT 1 AS value')).toThrow(/no longer active/);
    await expect(owner.run(() => undefined)).resolves.toBeUndefined();
    expect(() => handle.run('SELECT 1')).toThrow(/no longer active/);
    await session.close();
  });

  test('surfaces a BEGIN failure, skips ROLLBACK, and stays usable', async () => {
    const calls = [];
    let failNextBegin = true;
    const owner = new SqliteTransactionOwner({
      run(sql) {
        calls.push(sql);
        if (sql !== 'BEGIN IMMEDIATE' || !failNextBegin) return;
        failNextBegin = false;
        throw new Error('begin failed');
      },
    });

    await expect(owner.run(() => undefined)).rejects.toThrow('begin failed');
    expect(calls).toEqual(['BEGIN IMMEDIATE']);
    await expect(owner.run(() => undefined)).resolves.toBeUndefined();
    expect(calls).toEqual(['BEGIN IMMEDIATE', 'BEGIN IMMEDIATE', 'COMMIT']);
  });

  test('normalizes a driver ROLLBACK failure and marks the owner unavailable', async () => {
    const session = await openSqliteSession({ name: 'rollback-driver-error', dialect: 'sqlite' });
    const rollbackError = captureDriverError(() => session.raw.run('not valid sql'));
    expect(rollbackError).toBeInstanceOf(Error);
    await session.close();

    const calls = [];
    const owner = new SqliteTransactionOwner({
      run(sql) {
        calls.push(sql);
        if (sql === 'ROLLBACK') throw rollbackError;
      },
    });
    let handle;

    const error = await captureRejection(() =>
      owner.run((transaction) => {
        handle = transaction;
        throw new Error('callback failed');
      }),
    );

    expect(error).toBeInstanceOf(DataError);
    expect(error.code).toBe('invalid_data');
    expect(error.cause).toBe(rollbackError);
    expect(calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
    expect(() => handle.query('SELECT 1 AS value')).toThrow(/no longer active/);
    await expect(owner.run(() => undefined)).rejects.toBe(error);
    expect(calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  test('rejects autocommit work queued before a failed ROLLBACK without touching the driver', async () => {
    const session = await openSqliteSession({
      name: 'queued-rollback-driver-error',
      dialect: 'sqlite',
    });
    const rollbackError = captureDriverError(() => session.raw.run('not valid sql'));
    expect(rollbackError).toBeInstanceOf(Error);
    await session.close();

    const calls = [];
    let begin;
    let release;
    const started = new Promise((resolve) => {
      begin = resolve;
    });
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    const owner = new SqliteTransactionOwner({
      run(sql) {
        calls.push(sql);
        if (sql === 'ROLLBACK') throw rollbackError;
      },
    });
    const first = owner.run(async () => {
      begin();
      await blocked;
      throw new Error('callback failed');
    });
    const queued = owner.runAutocommit(() => {
      calls.push('PREQUEUED_OPERATION_RAN');
    });

    await started;
    release();
    const error = await captureRejection(() => first);

    expect(error).toBeInstanceOf(DataError);
    expect(error.code).toBe('invalid_data');
    expect(error.cause).toBe(rollbackError);
    await expect(queued).rejects.toBe(error);
    expect(calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  test('routes model writes through the owner the session already injected', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const owner = session.transactionOwner();

    await expect(owner.run(() => store.insert(postRow('inside')))).rejects.toThrow(
      /nested SQLite transactions/,
    );
    expect(await store.count([])).toBe(0);
    await expect(store.insert(postRow('outside'))).resolves.toEqual(postRow('outside'));
    expect(await store.count([])).toBe(1);
    await session.close();
  });

  test('keeps every row when N concurrent inserts race on one session', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const ids = ['one', 'two', 'three', 'four', 'five'];

    const rows = await Promise.all(ids.map((id) => store.insert(postRow(id, id))));

    expect(rows.map((row) => row.id).sort()).toEqual([...ids].sort());
    expect(await store.count([])).toBe(ids.length);
    await session.close();
  });

  test('settles every outcome when concurrent updateById calls race on one session', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const ids = ['one', 'two', 'three'];
    await Promise.all(ids.map((id) => store.insert(postRow(id, id))));

    const outcomes = await Promise.all(
      ids.map((id) => store.updateById({ id, changes: { title: `updated ${id}` }, updatedAt: 2 })),
    );

    expect(outcomes.every((outcome) => outcome.kind === 'updated')).toBe(true);
    expect(outcomes.map((outcome) => outcome.row.revision)).toEqual(ids.map(() => 2));
    const rows = await store.find({});
    expect(rows.every((row) => row.revision === 2)).toBe(true);
    await session.close();
  });

  test('queues two concurrently-started owner.run() calls instead of nesting them', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const owner = session.transactionOwner();
    const store = session.bindModel(postDefinition());
    await store.prepare();
    const order = [];

    const first = owner.run(async (transaction) => {
      order.push('first-begin');
      transaction.run(INSERT_POST, ['one', 1, 1, 1, 'One', 1, '[]']);
      await Promise.resolve();
      order.push('first-end');
    });
    const second = owner.run(async (transaction) => {
      order.push('second-begin');
      transaction.run(INSERT_POST, ['two', 1, 1, 1, 'Two', 1, '[]']);
      order.push('second-end');
    });

    await expect(Promise.all([first, second])).resolves.toBeDefined();
    // Both calls were issued before either had a chance to run - a nested-transaction misdetection
    // would have rejected `second` immediately instead of letting it queue behind `first`.
    expect(order).toEqual(['first-begin', 'first-end', 'second-begin', 'second-end']);
    await session.close();
  });

  test('still rejects a callback that re-enters run() after its own await', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const owner = session.transactionOwner();

    await expect(
      owner.run(async () => {
        await Promise.resolve();
        return owner.run(() => undefined);
      }),
    ).rejects.toThrow(/nested SQLite transactions/);
    await session.close();
  });

  test('rethrows a driver error raised directly on the transaction handle by identity, unmapped', async () => {
    // `owner.run()` itself only normalizes its own BEGIN/COMMIT/ROLLBACK failures (see
    // transaction.ts's `#execute()`); an error the operation raises - including a raw SQLiteError
    // hit by calling `transaction.run()` directly, bypassing native.ts's own `sqliteError()`
    // mapping at the point of driver contact - passes through unchanged. `write.ts`'s own outer
    // `catch { throw sqliteError(error) }` is what maps this for the real model-write path (see
    // "maps driver failures only after the driver error itself is captured and asserted" above).
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const owner = session.transactionOwner();

    await expect(owner.run((transaction) => transaction.run('not valid sql'))).rejects.toEqual(
      expect.objectContaining({ name: 'SQLiteError' }),
    );
    await expect(
      owner.run((transaction) => transaction.run('SELECT * FROM no_such_table')),
    ).rejects.toEqual(expect.objectContaining({ name: 'SQLiteError' }));
    await session.close();
  });

  test('runs schema setup inside a savepoint owned by the transaction owner', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const owner = session.transactionOwner();
    const store = session.bindModel(postDefinition());

    const report = await owner.run(async () => store.prepare());

    expect(report).toEqual({ ok: true, warnings: [] });
    await expect(store.insert(postRow('one'))).resolves.toEqual(postRow('one'));
    await session.close();
  });

  test(
    'settles a real two-connection write race on one row',
    async () => {
      const file = fixture();
      const seed = await openSqliteSession({ name: 'seed', dialect: 'sqlite', file });
      const seedStore = seed.bindModel(postDefinition());
      await seedStore.prepare();
      await seedStore.insert(postRow('one'));
      await seed.close();

      const gate = createGate();
      const workers = [
        spawnRaceWorker(file, gate, 'write-race', 'alpha'),
        spawnRaceWorker(file, gate, 'write-race', 'beta'),
      ];
      const exits = Promise.all(workers.map(raceExit));
      const results = await Promise.all(workers.map(raceOutcome));
      expect(await exits).toEqual([0, 0]);
      // Both threads announced a live connection and both passed the start line: the two writes
      // were really issued from two threads, not queued one after the other on this one.
      expect(Atomics.load(gate, GATE.ready)).toBe(2);
      expect(Atomics.load(gate, GATE.go)).toBe(2);

      expect(results.map((result) => result.outcome.kind).sort()).toEqual(['conflict', 'updated']);
      const winner = results.find((result) => result.outcome.kind === 'updated');
      const loser = results.find((result) => result.outcome.kind === 'conflict');
      expect(loser.outcome).toEqual({ kind: 'conflict' });
      expect(winner.outcome.row).toMatchObject({
        id: 'one',
        revision: 2,
        updatedAt: 2,
        title: winner.role,
      });

      const verifier = await openSqliteSession({ name: 'verify', dialect: 'sqlite', file });
      const verifierStore = verifier.bindModel(postDefinition());
      await verifierStore.prepare();
      expect(await verifierStore.find({})).toEqual([
        { ...postRow('one', winner.role), revision: 2, updatedAt: 2 },
      ]);
      await verifier.close();
    },
    RACE_TIMEOUT,
  );

  test(
    'rejects a stale update that raced a delete on another connection',
    async () => {
      const file = fixture();
      const seed = await openSqliteSession({ name: 'seed', dialect: 'sqlite', file });
      const seedStore = seed.bindModel(postDefinition());
      await seedStore.prepare();
      await seedStore.insert(postRow('one'));
      await seed.close();

      const gate = createGate();
      const workers = [
        spawnRaceWorker(file, gate, 'delete-race', 'reader'),
        spawnRaceWorker(file, gate, 'delete-race', 'deleter'),
      ];
      const exits = Promise.all(workers.map(raceExit));
      const results = await Promise.all(workers.map(raceOutcome));
      expect(await exits).toEqual([0, 0]);
      expect(Atomics.load(gate, GATE.ready)).toBe(2);
      expect(Atomics.load(gate, GATE.readDone)).toBe(1);
      expect(Atomics.load(gate, GATE.deleteDone)).toBe(1);

      const byRole = Object.fromEntries(results.map((result) => [result.role, result.outcome]));
      expect(byRole.deleter).toEqual({ removed: true });
      expect(byRole.reader).toEqual({ observedRevision: 1, outcome: { kind: 'conflict' } });

      const verifier = await openSqliteSession({ name: 'verify', dialect: 'sqlite', file });
      const verifierStore = verifier.bindModel(postDefinition());
      await verifierStore.prepare();
      expect(await verifierStore.find({})).toEqual([]);
      await verifier.close();
    },
    RACE_TIMEOUT,
  );
});

describe('sqlite ModelStore write-key validation', () => {
  test('rejects an unknown update key instead of building a broken UPDATE', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));

    await expect(
      store.updateById({ id: 'one', changes: { bogus: 'x' }, updatedAt: 2 }),
    ).rejects.toMatchObject({
      code: 'invalid_data',
      message: expect.stringContaining('unknown field "bogus"'),
    });
    expect(await findByWhere(store, { id: 'one' })).toEqual([postRow('one')]);
    await session.close();
  });

  test('rejects updates that try to set a system field directly', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));

    const attempts = {
      id: 'hijack',
      revision: 99,
      createdAt: 99,
      updatedAt: 99,
    };
    for (const [name, value] of Object.entries(attempts)) {
      await expect(
        store.updateById({ id: 'one', changes: { [name]: value }, updatedAt: 2 }),
      ).rejects.toMatchObject({
        code: 'invalid_data',
        message: expect.stringContaining(`system field "${name}"`),
      });
    }
    // Neither the primary key nor any other system field moved: none of the rejected attempts
    // partially applied.
    expect(await findByWhere(store, { id: 'one' })).toEqual([postRow('one')]);
    await session.close();
  });

  test('rejects update keys that only exist on the prototype chain', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(postDefinition());
    await store.prepare();
    await store.insert(postRow('one'));

    await expect(
      store.updateById({ id: 'one', changes: { toString: 'x' }, updatedAt: 2 }),
    ).rejects.toMatchObject({
      code: 'invalid_data',
      message: expect.stringContaining('unknown field "toString"'),
    });

    // `JSON.parse` (unlike an object literal) makes `__proto__` a genuine own property, matching
    // how an attacker-controlled JSON body would actually reach `changes`.
    const changes = JSON.parse('{"__proto__":"hijack"}');
    expect(Object.hasOwn(changes, '__proto__')).toBe(true);
    await expect(store.updateById({ id: 'one', changes, updatedAt: 2 })).rejects.toMatchObject({
      code: 'invalid_data',
      message: expect.stringContaining('unknown field "__proto__"'),
    });

    expect(await findByWhere(store, { id: 'one' })).toEqual([postRow('one')]);
    await session.close();
  });
});
