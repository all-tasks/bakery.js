import { describe, expect, test } from 'bun:test';

import { declareUsers, userInput } from './support.js';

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
      await data.close();
    });

    test('allows exactly one same-revision concurrent update', async () => {
      const { after, outcomes } = await runConcurrentUpdate();
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
      expect(outcomes.find((outcome) => outcome.status === 'rejected')).toMatchObject({
        reason: { code: 'conflict' },
      });
      expect(after).toMatchObject({ active: false, revision: 2 });
    });

    test('fails the injected sequential degradation control', async () => {
      const control = await runConcurrentUpdate({ sequential: true });
      expect(control.discriminates).toBe(true);
    });

    test('injects a frozen view containing only the six model commands', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await runContextStep(data.context(), async (current) => {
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

export { runConcurrencyContextContract };
