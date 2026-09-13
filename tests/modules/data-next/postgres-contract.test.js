import { afterEach } from 'bun:test';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data-next/index.js';
import { runContractSuite } from './contract/suite.js';

const url = process.env.DATA_NEXT_PG_URL ?? 'postgres://bakery:bakery@127.0.0.1:55432/bakery_test';
const schemas = new Set();
const databases = new Set();
function schema(key = crypto.randomUUID()) {
  return `inc8_${key.replaceAll('-', '')}`;
}
async function admin(sql) {
  const data = new Data({ name: 'admin', dialect: 'postgres', url });
  await data.open();
  try {
    await data.native.run(sql);
  } finally {
    await data.close();
  }
}
function createData({ key } = {}) {
  const name = schema(key);
  schemas.add(name);
  return {
    data: new Data({ name, dialect: 'postgres', url, options: { schema: name } }),
    schema: name,
  };
}
async function ensureSchema(name) {
  await admin(`CREATE SCHEMA IF NOT EXISTS "${name}"`);
}
function wrappedCreate(options) {
  const item = createData(options);
  const open = item.data.open.bind(item.data);
  item.data.open = async () => {
    await ensureSchema(item.schema);
    return open();
  };
  return item.data;
}
function createOpenFailureCase() {
  const database = `inc8_${crypto.randomUUID().replaceAll('-', '')}`;
  databases.add(database);
  const databaseUrl = new URL(url);
  databaseUrl.pathname = `/${database}`;
  databaseUrl.search = '';
  databaseUrl.hash = '';
  const data = new Data({
    name: 'bad',
    dialect: 'postgres',
    url: databaseUrl.toString(),
  });
  return {
    data,
    async repair() {
      await admin(`CREATE DATABASE "${database}"`);
    },
  };
}
async function createSchemaDriftCase() {
  const key = crypto.randomUUID();
  const initial = wrappedCreate({ key });
  const users = initial.model('user', { fields: { name: 'string' } });
  await initial.open();
  await users.findMany();
  await initial.close();
  const data = wrappedCreate({ key });
  return {
    data,
    declareDriftedModel: (target) => target.model('user', { fields: { name: 'number' } }),
  };
}
afterEach(async () => {
  for (const name of schemas) await admin(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
  schemas.clear();
  for (const database of databases) await admin(`DROP DATABASE IF EXISTS "${database}"`);
  databases.clear();
});
runContractSuite({
  name: 'postgres',
  createData: wrappedCreate,
  createOpenFailureCase,
  createSchemaDriftCase,
  cleanup: async () => {},
  runContextStep: async (step, inspect) => {
    const context = createContext(new Request('http://contract.test/'));
    await runSteps([step, inspect], context);
  },
});
