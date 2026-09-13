import { afterEach } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data-next/index.js';
import { runContractSuite } from './contract/suite.js';
import { runOverlappingUpdate } from './sqlite-contract-race.fixture.js';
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

/** Supplies the behavior the concurrency contract asks for - two independent sessions writing the
 *  same row inside one window - and nothing else. Every judgement about that run is made by the
 *  contract, from the barrier it created and a session it opens itself. */
function runConcurrentUpdate({ barrier, id, key }) {
  return runOverlappingUpdate({ barrier, file: store.fileFor(key), id });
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
  runConcurrentUpdate,
  runContextStep,
});
