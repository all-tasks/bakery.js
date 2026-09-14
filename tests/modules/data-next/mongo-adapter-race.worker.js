import { parentPort, workerData } from 'node:worker_threads';

import Data, { DataError } from '../../../modules/data-next/index.js';

const { gate, name, rowId, database, url } = workerData;
const RELEASE = 0;

// Both workers open their own real `Data`/`MongoClient` connection (never a shared/muxed session -
// see contract/concurrency-context.js's header on what that suite alone cannot prove) and block on
// the same `Atomics` barrier until the main thread releases both at once, so the two
// `updateById(..., { revision: 1 })` calls are dispatched from two independent OS threads as close
// to simultaneously as the runtime allows - genuine cross-connection concurrent dispatch, not two
// `Promise`s whose synchronous prelude happened to run one after another on a single event loop
// (see docs.local/agent-session-data-next/review-checklist.md, item D14).
async function run() {
  const data = new Data({ name, dialect: 'mongo', url, database });
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  try {
    parentPort.postMessage({ kind: 'ready', name });
    if (Atomics.wait(gate, RELEASE, 0, 15_000) === 'timed-out') {
      throw new Error('mongo race release barrier timed out');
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
  } finally {
    await data.close();
  }
}

run().catch((error) => {
  parentPort.postMessage({ kind: 'failure', message: `${error?.name}: ${error?.message}` });
});
