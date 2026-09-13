// Starts the participants of the sqlite contract's concurrent-update run. A test helper, never a
// test - `bun test` only collects `*.test.js`.
//
// `runOverlappingUpdate` is what `sqlite-contract.test.js` hands the contract. The two degraded
// variants below exist so `concurrency-discrimination.test.js` can prove the contract's overlap
// assertion actually fails on a run that is real in every respect except the overlap; they are
// deliberate controls and are never handed to the contract as the backend's implementation.

import { Worker } from 'node:worker_threads';

const RACE_WORKER = new URL('./sqlite-contract-race.worker.js', import.meta.url);

const PARTICIPANT_NAMES = ['first', 'second'];

function startParticipant({ announceAfterWrite = false, barrier, file, id, name }) {
  const worker = new Worker(RACE_WORKER, {
    workerData: { announceAfterWrite, barrier, file, id, name },
  });
  const outcome = new Promise((resolve, reject) => {
    worker.on('message', (message) => {
      if (message.type === 'outcome') resolve(message.outcome);
      if (message.type === 'failure') reject(new Error(message.message));
    });
    worker.on('error', reject);
  });
  return outcome.finally(() => worker.terminate());
}

/** The real thing: both participants start at once and each blocks at the contract's barrier until
 *  it is released, so the two updates are issued by two threads inside one revision window. */
function runOverlappingUpdate({ barrier, file, id }) {
  return Promise.all(
    PARTICIPANT_NAMES.map((name) => startParticipant({ barrier, file, id, name })),
  );
}

/** Degradation control: the same real workers on the same real database, zero overlap. The second
 *  participant is not started until the first has finished, so the contract's arrival count never
 *  reaches two - while the outcomes it produces are indistinguishable from a real race. */
async function runSequentialUpdate({ barrier, file, id }) {
  const outcomes = [];
  for (const name of PARTICIPANT_NAMES) {
    outcomes.push(await startParticipant({ barrier, file, id, name }));
  }
  return outcomes;
}

/** Degradation control for the other half of the evidence: participants do announce arrival, so the
 *  barrier's counter does reach two, but each one only announces itself once its own write is
 *  committed, and they still run one after the other. The count alone cannot tell this from a real
 *  race; the contract's mid-window read can, because the first update has already landed by the
 *  time the second participant shows up. */
async function runAnnouncedSequentialUpdate({ barrier, file, id }) {
  const outcomes = [];
  for (const name of PARTICIPANT_NAMES) {
    outcomes.push(await startParticipant({ announceAfterWrite: true, barrier, file, id, name }));
  }
  return outcomes;
}

export { runAnnouncedSequentialUpdate, runOverlappingUpdate, runSequentialUpdate };
