#!/usr/bin/env bun
import assert from 'node:assert/strict';

// Consumers use '@all-tasks/bakery.js'; this repository runs its current root entry directly.
import {
  assertSchemaRefs,
  Data,
  DataError,
  Router,
  SchemaRegistry,
  validate,
} from '../../index.js';

const registry = new SchemaRegistry().register('post.create', {
  '~standard': {
    version: 1,
    vendor: 'public-api-demo',
    validate(value) {
      return typeof value?.title === 'string' && value.title.trim().length > 0
        ? { value: { title: value.title.trim() } }
        : { issues: [{ message: 'Title is required', path: ['title'] }] };
    },
  },
});

const data = new Data({ name: 'publicDemo', dialect: 'sqlite', file: ':memory:' });
const posts = data.model('post', { fields: { title: 'string' } });
const router = new Router();
router
  .addRoute('POST:/posts', validate({ registry }), async (context) => {
    context.response.status = 201;
    context.response.body = await posts.create(context.valid.body);
  })
  .updateMeta({
    request: {
      body: { required: true, content: { 'application/json': { schema: 'post.create' } } },
    },
  });
assert.deepEqual(assertSchemaRefs(router.getAllRoutes(), registry), { total: 1, withSchema: 1 });

try {
  await data.open();
  // Storage is prepared lazily by the first public command.
  assert.equal(await posts.count(), 0);
  const schema = registry.resolve('post.create')['~standard'];
  const validated = await schema.validate({ title: ' Hello from the public API ' });
  assert.equal(validated.issues, undefined);
  assert.equal((await schema.validate({ title: '' })).issues[0].message, 'Title is required');

  const created = await posts.create(validated.value);
  assert.equal(created.title, 'Hello from the public API');
  assert.deepEqual(await posts.findById(created.id), created);
  assert.equal(await posts.count(), 1);
  const updated = await posts.updateById(created.id, { title: 'Updated' }, { revision: 1 });
  assert.equal(updated.revision, 2);
  await assert.rejects(
    posts.create({ title: 42 }),
    (error) => error instanceof DataError && error.code === 'invalid_data',
  );
  assert.equal(await posts.deleteById(created.id), true);
  assert.equal(await posts.count(), 0);
  console.info('created, read, counted, updated, and deleted one SQLite post');
  console.info('registered a schema, validated input, and checked route references');
} finally {
  await data.close();
}
assert.equal(data.state, 'closed');
console.info('done: SQLite CRUD, schema validation, and close passed');
