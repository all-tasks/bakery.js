import { describe, expect, test } from 'bun:test';

import { declareUsers, userInput } from './support.js';

function runDeclarationSchemaContract({ createData, createSchemaDriftCase, name }) {
  describe(`${name} portable declaration and schema contract`, () => {
    test('rejects duplicate declarations synchronously', () => {
      const data = createData();
      declareUsers(data);
      expect(() => declareUsers(data)).toThrow(TypeError);
    });

    test('accepts only portable field declarations', () => {
      const data = createData();
      expect(() =>
        data.model('valid', { fields: { enabled: 'boolean', tags: ['string'] } }),
      ).not.toThrow();
      expect(() => data.model('invalid', { fields: { amount: 'decimal' } })).toThrow(TypeError);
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
      const users = declareDriftedModel(data);
      await data.open();
      await expect(users.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
    });
  });
}

export { runDeclarationSchemaContract };
