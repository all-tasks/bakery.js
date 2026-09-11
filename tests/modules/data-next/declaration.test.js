// Behavior contract for modules/data-next/internal/declaration.ts's `declareModel()` - the pure,
// zero-I/O normalization step ahead of any connection/adapter work (see
// docs.local/V0911-data-next-inc1-implementation.md).
//
// Framework: bun:test (not vitest, see vitest.config.js's `test.exclude`) - run with
//   bun test tests/modules/data-next/declaration.test.js

import { describe, expect, test } from 'bun:test';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';

describe('data-next declaration - valid declarations', () => {
  test('declareModel(): a fully-populated declaration normalizes name/storage/fields/indexes', () => {
    const def = declareModel('user', {
      fields: {
        email: 'string',
        nickname: 'string?',
        age: 'number',
        active: 'boolean',
        tags: ['string'],
        meta: 'json',
      },
      indexes: [{ fields: ['email'], unique: true }],
    });

    expect(def.name).toBe('user');
    expect(def.storage).toBe('user');
    expect(def.fields.email).toEqual({
      name: 'email',
      base: 'string',
      nullable: false,
      isArray: false,
    });
    expect(def.fields.nickname).toEqual({
      name: 'nickname',
      base: 'string',
      nullable: true,
      isArray: false,
    });
    expect(def.fields.tags).toEqual({
      name: 'tags',
      base: 'string',
      nullable: false,
      isArray: true,
    });
    expect(def.indexes).toEqual([{ fields: ['email'], unique: true }]);
  });

  test('declareModel(): fields always includes the four system fields with fixed metadata', () => {
    const def = declareModel('item', { fields: {} });

    expect(def.fields.id).toEqual({ name: 'id', base: 'string', nullable: false, isArray: false });
    expect(def.fields.revision).toEqual({
      name: 'revision',
      base: 'number',
      nullable: false,
      isArray: false,
    });
    expect(def.fields.createdAt).toEqual({
      name: 'createdAt',
      base: 'number',
      nullable: false,
      isArray: false,
    });
    expect(def.fields.updatedAt).toEqual({
      name: 'updatedAt',
      base: 'number',
      nullable: false,
      isArray: false,
    });
  });

  test('declareModel(): explicit storage overrides the default (model name)', () => {
    const def = declareModel('user', { fields: {}, storage: 'legacy_users' });
    expect(def.storage).toBe('legacy_users');
  });

  test('declareModel(): omitted indexes normalizes to an empty array', () => {
    const def = declareModel('item', { fields: {} });
    expect(def.indexes).toEqual([]);
  });

  test('declareModel(): an index may reference a system field', () => {
    const def = declareModel('item', {
      fields: { title: 'string' },
      indexes: [{ fields: ['createdAt'] }],
    });
    expect(def.indexes).toEqual([{ fields: ['createdAt'], unique: false }]);
  });
});

describe('data-next declaration - invalid field types', () => {
  test.each([
    ['unknown scalar keyword', 'currency'],
    ['unknown nullable keyword', 'currency?'],
    ['a number instead of a type string', 42],
    ['an array with more than one entry', ['string', 'string']],
    ['an array of a non-string base', ['number']],
    ['a plain object', {}],
  ])('declareModel(): rejects field type - %s', (_label, badType) => {
    expect(() => declareModel('item', { fields: { bad: badType } })).toThrow(TypeError);
  });

  test('declareModel(): fields must be an object', () => {
    expect(() => declareModel('item', { fields: null })).toThrow(TypeError);
    expect(() => declareModel('item', { fields: [] })).toThrow(TypeError);
    expect(() => declareModel('item', { fields: 'nope' })).toThrow(TypeError);
  });

  test('declareModel(): an invalid field name (not a bare identifier) throws', () => {
    expect(() => declareModel('item', { fields: { 'bad-name': 'string' } })).toThrow(TypeError);
  });
});

describe('data-next declaration - nullable and array forms', () => {
  test('declareModel(): every scalar base accepts the nullable "?" suffix', () => {
    const def = declareModel('item', {
      fields: { a: 'string?', b: 'number?', c: 'boolean?', d: 'json?' },
    });
    expect(def.fields.a.nullable).toBe(true);
    expect(def.fields.b).toEqual({ name: 'b', base: 'number', nullable: true, isArray: false });
    expect(def.fields.c).toEqual({ name: 'c', base: 'boolean', nullable: true, isArray: false });
    expect(def.fields.d).toEqual({ name: 'd', base: 'json', nullable: true, isArray: false });
  });

  test('declareModel(): ["string"] is the only accepted array form', () => {
    const def = declareModel('item', { fields: { tags: ['string'] } });
    expect(def.fields.tags).toEqual({
      name: 'tags',
      base: 'string',
      nullable: false,
      isArray: true,
    });
  });
});

describe('data-next declaration - invalid indexes', () => {
  test('declareModel(): indexes must be an array', () => {
    expect(() => declareModel('item', { fields: {}, indexes: {} })).toThrow(TypeError);
  });

  test('declareModel(): an index entry must be { fields: string[], unique?: boolean }', () => {
    expect(() => declareModel('item', { fields: {}, indexes: [{}] })).toThrow(TypeError);
    expect(() => declareModel('item', { fields: {}, indexes: [{ fields: [] }] })).toThrow(
      TypeError,
    );
    expect(() => declareModel('item', { fields: {}, indexes: ['nope'] })).toThrow(TypeError);
  });

  test('declareModel(): an index referencing an undeclared field throws', () => {
    expect(() =>
      declareModel('item', { fields: { title: 'string' }, indexes: [{ fields: ['missing'] }] }),
    ).toThrow(TypeError);
  });

  test('declareModel(): a non-boolean `unique` throws', () => {
    expect(() =>
      declareModel('item', {
        fields: { title: 'string' },
        indexes: [{ fields: ['title'], unique: 'yes' }],
      }),
    ).toThrow(TypeError);
  });
});

describe('data-next declaration - system field protection', () => {
  test.each(['id', 'revision', 'createdAt', 'updatedAt'])(
    'declareModel(): redeclaring system field "%s" throws',
    (name) => {
      expect(() => declareModel('item', { fields: { [name]: 'string' } })).toThrow(TypeError);
    },
  );

  test('declareModel(): there is no option to disable or rename a system field', () => {
    // The declaration input has no such option at all - passing one through is simply an unknown,
    // ignored property, which is itself evidence the system fields cannot be turned off.
    const def = declareModel('item', { fields: {}, id: false, revision: 'off' });
    expect(Object.keys(def.fields)).toEqual(
      expect.arrayContaining(['id', 'revision', 'createdAt', 'updatedAt']),
    );
  });
});

describe('data-next declaration - invalid storage', () => {
  test('declareModel(): a non-string storage throws', () => {
    expect(() => declareModel('item', { fields: {}, storage: 42 })).toThrow(TypeError);
  });

  test('declareModel(): an empty storage string throws', () => {
    expect(() => declareModel('item', { fields: {}, storage: '' })).toThrow(TypeError);
  });

  test('declareModel(): a storage name that is not a bare identifier throws', () => {
    expect(() => declareModel('item', { fields: {}, storage: 'bad-name' })).toThrow(TypeError);
  });

  test('declareModel(): an invalid model name throws', () => {
    expect(() => declareModel('', { fields: {} })).toThrow(TypeError);
    expect(() => declareModel('bad name', { fields: {} })).toThrow(TypeError);
  });
});

describe('data-next declaration - frozen immutability', () => {
  test('declareModel(): the returned definition is frozen', () => {
    const def = declareModel('item', {
      fields: { title: 'string' },
      indexes: [{ fields: ['title'] }],
    });

    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.fields)).toBe(true);
    expect(Object.isFrozen(def.fields.title)).toBe(true);
    expect(Object.isFrozen(def.indexes)).toBe(true);
    expect(Object.isFrozen(def.indexes[0])).toBe(true);
  });

  test('declareModel(): mutation attempts are silently rejected in non-strict eval and throw under "use strict"', () => {
    const def = declareModel('item', { fields: { title: 'string' } });

    expect(() => {
      def.name = 'other';
    }).toThrow(TypeError);
    expect(() => {
      def.fields.title = 'number';
    }).toThrow(TypeError);
  });
});
