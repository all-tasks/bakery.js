import { parentPort, workerData } from 'node:worker_threads';

import Data from '../../../../modules/data-next/index.js';

const { file, gate, id, name } = workerData;

function usersFor(data) {
  return data.model('user', {
    fields: {
      active: 'boolean',
      meta: 'json?',
      name: 'string',
      score: 'number?',
      tags: ['string'],
    },
    indexes: [{ fields: ['name'], unique: true }],
  });
}

async function run() {
  const data = new Data({ name: `contract-race-${name}`, dialect: 'sqlite', file });
  const users = usersFor(data);
  await data.open();
  await users.findById(id);
  Atomics.add(gate, 0, 1);
  parentPort.postMessage({ type: 'ready' });
  Atomics.wait(gate, 1, 0, 100);
  try {
    let row;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        row = await users.updateById(id, { active: false }, { revision: 1 });
        break;
      } catch (error) {
        if (error.code !== 'busy' || attempt === 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    parentPort.postMessage({ type: 'outcome', outcome: { status: 'fulfilled', value: row } });
  } catch (error) {
    parentPort.postMessage({
      type: 'outcome',
      outcome: { status: 'rejected', reason: { code: error.code } },
    });
  } finally {
    await data.close();
  }
}

run().catch((error) => parentPort.postMessage({ type: 'failure', message: error.message }));
