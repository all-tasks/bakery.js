// Proves the contract's concurrency assertion can actually fail.
//
// `contract/concurrency-context.js` judges a backend on evidence it measures itself: the arrival
// count on its own barrier, and a third session's read taken while the participants are still
// parked. A green concurrency test is worth nothing unless a run that never overlapped turns it
// red, so this file feeds that same evidence collector two runs that are real in every respect -
// real workers, real connections, real conflict - except for the overlap, and asserts the assertion
// rejects both. The first test also pins down why the outcome shape alone can never be the
// evidence: a strictly sequential run satisfies all of it.

import { afterEach, expect, test } from 'bun:test';

import {
  collectWindowEvidence,
  expectOverlappedWindow,
  expectSingleWinner,
} from './contract/concurrency-context.js';
import {
  runAnnouncedSequentialUpdate,
  runSequentialUpdate,
} from './sqlite-contract-race.fixture.js';
import { createStore } from './sqlite-store.fixture.js';

const store = createStore('discrimination');

function collectDegradedEvidence(run) {
  return collectWindowEvidence({
    createData: store.createData,
    runConcurrentUpdate: ({ barrier, id, key }) => run({ barrier, file: store.fileFor(key), id }),
  });
}

afterEach(() => {
  store.cleanup();
});

test('a strictly sequential run still produces the outcome shape of a race', async () => {
  const evidence = await collectDegradedEvidence(runSequentialUpdate);
  // One winner, one `conflict`, revision 2 - every outcome assertion the contract makes about a
  // race passes here, with the two updates provably never overlapping.
  expectSingleWinner(evidence);
  // And the overlap evidence is absent: the second participant had not even been started while
  // the first was parked at the barrier.
  expect(evidence.arrived).toBeLessThan(2);
  expect(() => expectOverlappedWindow(evidence)).toThrow();
}, 30_000);

test('announcing arrival without overlapping fails the mid-window read', async () => {
  const evidence = await collectDegradedEvidence(runAnnouncedSequentialUpdate);
  // The arrival counter alone is satisfiable by a run that never overlapped, so the contract does
  // not rely on it alone: by the time both participants had announced themselves, the first
  // update had already moved the row, which the contract's own session sees.
  expect(evidence.arrived).toBe(2);
  expect(evidence.midWindow).toMatchObject({ active: false, revision: 2 });
  expect(() => expectOverlappedWindow(evidence)).toThrow();
}, 30_000);
