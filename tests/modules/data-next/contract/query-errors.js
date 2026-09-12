import { describe, expect, test } from 'bun:test';

import { close, declareUsers, expectDataError, userInput } from './support.js';

function runQueryErrorsContract({ createData, name }) {
  describe(`${name} portable query and error contract`, () => {
    test('supports equality where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada', { tags: ['blue', 'green'] }));
      expect(await users.findMany({ where: { name: 'Ada' } })).toHaveLength(1);
      await close(data);
    });

    test('supports in where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await users.create(userInput('Grace'));
      expect(await users.findMany({ where: { name: { in: ['Ada', 'Grace'] } } })).toHaveLength(2);
      await close(data);
    });

    test('supports array-membership where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada', { tags: ['blue', 'green'] }));
      expect(await users.findMany({ where: { tags: { has: 'green' } } })).toHaveLength(1);
      await close(data);
    });

    test('supports string-prefix where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await users.create(userInput('Alan'));
      expect(await users.findMany({ where: { name: { startsWith: 'Al' } } })).toHaveLength(1);
      await close(data);
    });

    test('orders and pages portable query results', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['Charlie', 'Ada', 'Bea']) await users.create(userInput(name));
      const rows = await users.findMany({ orderBy: { name: 'asc' }, limit: 1, offset: 1 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'Bea' });
      await close(data);
    });

    test('maps uniqueness and invalid data to portable DataError codes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await expectDataError(users.create(userInput('Ada')), 'unique_violation');
      await expectDataError(users.create(userInput('Wrong', { active: 'yes' })), 'invalid_data');
      await close(data);
    });
  });
}

export { runQueryErrorsContract };
