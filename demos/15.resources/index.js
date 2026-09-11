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

const catalog = new ResourceCatalog();

catalog.import({ version: 1, resources: [users, orders] }, { kind: 'code', id: 'resources-demo' });

const field = catalog.resolveField('identity.users', '/email');
console.log(`Field: ${field.resourceId}#${field.pointer} (${field.annotation.classification})`);

const schema = catalog.resolveSchema('identity.users');
const valid = schema['~standard'].validate({ email: 'lane@example.com' });
const invalid = schema['~standard'].validate({});
console.log(`Validation: valid=${!valid.issues} invalidIssues=${invalid.issues.length}`);

const updated = catalog.update(
  { ...users, name: 'Member' },
  { expectedRevision: 1, actor: { kind: 'code', id: 'resources-demo' } },
);
console.log(`Revision: ${updated.id}@${updated.revision}`);

console.log(`Export: resources=${catalog.export().resources.length}`);
console.log(`Audit: events=${catalog.audit().length}`);
