import { afterEach, describe, expect, test } from 'bun:test';

import Data, { DataError } from '../../../modules/data-next/index.js';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';
import { DataLifecycle } from '../../../modules/data-next/internal/lifecycle.js';
import { setOpenerForTesting } from '../../../modules/data-next/internal/openers.js';

const openData = async () => {
  const data = new Data({ name: 'data', dialect: 'sqlite', file: ':memory:' });
  const users = data.model('user', {
    fields: {
      active: 'boolean',
      meta: 'json?',
      name: 'string',
      score: 'number?',
      tags: ['string'],
    },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await data.open();
  return { data, users };
};

/** Asserts `users.create(input)` rejects with a specific `code`/`message`/`cause` shape - never
 *  just "any `DataError`" - and that the row table is unchanged afterward, proving the rejected
 *  write never partially landed. */
async function expectCreateRejected(users, input, messagePattern) {
  const before = await users.findMany({});
  await expect(users.create(input)).rejects.toMatchObject({
    code: 'invalid_data',
    message: expect.stringMatching(messagePattern),
    cause: expect.any(TypeError),
  });
  expect(await users.findMany({})).toEqual(before);
}

describe('data-next Model', () => {
  let data;

  afterEach(async () => {
    await data?.close();
  });

  test('assembles a created row with an id, matching timestamps, and revision 1', async () => {
    const inserted = [];
    const restoreOpener = setOpenerForTesting('sqlite', async () => ({
      bindModel: () => ({
        prepare: async () => ({ ok: true, warnings: [] }),
        insert: async (row) => {
          inserted.push(row);
          return row;
        },
      }),
      close: async () => {},
      kind: 'sqlite',
      native: {},
      raw: null,
    }));
    try {
      data = new Data({ name: 'clocked', dialect: 'sqlite', file: ':memory:' });
      const model = data.model('clocked', { fields: { name: 'string' } });
      await data.open();
      const created = await model.create({ name: 'Ada' });
      expect(created).toMatchObject({ name: 'Ada', revision: 1 });
      expect(typeof created.id).toBe('string');
      expect(created.id.length).toBeGreaterThan(0);
      expect(Number.isSafeInteger(created.createdAt)).toBe(true);
      expect(created.updatedAt).toBe(created.createdAt);
      expect(inserted).toHaveLength(1);
    } finally {
      restoreOpener();
    }
  });

  test('resolves queries exactly once, in Model, above an adapter-neutral fake store', async () => {
    const received = {};
    const restoreOpener = setOpenerForTesting('sqlite', async () => ({
      bindModel: () => ({
        prepare: async () => ({ ok: true, warnings: [] }),
        find: async (query) => {
          received.find = query;
          return [];
        },
      }),
      close: async () => {},
      kind: 'sqlite',
      native: {},
      raw: null,
    }));
    try {
      data = new Data({ name: 'probe', dialect: 'sqlite', file: ':memory:' });
      const model = data.model('probe', { fields: { name: 'string' } });
      await data.open();

      // A resolved query is an already-parsed AST - `where` is an array of `{ field, op, value }`
      // conditions, not the raw `{ name: 'ada' }` an application wrote. This fake store has no
      // adapter code at all (no SQLite, no query.ts import of its own): if it ever received the
      // raw shape instead, resolution would have leaked into (or been left to) some other layer,
      // which is exactly what BLOCKER-1 forbids - every backend must receive the same
      // already-resolved AST.
      await model.findMany({ where: { name: 'ada' } });
      expect(received.find).toEqual({
        where: [{ field: 'name', op: 'eq', value: 'ada' }],
        limit: 50,
      });

      await model.findById('ada');
      expect(received.find).toEqual({
        where: [{ field: 'id', op: 'eq', value: 'ada' }],
        limit: 50,
      });

      await model.findOne({ where: { name: 'ada' } });
      expect(received.find).toEqual({
        where: [{ field: 'name', op: 'eq', value: 'ada' }],
        limit: 50,
      });
    } finally {
      restoreOpener();
    }
  });

  test('creates, reads, updates, and deletes complete rows', async () => {
    ({ data } = await openData());
    const users = data.model('duplicate', { fields: { label: 'string' } });
    const created = await users.create({ label: 'one' });
    expect(created).toMatchObject({ label: 'one', revision: 1 });
    expect(typeof created.id).toBe('string');
    expect(Number.isSafeInteger(created.createdAt)).toBe(true);
    expect(created.updatedAt).toBe(created.createdAt);
    expect(await users.findById(created.id)).toEqual(created);
    expect(await users.findOne({ where: { label: 'one' } })).toEqual(created);
    const updated = await users.updateById(created.id, { label: 'two' }, { revision: 1 });
    expect(updated).toMatchObject({ id: created.id, label: 'two', revision: 2 });
    expect(await users.deleteById(created.id)).toBe(true);
    expect(await users.deleteById(created.id)).toBe(false);
    expect(await users.findById(created.id)).toBeNull();
  });

  test('rejects system, unknown, inherited, and invalid JSON input', async () => {
    const opened = await openData();
    data = opened.data;
    const { users } = opened;
    const invalid = async (input) => {
      await expect(users.create(input)).rejects.toMatchObject({
        code: 'invalid_data',
        cause: expect.any(TypeError),
      });
    };
    await invalid({ name: 'n', active: true, tags: [], id: 'forged' });
    await invalid({ name: 'n', active: true, tags: [], extra: true });
    await invalid(
      Object.assign(Object.create({ toString: 'forged' }), { name: 'n', active: true, tags: [] }),
    );
    await invalid({ name: 'n', active: 'yes', tags: [] });
    await invalid({ name: 'n', active: true, tags: [], score: Number.NaN });
    await invalid({ name: 'n', active: true, tags: [], score: Number.POSITIVE_INFINITY });
    await invalid({ name: 'n', active: true, tags: [], meta: undefined });
    await invalid({ name: 'n', active: true, tags: [], meta: { value: () => {} } });
    await invalid({ name: 'n', active: true, tags: [], meta: { value: Symbol('value') } });
    await invalid({ name: 'n', active: true, tags: [], meta: { value: 1n } });
    const cycle = {};
    cycle.self = cycle;
    await invalid({ name: 'n', active: true, tags: [], meta: cycle });
  });

  describe('rejects malformed model input with a precise code, message, cause, and no partial write', () => {
    test.each([
      ['id', 'forged'],
      ['revision', 99],
      ['createdAt', 1],
      ['updatedAt', 1],
    ])('rejects a forged system field "%s"', async (name, value) => {
      const opened = await openData();
      data = opened.data;
      await expectCreateRejected(
        opened.users,
        { name: 'n', active: true, tags: [], [name]: value },
        new RegExp(`system field "${name}"`),
      );
    });

    test.each(['toString', '__proto__', 'constructor'])(
      'rejects an own field literally named "%s"',
      async (name) => {
        const opened = await openData();
        data = opened.data;
        const input = Object.fromEntries([
          ['name', 'n'],
          ['active', true],
          ['tags', []],
          [name, 'x'],
        ]);
        expect(Object.hasOwn(input, name)).toBe(true);
        await expectCreateRejected(opened.users, input, new RegExp(`unknown field "${name}"`));
      },
    );

    test.each(['meta', 'score'])('rejects omitting the nullable field "%s"', async (name) => {
      const opened = await openData();
      data = opened.data;
      const input = { name: 'n', active: true, tags: [], meta: null, score: null };
      delete input[name];
      await expectCreateRejected(
        opened.users,
        input,
        new RegExp(`missing required field "${name}"`),
      );
    });

    test('rejects a top-level sparse array hole in a JSON field', async () => {
      const opened = await openData();
      data = opened.data;
      await expectCreateRejected(
        opened.users,
        { name: 'n', active: true, tags: [], meta: new Array(1) },
        /sparse array hole/,
      );
    });

    test('rejects a sparse array hole nested inside a JSON object', async () => {
      const opened = await openData();
      data = opened.data;
      const nested = { items: new Array(2) };
      nested.items[1] = 'present';
      await expectCreateRejected(
        opened.users,
        { name: 'n', active: true, tags: [], meta: nested },
        /sparse array hole/,
      );
    });

    test('rejects a sparse array hole in a declared string-array field', async () => {
      const opened = await openData();
      data = opened.data;
      const sparseTags = new Array(2);
      sparseTags[1] = 'present';
      await expectCreateRejected(
        opened.users,
        { name: 'n', active: true, tags: sparseTags },
        /sparse array hole/,
      );
    });
  });

  test('explicit null succeeds where omission fails for nullable fields', async () => {
    const opened = await openData();
    data = opened.data;
    const created = await opened.users.create({
      name: 'n',
      active: true,
      tags: [],
      meta: null,
      score: null,
    });
    expect(created).toMatchObject({ meta: null, score: null });
  });

  test('uses query parsing for where, sorting, and pagination', async () => {
    const opened = await openData();
    data = opened.data;
    const { users } = opened;
    await users.create({ name: 'b', active: true, tags: ['blue'], score: 2, meta: null });
    await users.create({ name: 'a', active: true, tags: ['blue', 'green'], score: 1, meta: null });
    await users.create({ name: 'c', active: false, tags: [], score: null, meta: null });
    expect(
      await users.findMany({
        where: { tags: { has: 'blue' } },
        orderBy: { name: 'asc' },
        limit: 1,
        offset: 1,
      }),
    ).toMatchObject([{ name: 'b' }]);
    expect(await users.findMany({ where: { score: null } })).toMatchObject([{ name: 'c' }]);
    expect(() => users.findMany({ where: { toString: 'x' } })).toThrow(TypeError);
  });

  test('applies a default limit of 50 when findMany omits one, before any I/O parses it', async () => {
    const opened = await openData();
    data = opened.data;
    const { users } = opened;
    await Promise.all(
      Array.from({ length: 51 }, (_, index) =>
        users.create({ name: `name-${index}`, active: true, tags: [], meta: null, score: null }),
      ),
    );
    expect(await users.findMany({})).toHaveLength(50);
    expect(await users.findMany({ limit: 200 })).toHaveLength(51);
  });

  test('maps update outcomes and concurrent writes correctly', async () => {
    const opened = await openData();
    data = opened.data;
    const { users } = opened;
    const created = await users.create({
      name: 'one',
      active: true,
      tags: [],
      meta: null,
      score: null,
    });
    await expect(users.updateById('missing', { active: false })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(users.updateById(created.id, { updatedAt: 0 })).rejects.toMatchObject({
      code: 'invalid_data',
    });
    await expect(
      users.updateById(created.id, { active: false }, { revision: 0 }),
    ).rejects.toMatchObject({ code: 'conflict' });
    const outcomes = await Promise.allSettled([
      users.updateById(created.id, { active: false }, { revision: 1 }),
      users.updateById(created.id, { active: false }, { revision: 1 }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')[0].reason).toBeInstanceOf(
      DataError,
    );
    const rows = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        users.create({ name: `name-${index}`, active: true, tags: [], meta: null, score: null }),
      ),
    );
    expect(new Set(rows.map((row) => row.id)).size).toBe(20);
  });

  describe('rejects malformed public updateById input with a precise code, message, cause, and no partial write', () => {
    async function expectUpdateRejected(users, id, patch, options, code, messagePattern) {
      const before = await users.findById(id);
      const shape = { code, message: expect.stringMatching(messagePattern) };
      if (code === 'invalid_data') shape.cause = expect.any(TypeError);
      let rejection;
      try {
        await users.updateById(id, patch, options);
        throw new Error('expected users.updateById() to reject');
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toMatchObject(shape);
      // `not_found`/`conflict` are business-rule outcomes, not argument mistakes wrapping a
      // driver/parse error - `toMatchObject` above only checks the keys it lists, so it would
      // silently accept a stray `cause` on those two codes unless checked explicitly here.
      if (code !== 'invalid_data') expect(Object.hasOwn(rejection, 'cause')).toBe(false);
      expect(await users.findById(id)).toEqual(before);
    }

    test.each([
      ['id', 'forged'],
      ['revision', 99],
      ['createdAt', 1],
      ['updatedAt', 1],
    ])('rejects a forged system field "%s"', async (name, value) => {
      const opened = await openData();
      data = opened.data;
      const created = await opened.users.create({
        name: 'one',
        active: true,
        tags: [],
        meta: null,
        score: null,
      });
      await expectUpdateRejected(
        opened.users,
        created.id,
        { [name]: value },
        undefined,
        'invalid_data',
        new RegExp(`system field "${name}"`),
      );
    });

    test.each(['toString', '__proto__', 'constructor'])(
      'rejects an own field literally named "%s"',
      async (name) => {
        const opened = await openData();
        data = opened.data;
        const created = await opened.users.create({
          name: 'one',
          active: true,
          tags: [],
          meta: null,
          score: null,
        });
        const patch = Object.fromEntries([[name, 'x']]);
        expect(Object.hasOwn(patch, name)).toBe(true);
        await expectUpdateRejected(
          opened.users,
          created.id,
          patch,
          undefined,
          'invalid_data',
          new RegExp(`unknown field "${name}"`),
        );
      },
    );

    test('rejects an unknown field', async () => {
      const opened = await openData();
      data = opened.data;
      const created = await opened.users.create({
        name: 'one',
        active: true,
        tags: [],
        meta: null,
        score: null,
      });
      await expectUpdateRejected(
        opened.users,
        created.id,
        { bogus: 'x' },
        undefined,
        'invalid_data',
        /unknown field "bogus"/,
      );
    });

    test('rejects updating a row that does not exist, changing nothing', async () => {
      const opened = await openData();
      data = opened.data;
      await expectUpdateRejected(
        opened.users,
        'missing',
        { active: false },
        undefined,
        'not_found',
        /was not_found/,
      );
    });

    test('rejects a stale revision as a conflict, leaving the row untouched', async () => {
      const opened = await openData();
      data = opened.data;
      const created = await opened.users.create({
        name: 'one',
        active: true,
        tags: [],
        meta: null,
        score: null,
      });
      await expectUpdateRejected(
        opened.users,
        created.id,
        { active: false },
        { revision: created.revision + 1 },
        'conflict',
        /was conflict/,
      );
    });
  });

  test('rejects malformed command arguments synchronously with TypeError, before any I/O', () => {
    data = new Data({ name: 'probe', dialect: 'sqlite', file: ':memory:' });
    const model = data.model('probe', { fields: { name: 'string' } });
    expect(() => model.create(null)).toThrow(TypeError);
    expect(() => model.findById(1)).toThrow(TypeError);
    expect(() => model.findOne({ where: {}, limit: 1 })).toThrow(TypeError);
    expect(() => model.findMany('nope')).toThrow(TypeError);
    expect(() => model.updateById(1, { name: 'x' })).toThrow(TypeError);
    expect(() => model.deleteById(1)).toThrow(TypeError);
  });

  test('rejects malformed query DSL arguments synchronously with TypeError, before any I/O', () => {
    data = new Data({ name: 'probe', dialect: 'sqlite', file: ':memory:' });
    const model = data.model('probe', { fields: { title: 'string' } });
    expect(() => model.findMany({ limit: 'x' })).toThrow(TypeError);
    expect(() => model.findMany({ limit: 0 })).toThrow(TypeError);
    expect(() => model.findMany({ limit: 201 })).toThrow(TypeError);
    expect(() => model.findMany({ offset: -1 })).toThrow(TypeError);
    expect(() => model.findMany({ orderBy: { title: 'sideways' } })).toThrow(TypeError);
    expect(() => model.findMany({ orderBy: { bogus: 'asc' } })).toThrow(TypeError);
    expect(() => model.findOne({ where: { title: 5 } })).toThrow(TypeError);
    expect(() => model.findOne({ where: { bogus: 'x' } })).toThrow(TypeError);
  });

  test('rejects a Date, class instance, or Map as query/where/orderBy synchronously, before any I/O', () => {
    class Instance {
      constructor() {
        this.a = 1;
      }
    }
    data = new Data({ name: 'probe', dialect: 'sqlite', file: ':memory:' });
    const model = data.model('probe', { fields: { title: 'string' } });
    for (const value of [new Date(), new Instance(), new Map()]) {
      expect(() => model.findMany(value)).toThrow(TypeError);
      expect(() => model.findMany({ where: value })).toThrow(TypeError);
      expect(() => model.findMany({ orderBy: value })).toThrow(TypeError);
      expect(() => model.findOne({ where: value })).toThrow(TypeError);
    }
  });

  test('rejects malformed update options (shape and revision) synchronously with TypeError', () => {
    data = new Data({ name: 'probe', dialect: 'sqlite', file: ':memory:' });
    const model = data.model('probe', { fields: { name: 'string' } });
    expect(() => model.updateById('id', { name: 'x' }, { revision: 1.5 })).toThrow(TypeError);
    expect(() => model.updateById('id', { name: 'x' }, { revision: -1 })).toThrow(TypeError);
    expect(() => model.updateById('id', { name: 'x' }, { bogus: 1 })).toThrow(TypeError);
    expect(() => model.updateById('id', { name: 'x' }, 'nope')).toThrow(TypeError);
  });

  test('rejects malformed update options with a precise message, synchronously, against a real row', async () => {
    const opened = await openData();
    data = opened.data;
    const created = await opened.users.create({
      name: 'one',
      active: true,
      tags: [],
      meta: null,
      score: null,
    });
    const before = await opened.users.findById(created.id);
    const cases = [
      [{ revision: 1.5 }, /revision must be a non-negative safe integer/],
      [{ revision: -1 }, /revision must be a non-negative safe integer/],
      [{ bogus: 1 }, /unknown update option/],
      ['nope', /update options must be an object/],
    ];
    for (const [options, messagePattern] of cases) {
      expect(() => opened.users.updateById(created.id, { name: 'two' }, options)).toThrow(
        messagePattern,
      );
    }
    expect(await opened.users.findById(created.id)).toEqual(before);
  });

  test('the public barrel does not export a constructible Model', async () => {
    const barrel = await import('../../../modules/data-next/index.js');
    expect(barrel.Model).toBeUndefined();
    expect(Object.keys(barrel).sort()).not.toContain('Model');
  });

  test("rejects direct construction, even via an instance's own `.constructor`", async () => {
    const opened = await openData();
    data = opened.data;
    const Ctor = opened.users.constructor;
    expect(() => new Ctor({ name: 'x' }, {}, {})).toThrow(TypeError);
    expect(
      () => new Ctor(declareModel('bypass', { fields: { name: 'string' } }), new DataLifecycle()),
    ).toThrow(TypeError);
  });

  test('internal/model.js is gone - there is no deep path to a constructible Model there', async () => {
    await expect(import('../../../modules/data-next/internal/model.js')).rejects.toThrow();
  });

  test('Model.js exposes only types at runtime - no constructible export to deep-import', async () => {
    const deepImport = await import('../../../modules/data-next/Model.js');
    expect(Object.keys(deepImport)).toEqual([]);
    expect(deepImport.default).toBeUndefined();
  });
});
