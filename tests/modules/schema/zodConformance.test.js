import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { createContext } from '#lib/context';
import errorBoundary, { jsonErrorHandler } from '#lib/errorBoundary';
import runSteps from '#lib/steps';
import { Router } from '#modules/router';
import { SchemaRegistry, validate } from '#modules/schema';

// T12 (optional): a real validator library, run through the full
// register -> validate -> 400 -> toJSONSchema() chain, to make sure the vendored Standard Schema
// type and the issue-path mapping weren't written against a wrong mental model of how a real
// vendor behaves. `zod` is a devDependency only (see package.json + modules/schema/README.md) -
// this is the only test file in the repo that imports it.
describe('module "schema" - zod v4 conformance', () => {
  test('a zod schema satisfies the vendored Standard Schema shape', () => {
    const schema = z.object({ id: z.uuid() });
    expect(schema['~standard'].version).toBe(1);
    expect(schema['~standard'].vendor).toBe('zod');
    expect(typeof schema['~standard'].validate).toBe('function');
  });

  test('full chain: register -> validate -> 400, with coercion landing on context.valid', async () => {
    const registry = new SchemaRegistry();
    registry.register('user.create', z.object({ name: z.string().min(1), email: z.email() }));
    registry.register('list.query', z.object({ page: z.coerce.number().int().min(1).default(1) }));

    const router = new Router();
    router.addGlobalSteps(validate({ registry }));

    router
      .POST('/users', async function createUser(context) {
        context.response.status = 201;
        context.response.body = { created: context.valid.body };
        return context.steps.next();
      })
      .updateMeta({
        request: { body: { content: { 'application/json': { schema: 'user.create' } } } },
      });

    router
      .addRoute('GET:/users', async function listUsers(context) {
        context.response.body = { page: context.valid.query.page };
        return context.steps.next();
      })
      .updateMeta({ request: { query: 'list.query' } });

    async function send(req) {
      const context = createContext(req);
      await runSteps([errorBoundary(jsonErrorHandler), router.routing()], context);
      return context;
    }

    const created = await send(
      new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Ada', email: 'ada@example.com' }),
      }),
    );
    expect(created.response.status).toBe(201);
    expect(created.response.body).toEqual({
      created: { name: 'Ada', email: 'ada@example.com' },
    });

    const listed = await send(new Request('http://localhost/users?page=3'));
    expect(listed.response.status).toBe(200);
    expect(listed.response.body).toEqual({ page: 3 });
    expect(typeof listed.response.body.page).toBe('number');

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const invalid = await send(
      new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '', email: 'not-an-email' }),
      }),
    );
    vi.restoreAllMocks();

    expect(invalid.response.status).toBe(400);
    expect(invalid.response.body.error).toBe('Validation Failed');
    expect(invalid.response.body.details.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'body', path: 'name' }),
        expect.objectContaining({ source: 'body', path: 'email' }),
      ]),
    );
  });

  test('legacy toJSONSchema() via an injected z.toJSONSchema converter is unchanged', () => {
    const registry = new SchemaRegistry({ toJSONSchema: (s) => z.toJSONSchema(s) });
    registry.register('user.id', z.object({ id: z.uuid() }));

    const jsonSchema = registry.toJSONSchema('user.id');

    expect(jsonSchema).toMatchObject({ type: 'object' });
    expect(JSON.parse(JSON.stringify(jsonSchema))).toEqual(jsonSchema);
  });

  test('strict toJSONSchema(id, { io, target }) uses the standard ~standard.jsonSchema exporter', () => {
    const registry = new SchemaRegistry();
    registry.register('user.id', z.object({ id: z.uuid() }));

    const input = registry.toJSONSchema('user.id', { io: 'input', target: 'draft-2020-12' });

    expect(input).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
    });
    expect(JSON.parse(JSON.stringify(input))).toEqual(input);
  });
});
