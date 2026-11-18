import { afterEach, expect, test } from 'bun:test';
import { renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { decodeRow } from '../../../modules/data/adapters/mongo/codec.js';
import { mongoError } from '../../../modules/data/adapters/mongo/errors.js';
import Data, { DataError } from '../../../modules/data/index.js';

const url = process.env.DATA_MONGO_URL ?? 'mongodb://127.0.0.1:27017';

// External database tests are opt-in: CI sets DATA_MONGO_URL; a local run without it skips
// the suite instead of failing to reach a server.
const hasMongo = Boolean(process.env.DATA_MONGO_URL);
const testMongo = hasMongo ? test : test.skip;
const SCHEMA_COLLECTION = '__data_schema';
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
  if (!hasMongo) return;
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

testMongo(
  'MongoDB schema verification rejects a missing declared index without repairing it',
  async () => {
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
  },
);

testMongo('MongoDB schema verification rejects declared index uniqueness drift', async () => {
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

testMongo('MongoDB schema verification rejects declared index field drift', async () => {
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

// B-4/R-4: the first `prepare()` attempt against a collection that already has data conflicting
// with the declared unique index must not leave metadata claiming a shape the indexes never
// achieved - schema.ts's `establishSchema()` creates indexes before writing metadata specifically
// so a failed attempt here leaves nothing behind. No SQL adapter can reproduce this scenario:
// `CREATE TABLE` always starts from zero rows, but a MongoDB collection can already hold data
// (written through the native escape hatch, or left over from a prior application) before any
// model ever declares a schema for it.
testMongo(
  'MongoDB recovers from a failed first schema preparation instead of leaving a permanent half-state',
  async () => {
    const data = createData();
    await data.open();
    await data.native.collection('accounts').insertMany([
      { _id: 'dup-a', email: 'dup@example.com' },
      { _id: 'dup-b', email: 'dup@example.com' },
    ]);
    const accounts = data.model('accounts', {
      fields: { email: 'string' },
      indexes: [{ fields: ['email'], unique: true }],
    });
    await expect(accounts.findMany()).rejects.toMatchObject({ code: 'unique_violation' });
    const schemaDoc = await data.native.collection(SCHEMA_COLLECTION).findOne({ _id: 'accounts' });
    expect(schemaDoc).toBeNull();
    await data.native.collection('accounts').deleteMany({});
    await expect(accounts.findMany()).resolves.toEqual([]);
    await data.close();
  },
);

// W-1: two callers racing to `prepare()` the identical declared shape for the first time must both
// succeed - `establishSchema()` treats a duplicate-key failure on the metadata document's own
// `insertOne()` as "a concurrent caller already won", not as a real conflict, and falls back to
// reading and comparing against the winner's document rather than surfacing a spurious
// `unique_violation` for two sessions that agree on the shape (see schema.ts's `establishSchema()`
// header). This is a genuine two-connection race - two separate `Data`/`MongoClient` sessions
// dispatched with `Promise.all`, not two `Promise`s whose synchronous prelude runs sequentially on
// one event loop - run ten times to make a flaky pass unlikely to slip through.
testMongo(
  'MongoDB concurrent first schema preparation is idempotent, not a race one side loses',
  async () => {
    const database = databaseName();
    databases.add(database);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const left = new Data({ name: 'left', dialect: 'mongo', url, database });
      const right = new Data({ name: 'right', dialect: 'mongo', url, database });
      const leftUsers = left.model('users', { fields: { email: 'string?' } });
      const rightUsers = right.model('users', { fields: { email: 'string?' } });
      await Promise.all([left.open(), right.open()]);
      const [leftResult, rightResult] = await Promise.all([
        leftUsers.findMany(),
        rightUsers.findMany(),
      ]);
      expect(leftResult).toEqual([]);
      expect(rightResult).toEqual([]);
      await Promise.all([left.close(), right.close()]);
      await admin(database, (data) => data.native.command({ dropDatabase: 1 }));
    }
  },
);

// Adversarial probe (task brief §7, question ②): is D-2 self-certifying - does the metadata
// document merely check itself? Answer: partially. `indexProblems()` cross-checks MongoDB's own
// live `listIndexes()` catalog on every `prepare()` independent of the metadata document's
// *content* - the three drift tests above prove that with metadata intact throughout. But if the
// metadata document is lost entirely, `ensure()` cannot distinguish "this collection has never been
// prepared" from "someone deleted the record of a previously-prepared collection": both branches
// below land on the same first-use path, which re-baselines a field-type change silently *and*
// (re-)creates a missing index rather than rejecting it - neither dimension is drift-proof against
// metadata loss, only against metadata being present but wrong. See README.md's note on not
// deleting `__data_schema` documents by hand.
testMongo(
  'losing the schema metadata document entirely re-baselines both field and index drift, not just fields',
  async () => {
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
    // With no metadata document to compare against, this is a first-use path exactly like the
    // field-drift branch above: the missing index is silently (re-)created rather than rejected. Both
    // branches landing on "resolves cleanly" is the point - metadata loss re-baselines fields *and*
    // indexes alike, which is why the three drift tests above (metadata left intact) are what actually
    // carries the "independent of self-report" claim, not this test.
    await expect(stillCaughtUsers.findMany()).resolves.toEqual([]);
    await stillCaught.close();
  },
);

// -------------------------------------------------------------------------------------------
// D-5: `starts_with` escapes real regex metacharacters, not just SQL LIKE wildcards.
// -------------------------------------------------------------------------------------------

testMongo('MongoDB starts_with escapes regex metacharacters in the operand', async () => {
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

testMongo('MongoDB error mapper classifies driver failures by code/name', () => {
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

testMongo('MongoDB unique-index violations preserve the driver error code as cause', async () => {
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
testMongo('MongoDB revision increments stay exact integers across ~100 real updates', async () => {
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

testMongo('MongoDB decode rejects a stored null for a non-nullable field', () => {
  expect(() =>
    decodeRow(
      { name: { base: 'string', isArray: false, name: 'name', nullable: false } },
      { name: null },
    ),
  ).toThrow(DataError);
});

// B-2/R-2: BSON is a strictly larger value space than the portable `PortableValue` contract - it
// can natively hold a `Date`, non-finite numbers, and values no SQL `jsonb`/`json` column could
// ever store in the first place. A value written through the native escape hatch (bypassing the
// portable write path's own validation entirely) must still be rejected on the way *out*, not cast
// through as if it were a legal `json`/`number` value.
testMongo(
  'MongoDB decode rejects native BSON values outside the portable value contract',
  async () => {
    const data = createData();
    const users = data.model('users', { fields: { meta: 'json?', score: 'number?' } });
    await data.open();
    await users.findMany();
    await data.native.collection('users').insertOne({
      _id: 'native-date',
      createdAt: 0,
      meta: new Date(),
      revision: 1,
      score: null,
      updatedAt: 0,
    });
    await expect(users.findById('native-date')).rejects.toMatchObject({ code: 'invalid_data' });
    await data.native.collection('users').insertOne({
      _id: 'native-infinity',
      createdAt: 0,
      meta: null,
      revision: 1,
      score: Number.POSITIVE_INFINITY,
      updatedAt: 0,
    });
    await expect(users.findById('native-infinity')).rejects.toMatchObject({ code: 'invalid_data' });
    await data.close();
  },
);

// -------------------------------------------------------------------------------------------
// D-7: managed native facade - `collection()`/`command()`.
// -------------------------------------------------------------------------------------------

testMongo('MongoDB native facade validates its own arguments synchronously', async () => {
  const data = createData();
  await data.open();
  expect(() => data.native.collection('')).toThrow(TypeError);
  expect(() => data.native.collection(42)).toThrow(TypeError);
  await expect(data.native.command('not an object')).rejects.toThrow(TypeError);
  await expect(data.native.command(['array'])).rejects.toThrow(TypeError);
  await data.close();
});

testMongo(
  'MongoDB native collection() hands back the live driver collection and command() runs real commands',
  async () => {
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
  },
);

// B-6/R-6: `data.native.collection(name)` is synchronous and hands back the live driver handle
// directly - a caller holding onto that reference past `close()` must still be gated exactly like a
// fresh `data.native.collection(name)` call would be, not reach the raw driver unprotected (see
// `internal/managedNative.ts`'s `ManagedMongoNative#gated()`).
testMongo('MongoDB cached native collection() handle stays gated after close()', async () => {
  const data = createData();
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  await users.findMany();
  const cachedCollection = data.native.collection('users');
  await cachedCollection.insertOne({
    _id: 'cached-before-close',
    createdAt: 0,
    name: 'native',
    revision: 1,
    updatedAt: 0,
  });
  await data.close();
  await expect(
    cachedCollection.insertOne({
      _id: 'cached-after-close',
      createdAt: 0,
      name: 'native',
      revision: 1,
      updatedAt: 0,
    }),
  ).rejects.toMatchObject({ code: 'not_connected' });
  await expect(cachedCollection.findOne({ _id: 'cached-before-close' })).rejects.toMatchObject({
    code: 'not_connected',
  });
});

// B-6/R-6 follow-up: `find()`/`listIndexes()` hand back a cursor *synchronously* - iteration is
// what actually touches the network. A gate check that unconditionally turns every call into a
// rejected `Promise` (the naive fix) changes that return shape: `find({})` becomes a `Promise`, and
// `.toArray()` on it throws a raw, synchronous `TypeError` ("toArray is not a function") instead of
// ever producing the gate's own `DataError` - defeating the gate for exactly the methods this test
// covers. This proves both that the cursor itself is still handed back synchronously and that every
// way of driving it to a result after `close()` - direct, chained, or via a second cached handle -
// still ends in a `DataError('not_connected')`, never a raw error.
testMongo(
  'MongoDB cached native collection() cursor methods stay gated and chainable after close()',
  async () => {
    const data = createData();
    const users = data.model('users', { fields: { name: 'string' } });
    await data.open();
    await users.findMany();
    const cachedCollection = data.native.collection('users');
    const cachedForIndexes = data.native.collection('users');
    await data.close();

    const cursor = cachedCollection.find({});
    expect(cursor).not.toBeInstanceOf(Promise);
    await expect(cursor.toArray()).rejects.toMatchObject({ code: 'not_connected' });
    await expect(
      cachedCollection.find({}).sort({ name: 1 }).limit(1).toArray(),
    ).rejects.toMatchObject({ code: 'not_connected' });
    await expect(cachedForIndexes.listIndexes().toArray()).rejects.toMatchObject({
      code: 'not_connected',
    });
  },
);

// B-5/R-5: `open()` connecting to an address nothing is listening on must reject with a portable
// `DataError`, not a raw driver `MongoServerSelectionError` - the same normalization every other
// adapter call site gets via `mongoError()` (see open.ts).
testMongo('MongoDB open() normalizes a connection failure into a DataError', async () => {
  const database = databaseName();
  const unreachable = new Data({
    name: 'unreachable',
    dialect: 'mongo',
    url: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500&connectTimeoutMS=500&directConnection=true',
    database,
  });
  const error = await unreachable.open().catch((reason) => reason);
  expect(error).toBeInstanceOf(DataError);
  expect(['not_connected', 'busy']).toContain(error.code);
  await unreachable.close();
});

// -------------------------------------------------------------------------------------------
// D-4/D-8: single atomic `findOneAndUpdate`, proven under real two-thread, two-connection dispatch -
// not two `Promise`s racing on one event loop (review-checklist.md item D14).
//
// This adapter does NOT claim server-side physical overlap the way the PostgreSQL race test does (a
// real, observable lock-wait window via `pg_stat_activity`): `updateById()` is one atomic
// `findOneAndUpdate` with no read-then-write window to hold open, and this deployment is a
// standalone MongoDB instance with no replica set, so `session.startTransaction()` - the only way to
// manufacture such a window artificially - is unavailable (`IllegalOperation`, verified directly
// against this instance). An empirical check confirms there is nothing else to observe either:
// hammering one document with 400 concurrent `findOneAndUpdate` calls across two real connections
// while polling `currentOp` for `findAndModify` never showed a `waitingForLock` operation - each
// call is too short an atomic WiredTiger operation to produce a visible wait window. Physical
// overlap evidence for this feature comes from the sqlite/PostgreSQL adapters; the test below proves
// only that the atomic CAS's *sequential outcome* is correct under genuine two-connection dispatch -
// a READY handshake from both workers gates the release, so the gate cannot fire before both
// connections are actually live - and the strict-serial test after it proves that outcome pattern
// alone (one `updated`, one `conflict`) is not itself evidence of overlap: running the exact same
// two updates strictly one after another produces the identical pattern.
// -------------------------------------------------------------------------------------------

function waitForReady(workers) {
  return Promise.all(
    workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('a Mongo race worker did not report ready')),
            RACE_TIMEOUT,
          );
          const onMessage = (message) => {
            if (message?.kind !== 'ready') return;
            clearTimeout(timer);
            worker.off('message', onMessage);
            resolve();
          };
          worker.on('message', onMessage);
          worker.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        }),
    ),
  );
}

function waitForResults(workers) {
  return Promise.all(
    workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('a Mongo race worker timed out')),
            RACE_TIMEOUT,
          );
          const onMessage = (message) => {
            if (message?.kind === 'ready') return;
            clearTimeout(timer);
            worker.off('message', onMessage);
            resolve(message);
          };
          worker.on('message', onMessage);
          worker.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        }),
    ),
  );
}

async function seedRaceRow() {
  const database = databaseName();
  databases.add(database);
  const seed = new Data({ name: 'seed', dialect: 'mongo', url, database });
  const seedUsers = seed.model('users', { fields: { name: 'string' } });
  await seed.open();
  const row = await seedUsers.create({ name: 'seed' });
  await seed.close();
  return { database, row };
}

testMongo(
  'MongoDB settles a real two-connection optimistic write race atomically, with data untouched on conflict',
  async () => {
    const { database, row } = await seedRaceRow();

    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const alpha = new Worker(RACE_WORKER, {
      workerData: { database, gate, name: 'alpha', rowId: row.id, url },
    });
    const beta = new Worker(RACE_WORKER, {
      workerData: { database, gate, name: 'beta', rowId: row.id, url },
    });
    // Both workers must have opened their own connection and reached the release barrier before the
    // gate fires - otherwise the gate could release before one worker is even listening for it,
    // collapsing this into an accidental strict-serial run (exactly B-7 in
    // docs.local/R0911-data-next-inc9-codex-review.md).
    await waitForReady([alpha, beta]);
    const outcomes = waitForResults([alpha, beta]);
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

testMongo(
  'MongoDB strict-serial updates produce the same result pattern as the two-connection race, so the pattern alone does not prove physical overlap',
  async () => {
    const { database, row } = await seedRaceRow();

    const alphaGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const alpha = new Worker(RACE_WORKER, {
      workerData: { database, gate: alphaGate, name: 'alpha', rowId: row.id, url },
    });
    await waitForReady([alpha]);
    Atomics.store(alphaGate, 0, 1);
    Atomics.notify(alphaGate, 0);
    const [alphaResult] = await waitForResults([alpha]);

    // Beta only starts after alpha has fully run and closed its own connection - there is no window
    // in which the two updates could possibly overlap.
    const betaGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const beta = new Worker(RACE_WORKER, {
      workerData: { database, gate: betaGate, name: 'beta', rowId: row.id, url },
    });
    await waitForReady([beta]);
    Atomics.store(betaGate, 0, 1);
    Atomics.notify(betaGate, 0);
    const [betaResult] = await waitForResults([beta]);

    // Alpha's write moves the row to revision 2; beta's hard-coded `expectedRevision: 1` (see
    // mongo-adapter-race.worker.js) then loses for a purely sequential reason - not because of any
    // overlap. The result shape is nonetheless identical to the concurrent test above: this is the
    // negative-control proof that "one `updated`, one `conflict`" does not by itself distinguish a
    // real race from strictly sequential execution.
    expect([alphaResult.kind, betaResult.kind].sort()).toEqual(['conflict', 'updated']);
  },
  RACE_TIMEOUT,
);

// -------------------------------------------------------------------------------------------
// Optional-peer-dependency failure message.
// -------------------------------------------------------------------------------------------

testMongo(
  'MongoDB missing-driver failure is a DataError with the installation command',
  async () => {
    const packagePath = fileURLToPath(new URL('../../../node_modules/mongodb', import.meta.url));
    const hiddenPath = `${packagePath}-data-missing-${crypto.randomUUID()}`;
    try {
      renameSync(packagePath, hiddenPath);
      const entry = new URL('../../../modules/data/adapters/mongo/open.ts', import.meta.url).href;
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
  },
);
