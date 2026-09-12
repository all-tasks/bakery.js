import { describe, expect, test } from 'bun:test';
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

  test('applies the default limit of 50 when a query omits one', () => {
    expect(resolveQuery(definition(), {})).toEqual({ limit: 50 });
    expect(resolveQuery(definition(), { where: { title: 'post' } })).toEqual({
      where: [{ field: 'title', op: 'eq', value: 'post' }],
      limit: 50,
    });
  });

  // Query DSL mistakes are the caller's own argument mistake, exactly like a malformed `id` or
  // `patch` - both `resolveWhere` and `resolveQuery` throw synchronously, before any Promise is
  // created (see Model.ts and internal/query.ts's header comment), so this asserts `TypeError`
  // directly rather than a `DataError` wrapping one.
  test('rejects invalid field, operator, and value shapes synchronously with TypeError', () => {
    const cases = [
      { unknown: 'value' },
      { active: { startsWith: 'no' } },
      { active: 'not-a-boolean' },
      { count: Number.NaN },
      { count: '1' },
      { meta: new Date() },
    ];
    for (const where of cases) {
      expect(() => resolveWhere(definition(), where)).toThrow(TypeError);
    }
  });

  test('rejects out-of-range or malformed pagination synchronously with TypeError', () => {
    expect(() => resolveQuery(definition(), { limit: -1 })).toThrow(TypeError);
    expect(() => resolveQuery(definition(), { limit: 0 })).toThrow(TypeError);
    expect(() => resolveQuery(definition(), { limit: 201 })).toThrow(TypeError);
    expect(() => resolveQuery(definition(), { limit: 'x' })).toThrow(TypeError);
    expect(() => resolveQuery(definition(), { offset: -1 })).toThrow(TypeError);
    expect(() => resolveQuery(definition(), { offset: 1.5 })).toThrow(TypeError);
  });

  class Instance {
    constructor() {
      this.a = 1;
    }
  }

  // A `Date`/class instance/`Map`'s own enumerable keys are typically empty (or, for a class
  // instance, unrelated to the query DSL), so `Object.keys`/`Object.entries` on one silently
  // behaves like `{}` - without a strict plain-object shape gate, this would sail past
  // `resolveQuery`/`resolveWhere` as if it were an empty query and only fail later, once an
  // adapter is reached, as an unrelated async `DataError`.
  test('rejects a Date, class instance, or Map as the query/where/orderBy shape synchronously', () => {
    for (const value of [new Date(), new Instance(), new Map()]) {
      expect(() => resolveQuery(definition(), value)).toThrow(TypeError);
      expect(() => resolveQuery(definition(), { where: value })).toThrow(TypeError);
      expect(() => resolveQuery(definition(), { orderBy: value })).toThrow(TypeError);
      expect(() => resolveWhere(definition(), value)).toThrow(TypeError);
    }
  });

  test('rejects sparse arrays in query values synchronously with TypeError', () => {
    const sparseIn = new Array(2);
    sparseIn[1] = true;
    expect(() => resolveWhere(definition(), { active: { in: sparseIn } })).toThrow(TypeError);
    const sparseJson = { items: new Array(2) };
    sparseJson.items[1] = 'present';
    expect(() => resolveWhere(definition(), { meta: sparseJson })).toThrow(TypeError);
  });
});
