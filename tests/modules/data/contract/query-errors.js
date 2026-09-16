import { describe, expect, test } from 'bun:test';

import { declareUsers, expectDataError, userInput } from './support.js';

// Every `where` case below seeds rows that must *not* match alongside the one that must, and
// asserts the matched ids rather than a row count: a single-row fixture makes `toHaveLength(1)`
// true for a backend that ignores `where` entirely, which is how an earlier revision of this suite
// let exactly that degradation through five of its eight query assertions.
function runQueryErrorsContract({ createData, name }) {
  describe(`${name} portable query and error contract`, () => {
    test('supports equality where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const ada = await users.create(userInput('Ada'));
      await users.create(userInput('Adam'));
      await users.create(userInput('Grace'));
      const matched = await users.findMany({ orderBy: { name: 'asc' }, where: { name: 'Ada' } });
      expect(matched.map((row) => row.id)).toEqual([ada.id]);
      expect(await users.findMany({ where: { name: 'nobody' } })).toEqual([]);
      expect(await users.findMany({ where: { active: false } })).toEqual([]);
      await data.close();
    });

    test('supports in where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await users.create(userInput('Grace'));
      await users.create(userInput('Linus'));
      const matched = await users.findMany({
        orderBy: { name: 'asc' },
        where: { name: { in: ['Ada', 'Grace'] } },
      });
      expect(matched.map((row) => row.name)).toEqual(['Ada', 'Grace']);
      expect(await users.findMany({ where: { name: { in: [] } } })).toEqual([]);
      await data.close();
    });

    test('supports array-membership where shapes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const ada = await users.create(userInput('Ada', { tags: ['blue', 'green'] }));
      await users.create(userInput('Grace', { tags: ['red'] }));
      await users.create(userInput('Linus', { tags: [] }));
      const matched = await users.findMany({
        orderBy: { name: 'asc' },
        where: { tags: { has: 'green' } },
      });
      expect(matched.map((row) => row.id)).toEqual([ada.id]);
      expect(await users.findMany({ where: { tags: { has: 'purple' } } })).toEqual([]);
      await data.close();
    });

    test('supports string-prefix where shapes and escapes wildcards in the operand', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['A%literal', 'A_literal', 'AXliteral', 'Alan']) {
        await users.create(userInput(name));
      }
      // `AXliteral` is the decoy for an unescaped `_` and `Alan` for an unescaped `%`; ordering is
      // requested explicitly, because insertion order is not a portable guarantee.
      const percent = await users.findMany({
        orderBy: { name: 'asc' },
        where: { name: { startsWith: 'A%' } },
      });
      expect(percent.map((row) => row.name)).toEqual(['A%literal']);
      const underscore = await users.findMany({
        orderBy: { name: 'asc' },
        where: { name: { startsWith: 'A_' } },
      });
      expect(underscore.map((row) => row.name)).toEqual(['A_literal']);
      const all = await users.findMany({
        orderBy: { name: 'asc' },
        where: { name: { startsWith: 'A' } },
      });
      expect(all).toHaveLength(4);
      await data.close();
    });

    test('matches string prefixes with ASCII case folding only', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await users.create(userInput('ada-lower'));
      await users.create(userInput('Bea'));
      // This contract promises ASCII folding only; non-ASCII case folding remains backend-defined.
      for (const prefix of ['ada', 'ADA']) {
        const matched = await users.findMany({ where: { name: { startsWith: prefix } } });
        expect(matched.map((row) => row.name).sort()).toEqual(['Ada', 'ada-lower']);
      }
      await data.close();
    });

    test('findOne returns the matching row and null for a miss', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['Charlie', 'Ada', 'Bea']) await users.create(userInput(name));
      expect(await users.findOne({ where: { name: 'Bea' } })).toMatchObject({ name: 'Bea' });
      expect(await users.findOne({ where: { name: 'Missing' } })).toBeNull();
      await data.close();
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
      expect((await users.findMany({ orderBy: { name: 'desc' } })).map((row) => row.name)).toEqual([
        'Charlie',
        'Bea',
        'Ada',
      ]);
      await data.close();
    });

    test('orders null values first for ascending and last for descending results', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      // Non-null values are inserted in descending (2, then 1) order on purpose: a backend that
      // ignores `orderBy` and just returns insertion order would produce [null, 2, 1, null] here,
      // which fails both assertions below - insertion order ascending would have passed them.
      await users.create(userInput('null-a', { score: null }));
      await users.create(userInput('two', { score: 2 }));
      await users.create(userInput('one', { score: 1 }));
      await users.create(userInput('null-b', { score: null }));
      const asc = await users.findMany({ orderBy: { score: 'asc' } });
      const desc = await users.findMany({ orderBy: { score: 'desc' } });
      expect(asc.map((row) => row.score)).toEqual([null, null, 1, 2]);
      expect(desc.map((row) => row.score)).toEqual([2, 1, null, null]);
      await data.close();
    });

    test('paginates portable query results independently of ordering', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const name of ['Charlie', 'Ada', 'Bea']) await users.create(userInput(name));
      const page = await users.findMany({ limit: 1, offset: 1, orderBy: { name: 'asc' } });
      expect(page.map((row) => row.name)).toEqual(['Bea']);
      expect(() => users.findMany({ limit: 0 })).toThrow(TypeError);
      expect(() => users.findMany({ offset: -1 })).toThrow(TypeError);
      await data.close();
    });

    test('maps uniqueness and invalid data to portable DataError codes', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      await users.create(userInput('Ada'));
      await expectDataError(users.create(userInput('Ada')), 'unique_violation');
      await expectDataError(users.create(userInput('Wrong', { active: 'yes' })), 'invalid_data');
      expect(() => users.findMany({ where: { toString: 'Ada' } })).toThrow(TypeError);
      expect(await users.findMany()).toHaveLength(1);
      await data.close();
    });
  });
}

export { runQueryErrorsContract };
