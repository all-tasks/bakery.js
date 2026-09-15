import { afterEach } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data-next/index.js';
import { runFirstPrepareContract } from './contract/first-prepare.js';
import { runIndexSubstitutionContract } from './contract/index-substitution.js';
import { runNativeValuesContract } from './contract/native-values.js';
import { runContractSuite } from './contract/suite.js';
import { createStore } from './sqlite-store.fixture.js';

const store = createStore('contract');

function createOpenFailureCase() {
  // A directory where the database file should be: `open()` fails on a real backend condition, and
  // `repair()` clears it without the contract ever learning what the obstruction was.
  const directory = store.newDirectory();
  return {
    data: new Data({ dialect: 'sqlite', file: directory, name: 'contract' }),
    async repair() {
      rmSync(directory, { force: true, recursive: true });
      writeFileSync(directory, '');
    },
  };
}

async function createSchemaDriftCase() {
  const key = crypto.randomUUID();
  const initial = store.createData({ key });
  const initialUsers = initial.model('user', { fields: { name: 'string' } });
  await initial.open();
  await initialUsers.findMany();
  await initial.close();
  return {
    data: store.createData({ key }),
    declareDriftedModel(data) {
      return data.model('user', { fields: { name: 'number' } });
    },
  };
}

// F-1 (docs.local/R0911-data-next-inc9-fix2-codex-review.md, BLOCKER 1): SQLite's `REAL` storage
// class is an IEEE754 double and physically accepts `Infinity` written through the native escape
// hatch (bypassing `encodeValue`'s own `Number.isFinite` check on the portable write path) - the
// same non-portable-value shape the review's BLOCKER 1 exists for, decoded here by `codec.ts`'s own
// `Number.isFinite` check on the way out.
async function createNonPortableValueCase() {
  const data = store.createData();
  const probe = data.model('probe', { fields: { score: 'number?' } });
  await data.open();
  const row = await probe.create({ score: null });
  await data.native.run('UPDATE probe SET score = ? WHERE id = ?', [
    Number.POSITIVE_INFINITY,
    row.id,
  ]);
  return { data, read: () => probe.findById(row.id) };
}

// F-2 (same review, BLOCKER 2): the coordinator's ruling direction - a *declared, non-nullable*
// unique index (a full index) quietly substituted for an otherwise identical partial index.
// SQLite's own `validateIndexes()` already requires `index.partial === 0` (see schema.ts), so a
// partial substitute is "missing or incompatible" without any adapter change - this only proves
// that requirement is real, not incidental.
async function createIndexSubstituteDriftCase() {
  const key = crypto.randomUUID();
  const initial = store.createData({ key });
  const initialAccounts = initial.model('account', {
    fields: { email: 'string' },
    indexes: [{ fields: ['email'], unique: true }],
  });
  await initial.open();
  await initialAccounts.findMany();
  const indexes = await initial.native.query('PRAGMA index_list("account")');
  const declared = indexes.find((index) => index.origin !== 'pk');
  await initial.native.run(`DROP INDEX "${declared.name}"`);
  await initial.native.run(
    `CREATE UNIQUE INDEX "${declared.name}" ON "account" (email) WHERE email IS NOT NULL`,
  );
  await initial.close();
  return {
    data: store.createData({ key }),
    declareModel(data) {
      return data.model('account', {
        fields: { email: 'string' },
        indexes: [{ fields: ['email'], unique: true }],
      });
    },
  };
}
async function createRecoverableFirstPrepareCase() {
  const data = store.createData();
  await data.open();
  await data.native.run(`CREATE TABLE "account" (
    "id" TEXT PRIMARY KEY NOT NULL, "revision" REAL NOT NULL, "createdAt" REAL NOT NULL,
    "updatedAt" REAL NOT NULL, "email" TEXT NOT NULL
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

async function runContextStep(step, inspect) {
  const context = createContext(new Request('http://contract.test/'));
  await runSteps([step, inspect], context);
}

afterEach(() => {
  store.cleanup();
});

runContractSuite({
  cleanup: async () => {},
  createData: store.createData,
  createOpenFailureCase,
  createSchemaDriftCase,
  name: 'sqlite',
  runContextStep,
});
runNativeValuesContract({ createNonPortableValueCase, name: 'sqlite' });
runIndexSubstitutionContract({ createIndexSubstituteDriftCase, name: 'sqlite' });
runFirstPrepareContract({
  createData: store.createData,
  createRecoverableFirstPrepareCase,
  name: 'sqlite',
});
