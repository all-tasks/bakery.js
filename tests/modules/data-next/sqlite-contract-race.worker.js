// One participant in the sqlite contract's concurrent-update run: an independent `Data` session, on
// its own thread, over the shared database file. Two threads and two connections is the only way
// two writes can genuinely overlap here - `bun:sqlite` is synchronous, so two `await`s on one JS
// thread can never interleave inside a write.
//
// Public API only: `new Data(...)`, `data.model()` (through the contract's own `declareUsers`, so
// the declaration cannot drift from the one the contract seeds with), `findById`, `updateById`.
// Runner-side rather than under `contract/**` because it hard-codes `dialect: 'sqlite'`: a Postgres
// runner brings its own participant, and only `runConcurrentUpdate`'s shape is portable.

import { parentPort, workerData } from 'node:worker_threads';

import Data, { RETRYABLE_DATA_ERROR_CODES } from '../../../modules/data-next/index.js';
import { arrive, awaitRelease } from './contract/rendezvous.js';
import { declareUsers } from './contract/support.js';

const { announceAfterWrite, barrier, file, id, name } = workerData;

const BUSY_BUDGET_MS = 5_000;

/** Two real connections mean one of them can find the write lock taken. `busy` is the module's own
 *  "retry the same operation unchanged" class and `RETRYABLE_DATA_ERROR_CODES` is the public list
 *  that says so, which is exactly what a deployment would do here. Bounded by a deadline rather
 *  than an attempt count, and an exhausted budget rethrows the `busy` error rather than swallowing
 *  it - the contract then sees a race that failed, never a green one. */
async function updateWithRetry(users) {
  const deadline = Date.now() + BUSY_BUDGET_MS;
  for (;;) {
    try {
      return await users.updateById(id, { active: false }, { revision: 1 });
    } catch (error) {
      if (!RETRYABLE_DATA_ERROR_CODES.has(error.code) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
}

async function settle(users) {
  try {
    return { status: 'fulfilled', value: await updateWithRetry(users) };
  } catch (error) {
    return { reason: { code: error.code }, status: 'rejected' };
  }
}

async function run() {
  const data = new Data({ dialect: 'sqlite', file, name: `contract-race-${name}` });
  const users = declareUsers(data);
  await data.open();
  // Prepares the store before announcing arrival, so the only thing left inside the window is the
  // update itself.
  await users.findById(id);
  if (!announceAfterWrite) {
    arrive(barrier);
    awaitRelease(barrier);
  }
  const outcome = await settle(users);
  // `announceAfterWrite` is the degradation control driven by concurrency-discrimination.test.js: a
  // participant that reaches the barrier only once its own write is already committed. The counter
  // still climbs to two, so it models a runner whose arrivals are honest-looking but whose sessions
  // were never in the window together - and because the write is already done, the contract's
  // mid-window read finds a moved row rather than racing one.
  if (announceAfterWrite) arrive(barrier);
  parentPort.postMessage({ outcome, type: 'outcome' });
  await data.close();
}

run().catch((error) => parentPort.postMessage({ message: error.message, type: 'failure' }));
