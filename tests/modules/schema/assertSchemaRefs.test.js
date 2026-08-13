import { describe, expect, test } from 'vitest';

import { Router } from '#modules/router';
import { assertSchemaRefs, SchemaRegistry } from '#modules/schema';

import { syncSuccessSchema } from './schema.fixture.js';

describe('module "schema" - function "assertSchemaRefs"', () => {
  function buildRouter() {
    const router = new Router();

    router
      .GET('/users/:id', () => {})
      .updateMeta({ id: 'user.get', schema: { params: 'user.id' } });
    router
      .POST('/users', () => {})
      .updateMeta({ id: 'user.create', schema: { body: 'user.create' } });
    router.GET('/health', () => {}); // no schema declared at all

    return router;
  }

  test('validates routes argument', () => {
    expect(() => assertSchemaRefs('not-an-array', new SchemaRegistry())).toThrow(TypeError);
  });

  test('throws a single Error listing every unresolved reference, including method + path', () => {
    const router = buildRouter();
    const registry = new SchemaRegistry(); // nothing registered

    let error;
    try {
      assertSchemaRefs(router.getAllRoutes(), registry);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('GET');
    expect(error.message).toContain('/users/:id');
    expect(error.message).toContain('user.id');
    expect(error.message).toContain('POST');
    expect(error.message).toContain('/users');
    expect(error.message).toContain('user.create');
  });

  test('returns { total, withSchema } when every reference resolves', () => {
    const router = buildRouter();
    const registry = new SchemaRegistry();
    registry.register('user.id', syncSuccessSchema());
    registry.register('user.create', syncSuccessSchema());

    const result = assertSchemaRefs(router.getAllRoutes(), registry);

    expect(result).toEqual({ total: 3, withSchema: 2 });
  });

  test('routes without any meta.schema are ignored (not counted as missing)', () => {
    const router = new Router();
    router.GET('/health', () => {});

    const result = assertSchemaRefs(router.getAllRoutes(), new SchemaRegistry());

    expect(result).toEqual({ total: 1, withSchema: 0 });
  });
});
