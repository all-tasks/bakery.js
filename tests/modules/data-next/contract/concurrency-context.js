import { describe, expect, test } from 'bun:test';

import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';

import { close, declareUsers, userInput } from './support.js';

function runConcurrencyContextContract({ createData, name }) {
  describe(`${name} portable concurrency and context contract`, () => {
    test('assigns unique ids to concurrent creates', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const rows = await Promise.all(
        Array.from({ length: 12 }, (_, index) => users.create(userInput(`user-${index}`))),
      );
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      await close(data);
    });

    test('allows exactly one same-revision concurrent update', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const row = await users.create(userInput('Ada'));
      const outcomes = await Promise.allSettled([
        users.updateById(row.id, { active: false }, { revision: row.revision }),
        users.updateById(row.id, { active: false }, { revision: row.revision }),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
      const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
      expect(rejected).toMatchObject({ reason: { code: 'conflict' } });
      await close(data);
    });

    test('injects a frozen view containing only the six model commands', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const context = createContext(new Request('http://contract.test/'));
      await runSteps(
        [
          data.context(),
          async (current) => {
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
          },
        ],
        context,
      );
      await close(data);
    });
  });
}

export { runConcurrencyContextContract };
