import { afterEach, describe, expect, test } from 'bun:test';

import { declareUsers, expectDataError } from './support.js';

/**
 * Runs the two shared "first `prepare()`" contract cases. `createData` is the same base hook every
 * runner already supplies to `runContractSuite`. `createRecoverableFirstPrepareCase` is optional:
 * a backend whose adapter genuinely cannot produce "pre-existing data collides with the unique
 * index the first `prepare()` is about to create" (a SQL adapter's `ensure()` only ever creates a
 * brand-new table's index in the same statement that creates the table itself - there is no window
 * to seed conflicting rows in between without changing that adapter's own behavior, which is out of
 * this task's scope) omits the hook, and the case is not registered for that backend rather than
 * asserting nothing.
 */
function runFirstPrepareContract({ createData, createRecoverableFirstPrepareCase, name }) {
  describe(`${name} first schema preparation contract`, () => {
    const instances = new Set();
    afterEach(async () => {
      await Promise.allSettled([...instances].map((data) => data.close()));
      instances.clear();
    });

    // W-1 (task brief §1 F-6): two distinct `Data` handles racing the very first `prepare()` of the
    // identical declared shape must both succeed - not one winning and the other surfacing a
    // spurious conflict (`unique_violation` or equivalent) for agreeing on the same shape. Every
    // backend can produce this precondition (two real connections, same fresh key, same
    // declaration), so this case carries no capability skip.
    test('lets two distinct Data handles race the very first schema preparation and both succeed', async () => {
      const key = crypto.randomUUID();
      const first = createData({ key });
      const second = createData({ key });
      instances.add(first);
      instances.add(second);
      const firstUsers = declareUsers(first, 'racer');
      const secondUsers = declareUsers(second, 'racer');
      await Promise.all([first.open(), second.open()]);
      const [firstResult, secondResult] = await Promise.all([
        firstUsers.findMany(),
        secondUsers.findMany(),
      ]);
      expect(firstResult).toEqual([]);
      expect(secondResult).toEqual([]);
    });

    if (createRecoverableFirstPrepareCase) {
      // R-4/B-4 (task brief §1 F-3): a first `prepare()` that fails because pre-existing data
      // collides with the newly declared unique index must not leave a half-established schema
      // behind - once the obstruction is cleared, the identical declaration must be able to
      // succeed, not be permanently wedged into `schema_drift` by leftover metadata from the
      // failed attempt.
      test('recovers from a failed first schema preparation instead of leaving a permanent half-state', async () => {
        const { data, prepare, recover } = await createRecoverableFirstPrepareCase();
        instances.add(data);
        await expectDataError(prepare(), 'unique_violation');
        await recover();
        await expect(prepare()).resolves.toEqual([]);
      });
    }
  });
}

export { runFirstPrepareContract };
