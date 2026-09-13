import { describe, expect, test } from 'bun:test';

import { DataError } from '../../../../modules/data-next/index.js';
import { declareUsers, userInput } from './support.js';

async function readRow(data, id) {
  const users = declareUsers(data);
  await data.open();
  try {
    return await users.findById(id);
  } finally {
    await data.close();
  }
}

/**
 * The contract owns both committing handles and creates each one through `createData({ key })`.
 * This proves that two distinct `Data` handles submit commands based on the same revision window
 * and that exactly one lands. It does not prove their underlying sessions are independent in this
 * process: a mux wrapper that forwards every command to one shared session per key defeats this
 * criterion. Backend-native tests prove session independence instead (SQLite:
 * `sqlite-write.test.js`; PostgreSQL: `postgres-adapter.test.js`), not this suite. Physical
 * serialization is normal for synchronous stores and for stores that wait on row locks.
 */
async function collectConcurrentCommitEvidence({ createData }) {
  const key = crypto.randomUUID();
  const first = createData({ key });
  const second = createData({ key });
  expect(first).not.toBe(second);

  const firstUsers = declareUsers(first);
  const secondUsers = declareUsers(second);
  await first.open();
  const row = await firstUsers.create(userInput('race'));
  await second.open();

  try {
    const outcomes = await Promise.allSettled([
      firstUsers.updateById(row.id, { active: false, score: 1 }, { revision: 1 }),
      secondUsers.updateById(row.id, { active: false, score: 2 }, { revision: 1 }),
    ]);
    const reader = createData({ key });
    expect(reader).not.toBe(first);
    expect(reader).not.toBe(second);
    const after = await readRow(reader, row.id);
    return { after, outcomes, row };
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
  }
}

function expectSingleWinner(evidence) {
  const fulfilled = evidence.outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const rejected = evidence.outcomes.filter((outcome) => outcome.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason).toBeInstanceOf(DataError);
  expect(rejected[0]).toMatchObject({ reason: { code: 'conflict' } });
  expect(fulfilled[0].value).toMatchObject({ active: false, id: evidence.row.id, revision: 2 });
  expect(evidence.after).toEqual(fulfilled[0].value);
}

function runConcurrencyContextContract({ createData, name, runContextStep }) {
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

    test('lets two distinct Data handles share one revision window and commits exactly one', async () => {
      const evidence = await collectConcurrentCommitEvidence({ createData });
      expectSingleWinner(evidence);
    }, 30_000);

    test('injects a frozen view containing only the six model commands', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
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

export { collectConcurrentCommitEvidence, expectSingleWinner, runConcurrencyContextContract };
