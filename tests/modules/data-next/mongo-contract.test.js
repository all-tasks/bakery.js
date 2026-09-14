// Drives the portable contract suite against a real MongoDB instance (`tests/modules/data-next/
// contract/**` is frozen and backend-unaware - see that directory's suite.js). D-1 (task brief):
// `createData({ key })` maps the same key to the same database name, a fresh `Data`/connection per
// call, never a cached instance.
//
// `createOpenFailureCase()` has no PostgreSQL-style "database does not exist yet" analog: MongoDB
// creates a database lazily on first write, so pointing at an absent database name never fails
// `open()`. This runner instead reserves a TCP port that starts out with nothing listening on it -
// a real, backend-observable connection failure (the driver's own `connect()` genuinely cannot
// reach anything) - and `repair()` starts a proxy forwarding that port to the real
// `DATA_NEXT_MONGO_URL` host, restoring end-to-end connectivity for the exact same config a second
// `open()` reuses. The port is reserved once at module load (`createOpenFailureCase()` itself must
// stay synchronous - the contract calls it without `await`, see contract/lifecycle.js).
import { afterEach } from 'bun:test';
import net from 'node:net';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data-next/index.js';
import { runContractSuite } from './contract/suite.js';

const url = process.env.DATA_NEXT_MONGO_URL ?? 'mongodb://127.0.0.1:27017';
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

async function runContextStep(step, inspect) {
  const context = createContext(new Request('http://contract.test/'));
  await runSteps([step, inspect], context);
}

afterEach(async () => {
  for (const database of databases) await dropDatabase(database).catch(() => {});
  databases.clear();
  if (activeProxy) {
    await new Promise((resolve) => activeProxy.close(resolve));
    activeProxy = undefined;
  }
});

runContractSuite({
  cleanup: async () => {},
  createData,
  createOpenFailureCase,
  createSchemaDriftCase,
  name: 'mongo',
  runContextStep,
});
