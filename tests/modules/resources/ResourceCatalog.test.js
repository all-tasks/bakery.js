import { describe, expect, test } from 'vitest';

import { ResourceCatalog } from '#modules/resources';

const users = {
  version: 1,
  id: 'identity.users',
  name: 'User',
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      email: { type: 'string' },
    },
    required: ['email'],
  },
  fields: {
    '/email': {
      classification: 'confidential',
      description: 'Primary contact email',
    },
  },
};

const orders = {
  version: 1,
  id: 'billing.orders',
  name: 'Order',
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      customerId: { type: 'string' },
    },
    required: ['customerId'],
  },
  relations: [
    {
      name: 'customer',
      from: '/customerId',
      target: { resourceId: 'identity.users', field: '/email' },
      cardinality: 'one',
    },
  ],
};

describe('module "resources" - class "ResourceCatalog"', () => {
  test('imports a resource and resolves a field by JSON Pointer', () => {
    const catalog = new ResourceCatalog({ uid: () => '018f5a19-4f00-7000-8000-000000000001' });

    catalog.import({ version: 1, resources: [users] }, { kind: 'code', id: 'test' });

    expect(catalog.resolveField('identity.users', '/email')).toMatchObject({
      resourceId: 'identity.users',
      pointer: '/email',
      revision: 1,
      schema: { type: 'string' },
      annotation: {
        classification: 'confidential',
        description: 'Primary contact email',
      },
    });
  });

  test('rejects an invalid import without writing a resource or audit event', () => {
    const catalog = new ResourceCatalog({ uid: () => '018f5a19-4f00-7000-8000-000000000001' });
    const invalid = {
      ...users,
      id: 'identity.invalid',
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        'x-unsafe': true,
      },
    };

    expect(() => {
      catalog.import({ version: 1, resources: [users, invalid] }, { kind: 'import', id: 'test' });
    }).toThrow('unsupported JSON Schema keyword "x-unsafe"');
    expect(catalog.list()).toEqual([]);
    expect(catalog.audit()).toEqual([]);
  });

  test('tracks immutable revisions and definition audit events', () => {
    const catalog = new ResourceCatalog({ uid: () => '018f5a19-4f00-7000-8000-000000000001' });

    catalog.import({ version: 1, resources: [users, orders] }, { kind: 'import', id: 'test' });

    expect(() => {
      catalog.update(
        { ...users, name: 'Member' },
        { expectedRevision: 0, actor: { kind: 'api', id: 'agent-1' } },
      );
    }).toThrow('expected revision 0 does not match current revision 1');
    expect(
      catalog.update(
        { ...users, name: 'Member' },
        { expectedRevision: 1, actor: { kind: 'api', id: 'agent-1' } },
      ),
    ).toMatchObject({ id: 'identity.users', revision: 2, name: 'Member' });
    expect(catalog.audit()).toEqual([
      expect.objectContaining({ resourceId: 'identity.users', revision: 1, operation: 'import' }),
      expect.objectContaining({ resourceId: 'billing.orders', revision: 1, operation: 'import' }),
      expect.objectContaining({ resourceId: 'identity.users', revision: 2, operation: 'update' }),
    ]);
  });

  test('rejects a relation whose target field does not exist', () => {
    const catalog = new ResourceCatalog({ uid: () => '018f5a19-4f00-7000-8000-000000000001' });
    const invalidOrder = {
      ...orders,
      relations: [
        {
          ...orders.relations[0],
          target: { resourceId: 'identity.users', field: '/missing' },
        },
      ],
    };

    expect(() => {
      catalog.import(
        { version: 1, resources: [users, invalidOrder] },
        { kind: 'import', id: 'test' },
      );
    }).toThrow('relation "customer" targets an unknown field "identity.users#/missing"');
  });

  test('compiles a resource to Standard Schema and exports deterministically', () => {
    const catalog = new ResourceCatalog({ uid: () => '018f5a19-4f00-7000-8000-000000000001' });

    catalog.import({ version: 1, resources: [users] }, { kind: 'import', id: 'test' });

    const schema = catalog.resolveSchema('identity.users');
    expect(schema['~standard'].validate({ email: 'lane@example.com' })).toEqual({
      value: { email: 'lane@example.com' },
    });
    expect(schema['~standard'].validate({})).toEqual({
      issues: [{ message: 'is required', path: [{ key: 'email' }] }],
    });
    expect(catalog.export()).toEqual(catalog.export());
  });
});
