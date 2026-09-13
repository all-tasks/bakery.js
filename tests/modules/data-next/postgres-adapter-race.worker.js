import { parentPort, workerData } from 'node:worker_threads';

import Data, { DataError } from '../../../modules/data-next/index.js';

const { gate, name, rowId, schema, url } = workerData;

async function run() {
  const data = new Data({ name, dialect: 'postgres', url, options: { schema } });
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  Atomics.add(gate, 0, 1);
  if (Atomics.wait(gate, 1, 0, 15_000) === 'timed-out') {
    throw new Error('PostgreSQL race start barrier timed out');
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
  } finally {
    await data.close();
  }
}

run().catch((error) => {
  parentPort.postMessage({ kind: 'failure', message: `${error?.name}: ${error?.message}` });
});
