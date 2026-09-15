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

function runDeclarationSchemaContract({
  createData,
  createIndexSubstituteDriftCase,
  createNonPortableValueCase,
  createRecoverableFirstPrepareCase,
  createSchemaDriftCase,
  name,
  trackData,
}) {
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

    // W-1 (task brief §1 F-6): two distinct `Data` handles racing the very first `prepare()` of the
    // identical declared shape must both succeed - not one winning and the other surfacing a
    // spurious conflict (`unique_violation` or equivalent) for agreeing on the same shape. Unlike
    // the BSON/index-substitution gaps above, every backend can produce this precondition (two real
    // connections, same fresh key, same declaration), so this case carries no capability skip.
    test('lets two distinct Data handles race the very first schema preparation and both succeed', async () => {
      const key = crypto.randomUUID();
      const first = createData({ key });
      const second = createData({ key });
      const firstUsers = declareUsers(first, 'racer');
      const secondUsers = declareUsers(second, 'racer');
      await Promise.all([first.open(), second.open()]);
      const [firstResult, secondResult] = await Promise.all([
        firstUsers.findMany(),
        secondUsers.findMany(),
      ]);
      expect(firstResult).toEqual([]);
      expect(secondResult).toEqual([]);
      await Promise.all([first.close(), second.close()]);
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

    // A backend's own native escape hatch (`data.native`) can write values the portable write path
    // (`encodeValue`) would have rejected outright - the storage layer underneath is a strictly
    // larger value space than the portable `PortableValue` contract this suite pins everywhere else.
    // Reading such a value back through the Model API must fail loudly (`invalid_data`), never cast
    // or widen it through as if it had been legal all along. `createNonPortableValueCase` is
    // optional: a backend whose native storage cannot hold an out-of-contract value in the first
    // place (or whose decode path for this is a known, differently-scoped gap - see the runner) is
    // skipped rather than asserting nothing.
    test.skipIf(!createNonPortableValueCase)(
      'rejects a value written through the native escape hatch that falls outside the portable value contract',
      async () => {
        const { data, read } = await createNonPortableValueCase();
        trackData(data);
        await expectDataError(read(), 'invalid_data');
      },
    );

    // R-3/B-3 (coordinator ruling direction, task brief §1 F-2): a *declared, non-nullable* unique
    // index is created as a full index with no partial predicate. If the live index is later quietly
    // substituted for one that is otherwise identical (same fields, same uniqueness) but carries a
    // partial predicate, that is schema drift - a partial index enforces uniqueness over a strict
    // subset of rows, which is not what was declared. `createIndexSubstituteDriftCase` is optional:
    // a backend whose current index-catalog comparison does not (yet) compare partial predicates is
    // skipped rather than asserting nothing - see the runner for why.
    test.skipIf(!createIndexSubstituteDriftCase)(
      'rejects a full unique index quietly substituted with an equivalent partial index',
      async () => {
        const { data, declareModel } = await createIndexSubstituteDriftCase();
        trackData(data);
        const model = declareModel(data);
        await data.open();
        await expectDataError(model.findMany(), 'schema_drift');
      },
    );

    // R-4/B-4 (task brief §1 F-3): a first `prepare()` that fails because pre-existing data collides
    // with the newly declared unique index must not leave a half-established schema behind - once
    // the obstruction is cleared, the identical declaration must be able to succeed, not be
    // permanently wedged into `schema_drift` by leftover metadata from the failed attempt.
    // `createRecoverableFirstPrepareCase` is optional: no SQL adapter can reproduce the precondition
    // at all (`CREATE TABLE` always starts from zero rows - a table cannot hold data before its own
    // first creation the way a schemaless MongoDB collection can), so only a backend that can
    // actually construct this precondition supplies the hook.
    test.skipIf(!createRecoverableFirstPrepareCase)(
      'recovers from a failed first schema preparation instead of leaving a permanent half-state',
      async () => {
        const { data, prepare, recover } = await createRecoverableFirstPrepareCase();
        trackData(data);
        await expectDataError(prepare(), 'unique_violation');
        await recover();
        await expect(prepare()).resolves.toEqual([]);
      },
    );
  });
}

export { runDeclarationSchemaContract };
