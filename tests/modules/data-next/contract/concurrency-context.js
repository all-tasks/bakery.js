import { describe, expect, test } from 'bun:test';

import { createBarrier, observeArrivals, release } from './rendezvous.js';
import { declareUsers, userInput } from './support.js';

const PARTICIPANTS = 2;

async function readRow(data, id) {
  const users = declareUsers(data);
  await data.open();
  try {
    return await users.findById(id);
  } finally {
    await data.close();
  }
}

/** Seeds one row, starts the runner's participants against it, and collects everything the contract
 *  judges the run on. Every value in the result is measured here: `arrived` comes off the
 *  contract's own barrier, `midWindow` and `after` come from sessions the contract opens itself.
 *  The runner supplies behavior (two sessions that really write) and nothing else - it never gets
 *  to report on itself. */
async function collectWindowEvidence({ createData, runConcurrentUpdate }) {
  const key = crypto.randomUUID();
  const seed = createData({ key });
  const seedUsers = declareUsers(seed);
  await seed.open();
  const row = await seedUsers.create(userInput('race'));
  await seed.close();

  const barrier = createBarrier();
  const running = runConcurrentUpdate({ barrier, id: row.id, key, participants: PARTICIPANTS });
  const arrived = await observeArrivals(barrier, PARTICIPANTS);
  const midWindow = await readRow(createData({ key }), row.id);
  release(barrier);
  const outcomes = await running;
  const after = await readRow(createData({ key }), row.id);
  return { after, arrived, midWindow, outcomes, row };
}

/** The discriminating assertion: the one place the suite decides whether a backend really held two
 *  sessions open at the same instant.
 *
 *  `arrived` reaching both participants means both had opened their own session and entered the
 *  update window before either was allowed to write. `midWindow` is the contract's own read at that
 *  instant, through a third session, and still shows the seeded row untouched. A run that executes
 *  its updates one after the other fails one or the other: parked participants never assemble at
 *  the barrier (the count stays below two), and participants that announce arrival without waiting
 *  have already moved the row by the time the second one shows up. `tests/modules/data-next/
 *  concurrency-discrimination.test.js` runs both of those degradations against real workers and
 *  asserts this function rejects them. */
function expectOverlappedWindow(evidence) {
  expect(evidence.arrived).toBe(PARTICIPANTS);
  expect(evidence.midWindow).toMatchObject({ active: true, revision: 1 });
}

/** Deliberately separate from `expectOverlappedWindow`: a strictly sequential run satisfies every
 *  assertion below - one winner, one `conflict`, revision 2 - which is precisely why the outcome
 *  shape can never be the evidence that anything ran concurrently. It is still the contract for
 *  what an optimistic-lock race must produce once the overlap is proven.
 *
 *  The rejected outcome is compared by code only: it crossed a thread boundary as a structured
 *  clone, which cannot carry a class. `DataError` identity is asserted in-process, on every code
 *  the suite raises, by `expectDataError()`. */
function expectSingleWinner(evidence) {
  const fulfilled = evidence.outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const rejected = evidence.outcomes.filter((outcome) => outcome.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(rejected[0]).toMatchObject({ reason: { code: 'conflict' } });
  expect(fulfilled[0].value).toMatchObject({ active: false, id: evidence.row.id, revision: 2 });
  expect(evidence.after).toMatchObject({ active: false, id: evidence.row.id, revision: 2 });
}

function runConcurrencyContextContract({ createData, name, runConcurrentUpdate, runContextStep }) {
  describe(`${name} portable concurrency and context contract`, () => {
    test('assigns unique ids to concurrent creates', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const rows = await Promise.all(
        Array.from({ length: 12 }, (_, index) => users.create(userInput(`user-${index}`))),
      );
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      expect(await users.findMany({ limit: 20 })).toHaveLength(rows.length);
      await data.close();
    });

    test('lets two independent sessions share one revision window and commits exactly one', async () => {
      const evidence = await collectWindowEvidence({ createData, runConcurrentUpdate });
      expectOverlappedWindow(evidence);
      expectSingleWinner(evidence);
    }, 30_000);

    test('injects a frozen view containing only the six model commands', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      // `as` pins the context key the assertions below read. Without it the key is whatever the
      // runner happened to name its `Data`, so this case only passed for a runner that chose
      // "contract" - a coupling that has no business in a backend-neutral suite.
      await runContextStep(data.context({ as: 'contract' }), async (current) => {
        expect(Object.isFrozen(current.contract)).toBe(true);
        expect(Object.isFrozen(current.contract.user)).toBe(true);
        expect(Object.keys(current.contract.user).sort()).toEqual([
          'create',
          'deleteById',
          'findById',
          'findMany',
          'findOne',
          'updateById',
        ]);
        const row = await current.contract.user.create(userInput('Context'));
        expect(await users.findById(row.id)).toMatchObject({ name: 'Context' });
      });
      await data.close();
    });
  });
}

export {
  collectWindowEvidence,
  expectOverlappedWindow,
  expectSingleWinner,
  runConcurrencyContextContract,
};
