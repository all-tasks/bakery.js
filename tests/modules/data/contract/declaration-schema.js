import { describe, expect, test } from 'bun:test';

import { declareUsers, expectDataError, userInput } from './support.js';

// The whole portable type vocabulary: four scalars, each of them also nullable, plus the one array
// form. A backend that widens this (or quietly drops the `?` suffix) stops being portable.
const PORTABLE_FIELDS = {
  count: 'number',
  countOrNull: 'number?',
  flag: 'boolean',
  flagOrNull: 'boolean?',
  label: 'string',
  labelOrNull: 'string?',
  payload: 'json',
  payloadOrNull: 'json?',
  tags: ['string'],
};

const REJECTED_FIELD_TYPES = [
  'decimal',
  'date',
  'int',
  'text',
  'uuid',
  'string[]',
  'boolean??',
  '?',
  '',
  ['number'],
  ['string', 'string'],
  [],
  42,
  null,
  undefined,
  { type: 'string' },
];

function runDeclarationSchemaContract({ createData, createSchemaDriftCase, name, trackData }) {
  describe(`${name} portable declaration and schema contract`, () => {
    test('rejects duplicate declarations synchronously', () => {
      const data = createData();
      declareUsers(data);
      expect(() => declareUsers(data)).toThrow(TypeError);
    });

    test('accepts the whole portable field vocabulary and nothing else', () => {
      const data = createData();
      expect(() => data.model('portable', { fields: PORTABLE_FIELDS })).not.toThrow();
      REJECTED_FIELD_TYPES.forEach((type, index) => {
        expect(() => data.model(`rejected_${index}`, { fields: { value: type } })).toThrow(
          TypeError,
        );
      });
    });

    test('creates storage on first use and verifies it idempotently', async () => {
      const key = crypto.randomUUID();
      const first = createData({ key });
      const users = declareUsers(first);
      await first.open();
      const created = await users.create(userInput('first'));
      await first.close();

      const second = createData({ key });
      const sameUsers = declareUsers(second);
      await second.open();
      expect(await sameUsers.findById(created.id)).toMatchObject({ name: 'first' });
      await second.close();
    });

    test('rejects schema drift through the required backend fixture', async () => {
      const { data, declareDriftedModel } = await createSchemaDriftCase();
      // The fixture builds its own instance, so it is registered here: it is opened below and never
      // closed by this test, and a backend whose cleanup blocks on live connections (Postgres
      // cannot drop a database out from under one) would otherwise leak it past `afterEach`.
      trackData(data);
      const users = declareDriftedModel(data);
      await data.open();
      await expectDataError(users.findMany(), 'schema_drift');
    });

    // SQL's own NULL semantics: a UNIQUE constraint never treats two NULLs as duplicates of each
    // other, so a nullable unique field permits any number of `null` rows - only real, equal,
    // non-null values collide. Every backend must keep that semantic rather than a backend-native
    // default (a plain MongoDB unique index, for instance, treats `null` as one more value that can
    // only appear once).
    test('never unique-constrains null on a nullable unique field, but still rejects real duplicates', async () => {
      const data = createData();
      const accounts = data.model('account', {
        fields: { email: 'string?' },
        indexes: [{ fields: ['email'], unique: true }],
      });
      await data.open();
      const first = await accounts.create({ email: null });
      const second = await accounts.create({ email: null });
      expect(first.id).not.toBe(second.id);
      expect(await accounts.findMany({ where: { email: null } })).toHaveLength(2);
      await accounts.create({ email: 'ada@example.com' });
      await expectDataError(accounts.create({ email: 'ada@example.com' }), 'unique_violation');
      await data.close();
    });
  });
}

export { runDeclarationSchemaContract };
