import { parentPort, workerData } from 'node:worker_threads';

import Data, { DataError } from '../../../modules/data-next/index.js';

const { gate, role, mode, name, rowId, schema, url } = workerData;
const HOLDING = 0;
const RELEASE = 1;
const ALPHA_DONE = 2;
const RACE_TIMEOUT = 15_000;

// Alpha opens a real PostgreSQL transaction, runs the update inside it (so the row lock is
// acquired but not released), then blocks synchronously on the RELEASE gate before letting the
// transaction commit. This gives the main thread a real, observable "lock held, uncommitted"
// window instead of just a synchronized start time.
async function runAlpha(data, users) {
  let updatedRow;
  await data.native.transaction(async () => {
    updatedRow = await users.updateById(rowId, { name }, { revision: 1 });
    Atomics.store(gate, HOLDING, 1);
    Atomics.notify(gate, HOLDING);
    if (Atomics.wait(gate, RELEASE, 0, RACE_TIMEOUT) === 'timed-out') {
      throw new Error('PostgreSQL race release barrier timed out');
    }
  });
  Atomics.store(gate, ALPHA_DONE, 1);
  Atomics.notify(gate, ALPHA_DONE);
  parentPort.postMessage({ kind: 'updated', name, row: updatedRow });
}

// Beta waits for one of two signals depending on `mode`:
// - 'overlap': alpha has acquired the row lock but not committed yet, so beta's update is
//   expected to block on that lock (the physical overlap this test exists to prove).
// - 'serial': alpha has fully committed already, so beta's update runs with no contention at
//   all (the negative control: the same lock-wait check must find nothing here).
async function runBeta(users) {
  const waitIndex = mode === 'serial' ? ALPHA_DONE : HOLDING;
  if (Atomics.wait(gate, waitIndex, 0, RACE_TIMEOUT) === 'timed-out') {
    throw new Error(`PostgreSQL race ${mode} start barrier timed out`);
  }
  try {
    const row = await users.updateById(rowId, { name }, { revision: 1 });
    parentPort.postMessage({ kind: 'updated', name, row });
  } catch (error) {
    if (error instanceof DataError && error.code === 'conflict') {
      parentPort.postMessage({ kind: 'conflict', name });
      return;
    }
    throw error;
  }
}

async function run() {
  const data = new Data({ name, dialect: 'postgres', url, options: { schema } });
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  try {
    if (role === 'alpha') await runAlpha(data, users);
    else await runBeta(users);
  } finally {
    await data.close();
  }
}

run().catch((error) => {
  parentPort.postMessage({ kind: 'failure', message: `${error?.name}: ${error?.message}` });
});
