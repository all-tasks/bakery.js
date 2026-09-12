import { describe, expect, test } from 'bun:test';

import { declareUsers, expectDataError, userInput } from './support.js';

function runQueryErrorsContract({ createData, name }) {
  describe(`${name} portable query and error contract`, () => {
    test('supports equality where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada', { tags: ['blue', 'green'] }));
      expect(await users.findMany({ where: { name: 'Ada' } })).toHaveLength(1);
      expect((await users.findMany({ where: { name: 'Ada' } }))[0].name).toBe('Ada');
    });

    test('supports in where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await users.create(userInput('Grace'));
      expect(await users.findMany({ where: { name: { in: ['Ada', 'Grace'] } } })).toHaveLength(2);
      expect(await users.findMany({ where: { name: { in: [] } } })).toEqual([]);
    });

    test('supports array-membership where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada', { tags: ['blue', 'green'] }));
      expect(await users.findMany({ where: { tags: { has: 'green' } } })).toHaveLength(1);
      expect((await users.findMany({ where: { tags: { has: 'green' } } }))[0].name).toBe('Ada');
    });

    test('supports string-prefix where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('A%literal'));
      await users.create(userInput('A_literal'));
      await users.create(userInput('Alan'));
      expect((await users.findMany({ where: { name: { startsWith: 'A%' } } }))[0].name).toBe(
        'A%literal',
      );
      expect((await users.findMany({ where: { name: { startsWith: 'A_' } } }))[0].name).toBe(
        'A_literal',
      );
    });

    test('findOne returns the matching row and null for a miss', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['Charlie', 'Ada', 'Bea']) await users.create(userInput(name));
      expect(await users.findOne({ where: { name: 'Bea' } })).toMatchObject({ name: 'Bea' });
      expect(await users.findOne({ where: { name: 'Missing' } })).toBeNull();
    });

    test('orders portable query results independently of pagination', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['Charlie', 'Ada', 'Bea']) await users.create(userInput(name));
      expect((await users.findMany({ orderBy: { name: 'asc' } })).map((row) => row.name)).toEqual([
        'Ada',
        'Bea',
        'Charlie',
      ]);
    });

    test('paginates portable query results independently of ordering', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['Charlie', 'Ada', 'Bea']) await users.create(userInput(name));
      expect(
        (await users.findMany({ orderBy: { name: 'asc' }, limit: 1, offset: 1 }))[0],
      ).toMatchObject({ name: 'Bea' });
      expect(() => users.findMany({ limit: 0 })).toThrow(TypeError);
      expect(() => users.findMany({ offset: -1 })).toThrow(TypeError);
    });

    test('maps uniqueness and invalid data to portable DataError codes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await expectDataError(users.create(userInput('Ada')), 'unique_violation');
      await expectDataError(users.create(userInput('Wrong', { active: 'yes' })), 'invalid_data');
      expect(() => users.findMany({ where: { toString: 'Ada' } })).toThrow(TypeError);
    });
  });
}

export { runQueryErrorsContract };
