import { describe, expect, test } from 'vitest';

import { Router } from '#modules/router';
import { assertSchemaRefs, SchemaRegistry } from '#modules/schema';

import { syncSuccessSchema } from './schema.fixture.js';

describe('module "schema" - function "assertSchemaRefs"', () => {
  function buildRouter() {
    const router = new Router();

    router
      .GET('/users/:id', () => {})
      .updateMeta({
        request: { params: 'user.id' },
        responses: {
          200: {
            description: 'The requested user',
            content: { 'application/json': { schema: 'user.view' } },
          },
        },
      });
    router
      .POST('/users', () => {})
      .updateMeta({
        request: {
          body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
        },
        responses: { 201: { description: 'Created' } },
      });
    router.GET('/health', () => {}); // no contract declared at all

    return router;
  }

  function registryWith(...ids) {
    const registry = new SchemaRegistry();
    for (const id of ids) {
      registry.register(id, syncSuccessSchema());
    }
    return registry;
  }

  test('validates routes argument', () => {
    expect(() => assertSchemaRefs('not-an-array', new SchemaRegistry())).toThrow(TypeError);
  });

  test('throws a single Error listing every unresolved request reference, including method + path + slot', () => {
    const router = buildRouter();
    const registry = new SchemaRegistry(); // nothing registered

    let error;
    try {
      assertSchemaRefs(router.getAllRoutes(), registry);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('GET:/users/:id meta.request.params -> "user.id"');
    expect(error.message).toContain(
      'POST:/users meta.request.body.content["application/json"].schema',
    );
    expect(error.message).toContain('user.create');

    let responseError;
    try {
      // Only the response reference is missing here.
      assertSchemaRefs(router.getAllRoutes(), registryWith('user.id', 'user.create'));
    } catch (caught) {
      responseError = caught;
    }

    expect(responseError.message).toContain(
      'GET:/users/:id meta.responses["200"].content["application/json"].schema -> "user.view"',
    );
  });

  test('returns { total, withSchema } when every request and response reference resolves', () => {
    const router = buildRouter();
    const registry = registryWith('user.id', 'user.view', 'user.create');

    const result = assertSchemaRefs(router.getAllRoutes(), registry);

    expect(result).toEqual({ total: 3, withSchema: 2 });
  });

  test('routes without a contract are ignored (not counted as missing)', () => {
    const router = new Router();
    router.GET('/health', () => {});

    const result = assertSchemaRefs(router.getAllRoutes(), new SchemaRegistry());

    expect(result).toEqual({ total: 1, withSchema: 0 });
  });

  test('a response contract without content/schema declares no reference and is not counted', () => {
    const router = new Router();
    router
      .GET('/health', () => {})
      .updateMeta({
        responses: { 204: { description: 'No Content' } },
      });

    const result = assertSchemaRefs(router.getAllRoutes(), new SchemaRegistry());

    expect(result).toEqual({ total: 1, withSchema: 0 });
  });

  test('legacy meta.schema fails loudly through the shared normalizer', () => {
    const router = new Router();
    router.POST('/users', () => {}).updateMeta({ schema: { body: 'user.create' } });

    expect(() => assertSchemaRefs(router.getAllRoutes(), new SchemaRegistry())).toThrow(
      /meta\.schema is no longer supported/,
    );
  });

  test('a malformed contract fails loudly through the shared normalizer', () => {
    const router = new Router();
    router
      .POST('/users', () => {})
      .updateMeta({
        request: { body: { content: { 'application/json': {} } } },
      });

    expect(() => assertSchemaRefs(router.getAllRoutes(), new SchemaRegistry())).toThrow(
      /meta\.request\.body\.content\["application\/json"\]\.schema/,
    );
  });
});
