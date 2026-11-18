// Drives the portable contract suite against a real MongoDB instance (`tests/modules/data/
// contract/**` is frozen and backend-unaware - see that directory's suite.js). D-1 (task brief):
// `createData({ key })` maps the same key to the same database name, a fresh `Data`/connection per
// call, never a cached instance.
//
// `createOpenFailureCase()` has no PostgreSQL-style "database does not exist yet" analog: MongoDB
// creates a database lazily on first write, so pointing at an absent database name never fails
// `open()`. This runner instead reserves a TCP port that starts out with nothing listening on it -
// a real, backend-observable connection failure (the driver's own `connect()` genuinely cannot
// reach anything) - and `repair()` starts a proxy forwarding that port to the real
// `DATA_MONGO_URL` host, restoring end-to-end connectivity for the exact same config a second
// `open()` reuses. The port is reserved once at module load (`createOpenFailureCase()` itself must
// stay synchronous - the contract calls it without `await`, see contract/lifecycle.js).
import { afterEach, test } from 'bun:test';
import net from 'node:net';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data/index.js';
import { runFirstPrepareContract } from './contract/first-prepare.js';
import { runIndexSubstitutionContract } from './contract/index-substitution.js';
import { runNativeValuesContract } from './contract/native-values.js';
import { runContractSuite } from './contract/suite.js';

const url = process.env.DATA_MONGO_URL ?? 'mongodb://127.0.0.1:27017';

// External database contract tests are opt-in: CI sets DATA_MONGO_URL; a local run
// without it skips the suite instead of failing to reach a server.
const hasMongoDatabase = Boolean(process.env.DATA_MONGO_URL);
const databases = new Set();

function databaseName(key = crypto.randomUUID()) {
  return `inc9_${key.replaceAll('-', '')}`;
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

async function dropDatabase(database) {
  await admin(database, (data) => data.native.command({ dropDatabase: 1 }));
}

function createData({ key } = {}) {
  const database = databaseName(key);
  databases.add(database);
  return new Data({ name: database, dialect: 'mongo', url, database });
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
    probe.on('error', reject);
  });
}

function realHostPort() {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port) || 27017 };
}

function startProxy(listenPort, target) {
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  return new Promise((resolve, reject) => {
    server.listen(listenPort, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

// Reserved once, at module load: nothing listens here until a test's `repair()` runs.
const closedPort = await reservePort();
const target = realHostPort();
let activeProxy;

function createOpenFailureCase() {
  const database = databaseName();
  databases.add(database);
  const brokenUrl = `mongodb://127.0.0.1:${closedPort}/?serverSelectionTimeoutMS=1500&connectTimeoutMS=1000&directConnection=true`;
  return {
    data: new Data({ name: 'bad', dialect: 'mongo', url: brokenUrl, database }),
    async repair() {
      activeProxy = await startProxy(closedPort, target);
    },
  };
}

async function createSchemaDriftCase() {
  const key = crypto.randomUUID();
  const initial = createData({ key });
  const initialUsers = initial.model('user', { fields: { name: 'string' } });
  await initial.open();
  await initialUsers.findMany();
  await initial.close();
  return {
    data: createData({ key }),
    declareDriftedModel(data) {
      return data.model('user', { fields: { name: 'number' } });
    },
  };
}

// F-1 (docs.local/R0911-data-next-inc9-fix3-codex-review.md, BLOCKER 1): BSON is a strictly larger
// value space than the portable contract - it can natively hold a non-finite `number` no SQL
// `double precision`/`REAL` decode path here is known to reject the same way (see
// sqlite-contract.test.js's and postgres-contract.test.js's own `createNonPortableValueCase` for the
// other two backends that share this exact scenario).
async function createNonPortableValueCase() {
  const data = createData();
  const probe = data.model('probe', { fields: { score: 'number?' } });
  await data.open();
  const row = await probe.create({ score: null });
  await data.native
    .collection('probe')
    .updateOne({ _id: row.id }, { $set: { score: Number.POSITIVE_INFINITY } });
  return { data, read: () => probe.findById(row.id) };
}

// F-2 (fix3 review, BLOCKER 2): the coordinator's ruling direction - a *declared, non-nullable*
// unique index (a full index, no partial predicate expected) quietly substituted for an otherwise
// identical partial index - as opposed to the reverse direction the prior increment's adapter test
// actually covered (see this task's report for why that test was removed as a now-redundant,
// wrong-direction duplicate).
async function createIndexSubstituteDriftCase() {
  const key = crypto.randomUUID();
  const initial = createData({ key });
  const initialAccounts = initial.model('account', {
    fields: { email: 'string' },
    indexes: [{ fields: ['email'], unique: true }],
  });
  await initial.open();
  await initialAccounts.findMany();
  const collection = initial.native.collection('account');
  const indexes = await collection.listIndexes().toArray();
  const declared = indexes.find((index) => index.name !== '_id_');
  await collection.dropIndex(declared.name);
  await collection.createIndex(
    { email: 1 },
    { name: declared.name, partialFilterExpression: { email: { $type: 'string' } }, unique: true },
  );
  await initial.close();
  return {
    data: createData({ key }),
    declareModel(data) {
      return data.model('account', {
        fields: { email: 'string' },
        indexes: [{ fields: ['email'], unique: true }],
      });
    },
  };
}

// F-3 (fix3 review, BLOCKER 3): no SQL adapter can reproduce this precondition at all - an
// adapter's `ensure()` only ever creates a brand-new table's unique index in the same statement
// that creates the table itself, so there is no window to seed conflicting rows first (see
// contract/first-prepare.js's own comment on this optional hook) - so only this runner supplies it.
async function createRecoverableFirstPrepareCase() {
  const data = createData();
  await data.open();
  await data.native.collection('account').insertMany([
    { _id: 'dup-a', email: 'dup@example.com' },
    { _id: 'dup-b', email: 'dup@example.com' },
  ]);
  const accounts = data.model('account', {
    fields: { email: 'string' },
    indexes: [{ fields: ['email'], unique: true }],
  });
  return {
    data,
    prepare: () => accounts.findMany(),
    async recover() {
      await data.native.collection('account').deleteMany({});
    },
  };
}

async function runContextStep(step, inspect) {
  const context = createContext(new Request('http://contract.test/'));
  await runSteps([step, inspect], context);
}

afterEach(async () => {
  if (!hasMongoDatabase) return;
  for (const database of databases) await dropDatabase(database).catch(() => {});
  databases.clear();
  if (activeProxy) {
    await new Promise((resolve) => activeProxy.close(resolve));
    activeProxy = undefined;
  }
});

if (hasMongoDatabase) {
  runContractSuite({
    cleanup: async () => {},
    createData,
    createOpenFailureCase,
    createSchemaDriftCase,
    name: 'mongo',
    runContextStep,
  });
  runNativeValuesContract({ createNonPortableValueCase, name: 'mongo' });
  runIndexSubstitutionContract({ createIndexSubstituteDriftCase, name: 'mongo' });
  runFirstPrepareContract({ createData, createRecoverableFirstPrepareCase, name: 'mongo' });
} else {
  test.skip('MongoDB contract suite requires DATA_MONGO_URL', () => {});
}
