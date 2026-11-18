import { afterEach, test } from 'bun:test';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data/index.js';
import { runFirstPrepareContract } from './contract/first-prepare.js';
import { runIndexSubstitutionContract } from './contract/index-substitution.js';
import { runNativeValuesContract } from './contract/native-values.js';
import { runContractSuite } from './contract/suite.js';

const url = process.env.DATA_PG_URL ?? 'postgres://bakery:bakery@127.0.0.1:55432/bakery_test';

// External database contract tests are opt-in: CI sets DATA_PG_URL; a local run
// without it skips the suite instead of failing to reach a server.
const hasPostgresDatabase = Boolean(process.env.DATA_PG_URL);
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
  // `CREATE SCHEMA IF NOT EXISTS` is not itself race-safe under concurrent sessions (the existence
  // check and the creation are not atomic across connections): two `open()` calls sharing the same
  // `key` (the concurrent-first-prepare contract case) can both see "schema absent" and both attempt
  // creation, and the loser's own `CREATE SCHEMA` still fails with `23505` on `pg_namespace`'s
  // unique index the instant the winner's commits - the same class of catalog race
  // `adapters/postgres/schema.ts`'s `ensure()` now tolerates for the table itself (see its own
  // comment). A concurrent-creation conflict here just means the schema this call wanted now exists.
  await admin(`CREATE SCHEMA IF NOT EXISTS "${name}"`).catch((error) => {
    if (error?.code !== 'unique_violation') throw error;
  });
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
// F-1 (docs.local/R0911-data-next-inc9-fix3-codex-review.md, BLOCKER 1): PostgreSQL's `double
// precision` storage physically accepts `Infinity` written through the native escape hatch
// (bypassing `encodeValue`'s own `Number.isFinite` check on the portable write path) - decoded here
// by `codec.ts`'s own `Number.isFinite` check on the way out (see the runtime fix in this task).
async function createNonPortableValueCase() {
  const data = wrappedCreate();
  const probe = data.model('probe', { fields: { score: 'number?' } });
  await data.open();
  const row = await probe.create({ score: null });
  await data.native.run('UPDATE probe SET score = $1 WHERE id = $2', [
    Number.POSITIVE_INFINITY,
    row.id,
  ]);
  return { data, read: () => probe.findById(row.id) };
}
// F-2 (same review, BLOCKER 2): the coordinator's ruling direction - a *declared, non-nullable*
// unique index (a full index, no partial predicate) quietly substituted for an otherwise identical
// partial index. `indexProblems()` now compares `pg_index.indpred` (see the runtime fix in this
// task), so a partial substitute is "incompatible" rather than silently accepted.
async function createIndexSubstituteDriftCase() {
  const key = crypto.randomUUID();
  const initial = wrappedCreate({ key });
  const initialAccounts = initial.model('account', {
    fields: { email: 'string' },
    indexes: [{ fields: ['email'], unique: true }],
  });
  await initial.open();
  await initialAccounts.findMany();
  const indexes = await initial.native.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'account' AND indexname LIKE 'data_%'`,
  );
  const declaredName = indexes[0].indexname;
  await initial.native.run(`DROP INDEX "${declaredName}"`);
  await initial.native.run(
    `CREATE UNIQUE INDEX "${declaredName}" ON "account" (email) WHERE email IS NOT NULL`,
  );
  await initial.close();
  return {
    data: wrappedCreate({ key }),
    declareModel(data) {
      return data.model('account', {
        fields: { email: 'string' },
        indexes: [{ fields: ['email'], unique: true }],
      });
    },
  };
}
async function createRecoverableFirstPrepareCase() {
  const data = wrappedCreate();
  await data.open();
  await data.native.run(`CREATE TABLE "account" (
    "id" text PRIMARY KEY NOT NULL, "revision" double precision NOT NULL,
    "createdAt" double precision NOT NULL, "updatedAt" double precision NOT NULL,
    "email" text NOT NULL
  )`);
  await data.native.run(
    "INSERT INTO \"account\" VALUES ('dup-a', 1, 1, 1, 'dup@example.com'), ('dup-b', 1, 1, 1, 'dup@example.com')",
  );
  const accounts = data.model('account', {
    fields: { email: 'string' },
    indexes: [{ fields: ['email'], unique: true }],
  });
  return {
    data,
    prepare: () => accounts.findMany(),
    recover: () => data.native.run('DELETE FROM "account"'),
  };
}
afterEach(async () => {
  if (!hasPostgresDatabase) return;
  for (const name of schemas) await admin(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
  schemas.clear();
  for (const database of databases) await admin(`DROP DATABASE IF EXISTS "${database}"`);
  databases.clear();
});
if (hasPostgresDatabase) {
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
  runNativeValuesContract({ createNonPortableValueCase, name: 'postgres' });
  runIndexSubstitutionContract({ createIndexSubstituteDriftCase, name: 'postgres' });
  runFirstPrepareContract({
    createData: wrappedCreate,
    createRecoverableFirstPrepareCase,
    name: 'postgres',
  });
} else {
  test.skip('PostgreSQL contract suite requires DATA_PG_URL', () => {});
}
