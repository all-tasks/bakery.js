import { describe, expect, test } from 'bun:test';
import { DataError } from '../../../modules/data-next/errors.js';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';
import { resolveQuery, resolveWhere } from '../../../modules/data-next/internal/query.js';

function definition() {
  return declareModel('post', {
    fields: {
      title: 'string',
      active: 'boolean',
      count: 'number?',
      tags: ['string'],
      meta: 'json?',
    },
  });
}

describe('data-next query resolver', () => {
  test('normalizes every supported where shape into explicit operations', () => {
    expect(
      resolveQuery(definition(), {
        where: {
          title: 'post',
          active: { in: [true, false] },
          count: null,
          tags: { has: 'news' },
          id: { startsWith: 'p' },
        },
        orderBy: { title: 'desc' },
        limit: 2,
        offset: 1,
      }),
    ).toEqual({
      where: [
        { field: 'title', op: 'eq', value: 'post' },
        { field: 'active', op: 'in', values: [true, false] },
        { field: 'count', op: 'is_null' },
        { field: 'tags', op: 'has', value: 'news' },
        { field: 'id', op: 'starts_with', value: 'p' },
      ],
      orderBy: [{ field: 'title', direction: 'desc' }],
      limit: 2,
      offset: 1,
    });
  });

  test('rejects invalid field, operator, value, and pagination with the original cause', () => {
    const cases = [
      { unknown: 'value' },
      { active: { startsWith: 'no' } },
      { title: { in: [] } },
      { active: 'not-a-boolean' },
      { count: Number.NaN },
      { count: '1' },
      { meta: new Date() },
    ];
    for (const where of cases) {
      expect(() => resolveWhere(definition(), where)).toThrow(DataError);
      try {
        resolveWhere(definition(), where);
      } catch (error) {
        expect(error).toMatchObject({ code: 'invalid_data' });
        expect(error).toHaveProperty('cause');
      }
    }
    expect(() => resolveQuery(definition(), { limit: -1 })).toThrow(DataError);
  });
});
