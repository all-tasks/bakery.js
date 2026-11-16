#!/usr/bin/env bun
// cspell:ignore craete - deliberately misspelled below, as an example typo.

import { Bakery, errorBoundary, jsonErrorHandler, Router } from '#bakery';
import { assertSchemaRefs, SchemaRegistry, validate } from '#modules/schema';

// Standard Schema validators, hand-rolled here to keep the demo dependency-free (see
// modules/schema/README.md - the framework itself never imports a validator library; an
// application would normally bring its own, e.g. Zod v4: `z.object({ name: z.string() })`
// already satisfies this exact "~standard" shape).
function idSchema() {
  return {
    '~standard': {
      version: 1,
      vendor: 'demo',
      validate(value) {
        const id = value?.id;
        if (typeof id !== 'string' || !/^\d+$/.test(id)) {
          return { issues: [{ message: 'id must be a numeric string', path: ['id'] }] };
        }
        return { value: { id: Number(id) } }; // coercion: string -> number
      },
    },
  };
}

function createUserSchema() {
  return {
    '~standard': {
      version: 1,
      vendor: 'demo',
      validate(value) {
        const issues = [];
        if (typeof value?.name !== 'string' || value.name.length < 1) {
          issues.push({ message: 'name must be a non-empty string', path: ['name'] });
        }
        if (typeof value?.email !== 'string' || !value.email.includes('@')) {
          issues.push({ message: 'invalid email', path: ['email'] });
        }
        return issues.length ? { issues } : { value };
      },
    },
  };
}

const port = 6014;
const host = `http://localhost:${port}`;

const schemas = new SchemaRegistry()
  .register('user.id', idSchema())
  .register('user.create', createUserSchema());

const router = new Router({ prefix: '/api' });

// Registered once, on the top-level app router - see README §"two hard rules" for why this must
// not be done on a sub-router that later gets merge()d.
router.addGlobalSteps(validate({ registry: schemas }));

router
  .addRoute('GET:/users/:id', async function getUser(context) {
    context.response.body = { id: context.valid.params.id };
    return context.steps.next();
  })
  .updateMeta({
    id: 'user.get',
    request: { params: 'user.id' },
    responses: {
      200: {
        description: 'The requested user',
        content: { 'application/json': { schema: 'user.id' } },
      },
    },
  });

router
  .addRoute('POST:/users', async function createUser(context) {
    context.response.status = 201;
    context.response.body = { created: context.valid.body };
    return context.steps.next();
  })
  .updateMeta({
    id: 'user.create',
    request: {
      body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
    },
    responses: {
      201: {
        description: 'The created user',
        content: { 'application/json': { schema: 'user.create' } },
      },
    },
  });

// Startup-time self-check: catches a typo'd schema id (e.g. 'user.craete') before any request
// hits it, instead of it surfacing as an opaque 500 on the first real request.
const coverage = assertSchemaRefs(router.getAllRoutes(), schemas);
console.info(`[assertSchemaRefs] ${coverage.withSchema}/${coverage.total} routes declare a schema`);

const bakery = new Bakery({ port });

bakery.addSteps(errorBoundary(jsonErrorHandler), router.routing());

console.info(
  'Schema validation demo: 200 (valid), 400 (invalid), 400 (missing required body), 415 (wrong media type).',
);

const okResponse = await fetch(`${host}/api/users/42`);
console.info(`GET /api/users/42 -> ${okResponse.status}`, await okResponse.json());

const createdResponse = await fetch(`${host}/api/users`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'Ada', email: 'ada@example.com' }),
});
console.info(`POST /api/users -> ${createdResponse.status}`, await createdResponse.json());

const invalidIdResponse = await fetch(`${host}/api/users/not-a-number`);
console.info(
  `GET /api/users/not-a-number -> ${invalidIdResponse.status}`,
  await invalidIdResponse.json(),
);

const invalidBodyResponse = await fetch(`${host}/api/users`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: '', email: 'not-an-email' }),
});
console.info(
  `POST /api/users (invalid) -> ${invalidBodyResponse.status}`,
  await invalidBodyResponse.json(),
);

const missingBodyResponse = await fetch(`${host}/api/users`, { method: 'POST' });
console.info(
  `POST /api/users (missing body) -> ${missingBodyResponse.status}`,
  await missingBodyResponse.json(),
);

const wrongMediaTypeResponse = await fetch(`${host}/api/users`, {
  method: 'POST',
  headers: { 'content-type': 'text/plain' },
  body: 'Ada',
});
console.info(
  `POST /api/users (text/plain) -> ${wrongMediaTypeResponse.status}`,
  await wrongMediaTypeResponse.json(),
);

console.info(`Server is listening at ${host}; press Ctrl+C to stop it.`);
