import { describe, expect, test } from 'bun:test';

import {
  advanceClock,
  declareUsers,
  expectDataError,
  expectTimestamp,
  userInput,
} from './support.js';

const META = { flag: true, nested: { count: 2, empty: null }, roles: ['admin'] };

function nonPortableJsonValues() {
  const cyclic = {};
  cyclic.self = cyclic;
  const sparse = [1];
  sparse[3] = 2;
  return [
    cyclic,
    sparse,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1n,
    undefined,
    () => 'not json',
    Symbol('meta'),
    { deep: Number.POSITIVE_INFINITY },
    { deep: [1, undefined] },
  ];
}

function runCrudValuesContract({ createData, name }) {
  describe(`${name} portable CRUD and value contract`, () => {
    test('round-trips rows, JSON values and generated system fields', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(
        userInput('Ada', { meta: META, score: 1.5, tags: ['a', 'b'] }),
      );
      expect(created).toMatchObject({
        active: true,
        name: 'Ada',
        revision: 1,
        score: 1.5,
        tags: ['a', 'b'],
      });
      expect(typeof created.id).toBe('string');
      expect(created.id).not.toBe('');
      // Compared against the literal that went in, not against the row's own value: a backend that
      // serializes `json` on the way in and forgets to parse it on the way out round-trips a string
      // that agrees with itself, and every other assertion here would still pass.
      expect(created.meta).toEqual(META);
      expectTimestamp(created.createdAt);
      expectTimestamp(created.updatedAt);
      expect(created.updatedAt).toBe(created.createdAt);
      const found = await users.findById(created.id);
      expect(found).toEqual(created);
      expect(found.meta).toEqual(META);
      await expectDataError(users.create(userInput('Bad', { id: 'forged' })), 'invalid_data');
      await data.close();
    });

    test('round-trips every JSON top-level scalar without changing its type', async () => {
      const data = createData();
      const users = declareUsers(data);
      const values = ['hello', '', '123', '{"a":1}', 'true', 'null', null];
      await data.open();
      for (const [index, meta] of values.entries()) {
        const created = await users.create(userInput(`json-scalar-${index}`, { meta }));
        const found = await users.findById(created.id);
        expect(found).not.toBeNull();
        expect(found.meta).toBe(meta);
        expect(typeof found.meta).toBe(typeof meta);
      }
      await data.close();
    });

    test('returns frozen portable rows', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(userInput('frozen'));
      const found = await users.findById(created.id);
      expect(Object.isFrozen(created)).toBe(true);
      expect(Object.isFrozen(found)).toBe(true);
      await data.close();
    });

    test('moves updatedAt forward on write and never restamps createdAt', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(userInput('Ada'));
      await advanceClock();
      const updated = await users.updateById(created.id, { active: false });
      expectTimestamp(updated.updatedAt);
      expect(updated.updatedAt).toBeGreaterThan(created.updatedAt);
      expect(updated.createdAt).toBe(created.createdAt);
      expect(await users.findById(created.id)).toEqual(updated);
      await data.close();
    });

    test('updates with revisions and leaves the row untouched on conflict', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(userInput('Ada'));
      const updated = await users.updateById(created.id, { active: false }, { revision: 1 });
      expect(updated).toMatchObject({ active: false, id: created.id, revision: 2 });
      const advanced = await users.updateById(updated.id, { score: 2 }, { revision: 2 });
      expect(advanced).toMatchObject({ active: false, id: created.id, revision: 3, score: 2 });
      const beforeConflict = await users.findById(created.id);
      expect(beforeConflict).toEqual(advanced);
      await advanceClock();
      await expectDataError(
        users.updateById(created.id, { active: true, score: 9 }, { revision: 2 }),
        'conflict',
      );
      await expectDataError(
        users.updateById(created.id, { active: true, score: 9 }, { revision: 4 }),
        'conflict',
      );
      // A rejected business rule may not write half of its patch: re-read the row rather than treat
      // the rejection itself as proof that nothing happened. The clock tick above means even a
      // patch that wrote the same values would show up as a moved `updatedAt`.
      expect(await users.findById(created.id)).toEqual(beforeConflict);
      await expectDataError(users.updateById('missing', { active: true }), 'not_found');
      expect(await users.deleteById(created.id)).toBe(true);
      expect(await users.deleteById(created.id)).toBe(false);
      expect(await users.findById(created.id)).toBeNull();
      await data.close();
    });

    test('stores null only where a field is declared nullable', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const blank = await users.create(userInput('blank'));
      expect(blank.meta).toBeNull();
      expect(blank.score).toBeNull();
      const filled = await users.create(userInput('filled', { meta: { a: 1 }, score: 0 }));
      expect(filled).toMatchObject({ score: 0 });
      expect(filled.meta).toEqual({ a: 1 });
      expect(await users.findById(blank.id)).toEqual(blank);
      for (const field of ['active', 'name', 'tags']) {
        await expectDataError(
          users.create(userInput(`null-${field}`, { [field]: null })),
          'invalid_data',
        );
      }
      // Nullable widens what a present value may be; it never makes the field optional, so every
      // backend stores the same complete row shape (modules/data-next/README.md).
      const withoutScore = userInput('missing-nullable');
      delete withoutScore.score;
      await expectDataError(users.create(withoutScore), 'invalid_data');
      const nulls = await users.findMany({ orderBy: { name: 'asc' }, where: { score: null } });
      expect(nulls.map((row) => row.id)).toEqual([blank.id]);
      await data.close();
    });

    test('rejects non-portable JSON values without writing rows', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const [index, meta] of nonPortableJsonValues().entries()) {
        await expectDataError(users.create(userInput(`bad-${index}`, { meta })), 'invalid_data');
      }
      await expectDataError(
        users.create(userInput('bad-score', { score: Number.POSITIVE_INFINITY })),
        'invalid_data',
      );
      expect(await users.findMany()).toEqual([]);
      await data.close();
    });

    test('rejects every forged system field on create and patch without changing data', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      const created = await users.create(userInput('Ada'));
      for (const field of ['id', 'revision', 'createdAt', 'updatedAt']) {
        const before = await users.findById(created.id);
        await expectDataError(
          users.create(userInput(`new-${field}`, { [field]: 'forged' })),
          'invalid_data',
        );
        await expectDataError(users.updateById(created.id, { [field]: 'forged' }), 'invalid_data');
        expect(await users.findById(created.id)).toEqual(before);
      }
      await data.close();
    });

    test('rejects prototype-named fields, sparse arrays, and invalid values with a TypeError cause', async () => {
      const data = createData();
      const users = declareUsers(data);
      await data.open();
      for (const field of ['__proto__', 'toString', 'constructor']) {
        const before = await users.findMany();
        const input = Object.fromEntries([...Object.entries(userInput(field)), [field, 'forged']]);
        const error = await expectDataError(users.create(input), 'invalid_data');
        expect(error.cause).toBeInstanceOf(TypeError);
        expect(await users.findMany()).toEqual(before);
      }
      const sparse = new Array(2);
      sparse[1] = 'present';
      const error = await expectDataError(
        users.create(userInput('sparse', { tags: sparse })),
        'invalid_data',
      );
      expect(error.cause).toBeInstanceOf(TypeError);
      expect(await users.findMany()).toEqual([]);
      await data.close();
    });
  });
}

export { runCrudValuesContract };
