import { afterEach, describe, expect, test } from 'bun:test';

import Data, { DataError } from '../../../modules/data-next/index.js';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';
import { DataLifecycle } from '../../../modules/data-next/internal/lifecycle.js';
import Model from '../../../modules/data-next/Model.js';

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

describe('data-next Model', () => {
  let data;

  afterEach(async () => {
    await data?.close();
  });

  test('uses an internal deterministic clock and id seam', async () => {
    const lifecycle = new DataLifecycle();
    const inserted = [];
    await lifecycle.open(async () => ({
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
    const model = new Model(declareModel('clocked', { fields: { name: 'string' } }), lifecycle, {
      createId: () => 'fixed-id',
      now: () => 123,
    });
    await expect(model.create({ name: 'Ada' })).resolves.toMatchObject({
      id: 'fixed-id',
      createdAt: 123,
      revision: 1,
      updatedAt: 123,
    });
    expect(inserted).toHaveLength(1);
    await lifecycle.close();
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
      await expect(users.create(input)).rejects.toMatchObject({ code: 'invalid_data' });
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
    await expect(users.findMany({ where: { toString: 'x' } })).rejects.toMatchObject({
      code: 'invalid_data',
    });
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
});
