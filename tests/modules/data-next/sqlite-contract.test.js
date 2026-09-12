import { afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data-next/index.js';
import { runContractSuite } from './contract/suite.js';

const directories = [];
const files = new Map();

function createData({ key = crypto.randomUUID() } = {}) {
  let file = files.get(key);
  if (!file) {
    const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-contract-'));
    directories.push(directory);
    file = join(directory, `${key}.sqlite`);
    files.set(key, file);
  }
  return new Data({ name: 'contract', dialect: 'sqlite', file });
}

function createOpenFailureCase() {
  const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-contract-'));
  directories.push(directory);
  return {
    data: new Data({ name: 'contract', dialect: 'sqlite', file: directory }),
    async repair() {
      rmSync(directory, { recursive: true, force: true });
      writeFileSync(directory, '');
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

const RACE_WORKER = new URL('./contract/sqlite-public-race.worker.js', import.meta.url);

function runWorker(file, gate, id, name) {
  const worker = new Worker(RACE_WORKER, { workerData: { file, gate, id, name } });
  return new Promise((resolve, reject) => {
    worker.on('message', (message) => {
      if (message.type === 'ready') resolve({ worker, ready: true });
      if (message.type === 'failure') reject(new Error(message.message));
    });
    worker.on('error', reject);
  });
}

function workerOutcome(worker) {
  return new Promise((resolve, reject) => {
    worker.on('message', (message) => {
      if (message.type === 'outcome') resolve(message.outcome);
      if (message.type === 'failure') reject(new Error(message.message));
    });
    worker.on('error', reject);
  });
}

async function runConcurrentUpdate({ sequential = false } = {}) {
  const key = crypto.randomUUID();
  const seed = createData({ key });
  const users = seed.model('user', {
    fields: {
      active: 'boolean',
      meta: 'json?',
      name: 'string',
      score: 'number?',
      tags: ['string'],
    },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await seed.open();
  const row = await users.create({ active: true, meta: null, name: 'race', score: null, tags: [] });
  await seed.close();
  const file = files.get(key);
  const gate = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const first = await runWorker(file, gate, row.id, 'first');
  if (sequential) {
    await first.worker.terminate();
    return { discriminates: Atomics.load(gate, 0) === 1 };
  }
  const second = await runWorker(file, gate, row.id, 'second');
  const firstOutcome = workerOutcome(first.worker);
  const secondOutcome = workerOutcome(second.worker);
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1, 2);
  const outcomes = await Promise.all([firstOutcome, secondOutcome]);
  const observer = createData({ key });
  const observedUsers = observer.model('user', {
    fields: {
      active: 'boolean',
      meta: 'json?',
      name: 'string',
      score: 'number?',
      tags: ['string'],
    },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await observer.open();
  const after = await observedUsers.findById(row.id);
  await observer.close();
  return { after, outcomes };
}

async function runContextStep(step, inspect) {
  const context = createContext(new Request('http://contract.test/'));
  await runSteps([step, inspect], context);
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  files.clear();
});

runContractSuite({
  name: 'sqlite',
  createData,
  createOpenFailureCase,
  createSchemaDriftCase,
  runConcurrentUpdate,
  runContextStep,
  cleanup: async () => {},
});
