import { describe, expect, test } from 'bun:test';

import { close, declareUsers, expectDataError, userInput } from './support.js';

function runCrudValuesContract({ createData, name }) {
  describe(`${name} portable CRUD and value contract`, () => {
    test('round-trips rows and protects system fields', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(
        userInput('Ada', { meta: { roles: ['admin'] }, tags: ['a'] }),
      );
      expect(created).toMatchObject({ name: 'Ada', revision: 1, tags: ['a'] });
      expect(typeof created.id).toBe('string');
      expect(created.updatedAt).toBe(created.createdAt);
      expect(await users.findById(created.id)).toEqual(created);
      await expectDataError(users.create(userInput('Bad', { id: 'forged' })), 'invalid_data');
      await close(data);
    });

    test('updates with revisions and distinguishes conflict from missing', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(userInput('Ada'));
      const updated = await users.updateById(created.id, { active: false }, { revision: 1 });
      expect(updated).toMatchObject({ id: created.id, active: false, revision: 2 });
      await expectDataError(
        users.updateById(created.id, { active: true }, { revision: 1 }),
        'conflict',
      );
      await expectDataError(users.updateById('missing', { active: true }), 'not_found');
      expect(await users.deleteById(created.id)).toBe(true);
      expect(await users.deleteById(created.id)).toBe(false);
      await close(data);
    });

    test('rejects non-portable JSON values without writing rows', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const cyclic = {};
      cyclic.self = cyclic;
      for (const meta of [cyclic, Number.NaN, 1n, undefined]) {
        await expectDataError(
          users.create(userInput(`bad-${String(meta)}`, { meta })),
          'invalid_data',
        );
      }
      expect(await users.findMany()).toEqual([]);
      await close(data);
    });
  });
}

export { runCrudValuesContract };
