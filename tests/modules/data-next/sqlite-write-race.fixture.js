// Shared vocabulary for the real two-connection race tests: `sqlite-write-race.worker.js` and
// `sqlite-write.test.js` must agree on the model, the seed row and the SharedArrayBuffer gate.
// A test helper, never a test - `bun test` only collects `*.test.js`.

import { declareModel } from '../../../modules/data-next/internal/declaration.js';

/** Gate slots. `ready` and `go` are the two halves of the start barrier; `readDone` and
 *  `deleteDone` stage the read -> delete -> stale-update interleaving. */
const GATE = { ready: 0, go: 1, readDone: 2, deleteDone: 3 };

function createGate() {
  const slots = Object.keys(GATE).length;
  return new Int32Array(new SharedArrayBuffer(slots * Int32Array.BYTES_PER_ELEMENT));
}

function postDefinition() {
  return declareModel('post', {
    fields: { title: 'string', active: 'boolean', tags: ['string'], score: 'number?' },
    indexes: [{ fields: ['title'], unique: true }],
  });
}

function postRow(id, title = 'First') {
  return {
    id,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    title,
    active: true,
    tags: ['a'],
    score: null,
  };
}

/** Blocks the calling thread until `slot` reaches `count`. A SharedArrayBuffer barrier is what
 *  makes the two writes land at the same instant: each thread is already inside its own write when
 *  it leaves this loop. The budget turns a dead peer into a visible failure instead of a hang. */
function spinUntil(gate, slot, count, budget = 5_000) {
  const deadline = performance.now() + budget;
  while (Atomics.load(gate, slot) < count) {
    if (performance.now() > deadline) throw new Error(`race gate[${slot}] never reached ${count}`);
  }
}

export { createGate, GATE, postDefinition, postRow, spinUntil };
