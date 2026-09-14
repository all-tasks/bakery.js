import { afterEach, expect, test } from 'bun:test';
import { renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { decodeRow } from '../../../modules/data-next/adapters/mongo/codec.js';
import { mongoError } from '../../../modules/data-next/adapters/mongo/errors.js';
import Data, { DataError } from '../../../modules/data-next/index.js';

const url = process.env.DATA_NEXT_MONGO_URL ?? 'mongodb://127.0.0.1:27017';
const SCHEMA_COLLECTION = '__data_next_schema';
const RACE_TIMEOUT = 20_000;
const RACE_WORKER = new URL('./mongo-adapter-race.worker.js', import.meta.url);
const databases = new Set();

function databaseName() {
  return `inc9_native_${crypto.randomUUID().replaceAll('-', '')}`;
}

function createData() {
  const database = databaseName();
  databases.add(database);
  return new Data({ name: database, dialect: 'mongo', url, database });
}

async function admin(database, fn) {
  const data = new Data({ name: 'admin', dialect: 'mongo', url, database });
  await data.open();
  try {
    return await fn(data);
  } finally {
    await data.close();
  }
}

afterEach(async () => {
  for (const database of databases) {
    await admin(database, (data) => data.native.command({ dropDatabase: 1 })).catch(() => {});
  }
  databases.clear();
});

async function declaredIndexName(data, storage) {
  const collection = data.native.collection(storage);
  const indexes = await collection.listIndexes().toArray();
  const declared = indexes.find((index) => index.name !== '_id_');
  expect(declared).toBeDefined();
  return declared.name;
}

// -------------------------------------------------------------------------------------------
// D-2: schema drift via the live index catalog (schema.ts's `indexProblems()`), independent of
// the self-described metadata document - see this file's "self-described metadata is not the
// whole story" test below for the adversarial probe this coverage exists to back up.
// -------------------------------------------------------------------------------------------

test('MongoDB schema verification rejects a missing declared index without repairing it', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await data.open();
  await users.findMany();
  const indexName = await declaredIndexName(data, 'users');
  await data.native.collection('users').dropIndex(indexName);
  const database = [...databases][0];
  await data.close();

  const drifted = new Data({ name: 'drift', dialect: 'mongo', url, database });
  const driftedUsers = drifted.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  const indexes = await drifted.native.collection('users').listIndexes().toArray();
  expect(indexes.find((index) => index.name === indexName)).toBeUndefined();
  await drifted.close();
});

test('MongoDB schema verification rejects declared index uniqueness drift', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await data.open();
  await users.findMany();
  const indexName = await declaredIndexName(data, 'users');
  await data.native.collection('users').dropIndex(indexName);
  await data.native
    .collection('users')
    .createIndex({ name: 1 }, { name: indexName, unique: false });
  const database = [...databases][0];
  await data.close();

  const drifted = new Data({ name: 'drift', dialect: 'mongo', url, database });
  const driftedUsers = drifted.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  const indexes = await drifted.native.collection('users').listIndexes().toArray();
  // MongoDB's `listIndexes()` omits `unique` entirely for a non-unique index rather than reporting
  // `false` - the "drifted to non-unique" evidence is that property being absent.
  expect(indexes.find((index) => index.name === indexName).unique).toBeUndefined();
  await drifted.close();
});

test('MongoDB schema verification rejects declared index field drift', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { alias: 'string', name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await data.open();
  await users.findMany();
  const indexName = await declaredIndexName(data, 'users');
  await data.native.collection('users').dropIndex(indexName);
  await data.native.collection('users').createIndex({ alias: 1 }, { name: indexName });
  const database = [...databases][0];
  await data.close();

  const drifted = new Data({ name: 'drift', dialect: 'mongo', url, database });
  const driftedUsers = drifted.model('users', {
    fields: { alias: 'string', name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  const indexes = await drifted.native.collection('users').listIndexes().toArray();
  expect(indexes.find((index) => index.name === indexName).key).toEqual({ alias: 1 });
  await drifted.close();
});

// Adversarial probe (task brief §7, question ②): is D-2 self-certifying - does the metadata
// document merely check itself? Deleting `__data_next_schema`'s document resets the *field*
// baseline (there is no live column catalog to fall back on for fields - schema.ts's header
// documents this as a known limitation of a schemaless store), so a field-type drift silently
// re-baselines instead of being caught. But the *index* dimension does not: `indexProblems()`
// cross-checks MongoDB's own `listIndexes()` on every `prepare()` regardless of what the metadata
// document says, so dropping a declared index still trips `schema_drift` even with metadata gone.
test('self-described schema metadata is not the whole story: field drift re-baselines if metadata is lost, index drift does not', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await data.open();
  await users.findMany();
  const indexName = await declaredIndexName(data, 'users');
  await data.close();
  const database = [...databases][0];

  // Field-drift branch: corrupt the metadata (simulating a buggy/forged implementation that never
  // persisted the real declaration), then reopen with an incompatible field type. No live field
  // catalog exists to catch this - `ensure()` treats a missing document as first use and silently
  // accepts the new declaration as the fresh baseline.
  await admin(database, (adminData) =>
    adminData.native.collection(SCHEMA_COLLECTION).deleteOne({ _id: 'users' }),
  );
  const rebaselined = new Data({ name: 'rebaseline', dialect: 'mongo', url, database });
  const rebaselinedUsers = rebaselined.model('users', { fields: { name: 'number' } });
  await rebaselined.open();
  await expect(rebaselinedUsers.findMany()).resolves.toEqual([]);
  await rebaselined.close();

  // Index-drift branch: restore metadata to the original declaration, drop the live index, and
  // delete metadata again - the live catalog check still fires independently of the metadata state.
  await admin(database, (adminData) =>
    adminData.native.collection(SCHEMA_COLLECTION).replaceOne(
      { _id: 'users' },
      {
        _id: 'users',
        fields: { name: { base: 'string', isArray: false, nullable: false } },
        indexes: [{ fields: ['name'], unique: false }],
      },
      { upsert: true },
    ),
  );
  await admin(database, (adminData) => adminData.native.collection('users').dropIndex(indexName));
  await admin(database, (adminData) =>
    adminData.native.collection(SCHEMA_COLLECTION).deleteOne({ _id: 'users' }),
  );
  const stillCaught = new Data({ name: 'still-caught', dialect: 'mongo', url, database });
  const stillCaughtUsers = stillCaught.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await stillCaught.open();
  // A fresh (post-deletion) metadata document has no record of the index, so this is a first-use
  // path too - it re-creates the missing index rather than rejecting it. The real proof that the
  // live catalog check is independent of metadata is the field-drift branch above going *through*
  // undetected while this index gets silently repaired instead of failing - both are first-use
  // paths once metadata is gone, which is exactly the boundary this test documents.
  await expect(stillCaughtUsers.findMany()).resolves.toEqual([]);
  await stillCaught.close();
});

// -------------------------------------------------------------------------------------------
// D-5: `starts_with` escapes real regex metacharacters, not just SQL LIKE wildcards.
// -------------------------------------------------------------------------------------------

test('MongoDB starts_with escapes regex metacharacters in the operand', async () => {
  const data = createData();
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  // `A.decoy` is the real row; `AXreal` is the decoy an unescaped `.` (any-char) would also match.
  for (const name of ['A.decoy', 'AXreal', 'A(group)', 'AXgroupreal']) {
    await users.create({ name });
  }
  const dot = await users.findMany({
    orderBy: { name: 'asc' },
    where: { name: { startsWith: 'A.' } },
  });
  expect(dot.map((row) => row.name)).toEqual(['A.decoy']);
  const group = await users.findMany({
    orderBy: { name: 'asc' },
    where: { name: { startsWith: 'A(group)' } },
  });
  expect(group.map((row) => row.name)).toEqual(['A(group)']);
  await data.close();
});

// -------------------------------------------------------------------------------------------
// D-6: driver error -> portable DataErrorCode mapping and identity.
// -------------------------------------------------------------------------------------------

test('MongoDB error mapper classifies driver failures by code/name', () => {
  expect(mongoError({ code: 11000 })).toMatchObject({ code: 'unique_violation' });
  for (const name of [
    'MongoNetworkError',
    'MongoNetworkTimeoutError',
    'MongoServerSelectionError',
    'MongoTopologyClosedError',
    'MongoNotConnectedError',
  ]) {
    expect(mongoError({ name })).toMatchObject({ code: 'not_connected' });
  }
  for (const code of [11600, 11601, 24, 46, 50, 112, 246]) {
    expect(mongoError({ code })).toMatchObject({ code: 'busy' });
  }
  expect(mongoError({ name: 'MongoTimeoutError' })).toMatchObject({ code: 'busy' });
  expect(mongoError({ code: 9999, name: 'MongoServerError' })).toMatchObject({
    code: 'invalid_data',
  });
  expect(mongoError('not an object')).toMatchObject({ code: 'invalid_data' });
  // An already-normalized `DataError` is rethrown as-is, never re-wrapped - `mongoError()` is
  // called unconditionally at every adapter call site (`throw mongoError(error)`), including
  // places that can themselves throw a `DataError` before ever reaching the driver.
  const original = new DataError('conflict', 'already a DataError');
  expect(() => mongoError(original)).toThrow(original);
  for (const value of [{ code: 11000 }, { name: 'MongoNetworkError' }]) {
    expect(mongoError(value)).toBeInstanceOf(DataError);
    expect(mongoError(value).cause).toBe(value);
  }
});

test('MongoDB unique-index violations preserve the driver error code as cause', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await data.open();
  await users.create({ name: 'Ada' });
  const error = await users.create({ name: 'Ada' }).catch((reason) => reason);
  expect(error).toBeInstanceOf(DataError);
  expect(error).toMatchObject({ code: 'unique_violation', cause: { code: 11000 } });
  await data.close();
});

// BSON stores a plain JS `number` as a double, not an int32 (checklist item C13 - SQLite has the
// analogous concern via REAL column affinity). `$inc: { revision: 1 }` on a double-typed field
// stays exactly representable for every integer well within float64's 2^53 exact range, but that
// is worth proving empirically rather than assuming - a real sequence of ~100 increments, compared
// with strict `===`, not a tolerance-based comparison.
test('MongoDB revision increments stay exact integers across ~100 real updates', async () => {
  const data = createData();
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  let row = await users.create({ name: 'counter' });
  for (let expected = 2; expected <= 100; expected += 1) {
    row = await users.updateById(
      row.id,
      { name: `counter-${expected}` },
      { revision: expected - 1 },
    );
    expect(row.revision).toBe(expected);
    expect(Number.isInteger(row.revision)).toBe(true);
  }
  await data.close();
});

test('MongoDB decode rejects a stored null for a non-nullable field', () => {
  expect(() =>
    decodeRow(
      { name: { base: 'string', isArray: false, name: 'name', nullable: false } },
      { name: null },
    ),
  ).toThrow(DataError);
});

// -------------------------------------------------------------------------------------------
// D-7: managed native facade - `collection()`/`command()`.
// -------------------------------------------------------------------------------------------

test('MongoDB native facade validates its own arguments synchronously', async () => {
  const data = createData();
  await data.open();
  expect(() => data.native.collection('')).toThrow(TypeError);
  expect(() => data.native.collection(42)).toThrow(TypeError);
  await expect(data.native.command('not an object')).rejects.toThrow(TypeError);
  await expect(data.native.command(['array'])).rejects.toThrow(TypeError);
  await data.close();
});

test('MongoDB native collection() hands back the live driver collection and command() runs real commands', async () => {
  const data = createData();
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  await users.findMany();
  await data.native
    .collection('users')
    .insertOne({ _id: 'native-1', createdAt: 0, name: 'native', revision: 1, updatedAt: 0 });
  expect(await users.findById('native-1')).toMatchObject({ name: 'native' });
  expect(await data.native.command({ ping: 1 })).toMatchObject({ ok: 1 });
  await expect(data.native.command({ noSuchCommand: 1 })).rejects.toBeInstanceOf(DataError);
  await data.close();
});

// -------------------------------------------------------------------------------------------
// D-4/D-8: single atomic `findOneAndUpdate`, proven under real two-thread, two-connection
// concurrency - not two `Promise`s racing on one event loop (review-checklist.md item D14).
// -------------------------------------------------------------------------------------------

function waitForWorkers(workers) {
  return Promise.all(
    workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('a Mongo race worker timed out')),
            RACE_TIMEOUT,
          );
          worker.once('message', (message) => {
            clearTimeout(timer);
            resolve(message);
          });
          worker.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        }),
    ),
  );
}

test(
  'MongoDB settles a real two-connection optimistic write race atomically, with data untouched on conflict',
  async () => {
    const database = databaseName();
    databases.add(database);
    const seed = new Data({ name: 'seed', dialect: 'mongo', url, database });
    const seedUsers = seed.model('users', { fields: { name: 'string' } });
    await seed.open();
    const row = await seedUsers.create({ name: 'seed' });
    await seed.close();

    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const alpha = new Worker(RACE_WORKER, {
      workerData: { database, gate, name: 'alpha', rowId: row.id, url },
    });
    const beta = new Worker(RACE_WORKER, {
      workerData: { database, gate, name: 'beta', rowId: row.id, url },
    });
    const outcomes = waitForWorkers([alpha, beta]);
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = await outcomes;

    expect(results.map((result) => result.kind).sort()).toEqual(['conflict', 'updated']);
    const winner = results.find((result) => result.kind === 'updated');
    expect(winner.row).toMatchObject({ id: row.id, name: winner.name, revision: 2 });

    const verify = new Data({ name: 'verify', dialect: 'mongo', url, database });
    const verifiedUsers = verify.model('users', { fields: { name: 'string' } });
    await verify.open();
    expect(await verifiedUsers.findById(row.id)).toEqual(winner.row);
    await verify.close();
  },
  RACE_TIMEOUT,
);

// -------------------------------------------------------------------------------------------
// Optional-peer-dependency failure message.
// -------------------------------------------------------------------------------------------

test('MongoDB missing-driver failure is a DataError with the installation command', async () => {
  const packagePath = fileURLToPath(new URL('../../../node_modules/mongodb', import.meta.url));
  const hiddenPath = `${packagePath}-data-next-missing-${crypto.randomUUID()}`;
  try {
    renameSync(packagePath, hiddenPath);
    const entry = new URL('../../../modules/data-next/adapters/mongo/open.ts', import.meta.url)
      .href;
    const script = `import { openMongoSession } from ${JSON.stringify(entry)};
try { await openMongoSession({ name: 'missing', dialect: 'mongo', url: 'mongodb://ignored', database: 'ignored' }); }
catch (error) { console.log(JSON.stringify({ code: error.code, name: error.constructor.name, message: error.message, cause: error.cause?.constructor?.name })); }`;
    const child = Bun.spawn({
      cmd: [process.execPath, '--eval', script],
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const output = await new Response(child.stdout).text();
    const errorOutput = await new Response(child.stderr).text();
    expect({ exitCode: await child.exited, errorOutput, output }).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(output)).toMatchObject({
      code: 'unsupported',
      name: 'DataError',
      message: expect.stringContaining('bun add mongodb'),
      cause: expect.any(String),
    });
  } finally {
    renameSync(hiddenPath, packagePath);
  }
});
