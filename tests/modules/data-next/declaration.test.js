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

  test('declareModel(): an empty-string field name throws', () => {
    expect(() => declareModel('item', { fields: JSON.parse('{"": "string"}') })).toThrow(
      /field name must be a non-empty string/,
    );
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

  test('declareModel(): a non-string index field throws', () => {
    expect(() =>
      declareModel('item', { fields: { title: 'string' }, indexes: [{ fields: [42] }] }),
    ).toThrow(/references unknown field/);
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
    // The declaration input has no such option at all - attempting to pass one is rejected as an
    // unknown top-level key (see the "unknown declaration options" describe block below), not
    // silently ignored.
    expect(() => declareModel('item', { fields: {}, id: false, revision: 'off' })).toThrow(
      /unknown option/,
    );
  });

  test.each(['ID', 'Id', 'iD', 'REVISION', 'CREATEDAT', 'UpdatedAt'])(
    'declareModel(): a case-insensitive variant of a system field name "%s" throws',
    (name) => {
      expect(() => declareModel('item', { fields: { [name]: 'string' } })).toThrow(
        /collides with system field/,
      );
    },
  );

  test('declareModel(): an ordinary field name that merely contains a system field name as a substring is unaffected', () => {
    const def = declareModel('item', {
      fields: { validId: 'string', revisionCount: 'number' },
    });
    expect(def.fields.validId).toEqual({
      name: 'validId',
      base: 'string',
      nullable: false,
      isArray: false,
    });
    expect(def.fields.revisionCount).toEqual({
      name: 'revisionCount',
      base: 'number',
      nullable: false,
      isArray: false,
    });
  });
});

describe('data-next declaration - prototype pollution resistance', () => {
  test('declareModel(): a field literally named "__proto__" (from JSON.parse) becomes a normal own field, not lost to the prototype', () => {
    const fields = JSON.parse('{"__proto__":"string","title":"string"}');
    expect(Object.keys(fields)).toEqual(['__proto__', 'title']);

    const def = declareModel('item', { fields });

    // Input had 2 user fields; output must carry all 2 plus the 4 system fields - none silently
    // dropped by falling through to Object.prototype.
    expect(Object.keys(fields).length).toBe(2);
    expect(Object.keys(def.fields).length).toBe(2 + 4);
    expect(Object.hasOwn(def.fields, '__proto__')).toBe(true);
    expect(Reflect.get(def.fields, '__proto__')).toEqual({
      name: '__proto__',
      base: 'string',
      nullable: false,
      isArray: false,
    });
    expect(def.fields.title).toEqual({
      name: 'title',
      base: 'string',
      nullable: false,
      isArray: false,
    });
    // The prototype of the returned fields record itself must be untouched.
    expect(Object.getPrototypeOf(def.fields)).not.toBeNull();
  });

  test('declareModel(): a field named "constructor" is likewise a normal own field', () => {
    const def = declareModel('item', { fields: { constructor: 'string' } });
    expect(Object.hasOwn(def.fields, 'constructor')).toBe(true);
    expect(def.fields.constructor).toEqual({
      name: 'constructor',
      base: 'string',
      nullable: false,
      isArray: false,
    });
  });
});

describe('data-next declaration - unknown declaration options', () => {
  test('declareModel(): an unknown top-level key throws', () => {
    expect(() => declareModel('item', { fields: {}, extra: true })).toThrow(
      /unknown option "extra"/,
    );
  });

  test('declareModel(): an unknown index key throws even when fields/unique are valid', () => {
    expect(() =>
      declareModel('item', {
        fields: { title: 'string' },
        indexes: [{ fields: ['title'], method: 'hash' }],
      }),
    ).toThrow(/unknown option "method"/);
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

  test('declareModel(): a non-string model name throws', () => {
    expect(() => declareModel(42, { fields: {} })).toThrow(/model name must be a non-empty string/);
    expect(() => declareModel(null, { fields: {} })).toThrow(
      /model name must be a non-empty string/,
    );
  });

  test('declareModel(): a non-object definition throws', () => {
    expect(() => declareModel('item', null)).toThrow(/model definition must be an object/);
    expect(() => declareModel('item', 'nope')).toThrow(/model definition must be an object/);
    expect(() => declareModel('item', 42)).toThrow(/model definition must be an object/);
    expect(() => declareModel('item', [])).toThrow(/model definition must be an object/);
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
