// Worker side of the two-connection race tests in `sqlite-write.test.js`. A worker owns its own
// connection, ModelStore and busy timeout, and synchronizes with its peer only through the
// SharedArrayBuffer gate - so both writes are issued by two threads at the same instant, unlike two
// `await`s on one JS thread, which SQLite's synchronous driver can never interleave.

import { parentPort, workerData } from 'node:worker_threads';

import { openSqliteSession } from '../../../modules/data-next/adapters/sqlite/open.js';
import { resolveQuery } from '../../../modules/data-next/internal/query.js';
import { GATE, postDefinition, spinUntil } from './sqlite-write-race.fixture.js';

const { file, gate, role, scenario } = workerData;

async function prepare() {
  const session = await openSqliteSession({ name: role, dialect: 'sqlite', file });
  // Without a busy timeout two simultaneous BEGIN IMMEDIATE statements fail fast instead of taking
  // turns, so the loser's outcome would be a coin flip between `busy` and `conflict`. A real
  // deployment configures one; with it the loser waits for the winner's COMMIT and then fails the
  // revision guard, deterministically.
  session.raw.run('PRAGMA busy_timeout = 3000');
  const store = session.bindModel(postDefinition());
  await store.prepare();
  return { session, store };
}

/** Both halves of the start barrier: every worker announces a live connection, then waits until the
 *  whole field has assembled before anyone is allowed to write. */
function lineUp() {
  Atomics.add(gate, GATE.ready, 1);
  spinUntil(gate, GATE.ready, 2);
  Atomics.add(gate, GATE.go, 1);
  spinUntil(gate, GATE.go, 2);
}

function writeRace(store) {
  return store.updateById({
    id: 'one',
    changes: { title: role },
    expectedRevision: 1,
    updatedAt: 2,
  });
}

/** Writes the revision read before the peer deletes the row - the stale read the review asked to
 *  stage explicitly instead of sequencing both statements on one connection. */
async function deleteRace(store) {
  const [observed] = await store.find(resolveQuery(postDefinition(), { where: { id: 'one' } }));
  if (!observed) throw new Error('the seeded row is missing before the delete race');
  Atomics.store(gate, GATE.readDone, 1);
  spinUntil(gate, GATE.deleteDone, 1);
  const outcome = await store.updateById({
    id: 'one',
    changes: { title: 'stale' },
    expectedRevision: observed.revision,
    updatedAt: 3,
  });
  return { observedRevision: observed.revision, outcome };
}

async function deleteRow(store) {
  spinUntil(gate, GATE.readDone, 1);
  const removed = await store.removeById('one');
  Atomics.store(gate, GATE.deleteDone, 1);
  return { removed };
}

async function run() {
  const { session, store } = await prepare();
  lineUp();
  let outcome;
  if (scenario === 'write-race') outcome = await writeRace(store);
  else if (role === 'reader') outcome = await deleteRace(store);
  else outcome = await deleteRow(store);
  await session.close();
  parentPort.postMessage({ type: 'outcome', role, outcome });
  parentPort.close();
}

run().catch((error) => {
  parentPort.postMessage({ type: 'failure', role, message: `${error?.name}: ${error?.message}` });
  parentPort.close();
});
