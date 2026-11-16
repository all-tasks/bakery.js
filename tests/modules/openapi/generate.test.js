import { describe, expect, test } from 'vitest';

import { generateOpenAPI } from '#modules/openapi';
import { Router } from '#modules/router';

import { createRegistry, expectSortedKeys, fakeRoute } from './openapi.fixture.js';

const INFO = { title: 'Test API', version: '1.0.0' };

function generate(routes, registry = createRegistry(), extra = {}) {
  return generateOpenAPI({ routes, registry, info: INFO, ...extra });
}

function responses(entry = { 200: { description: 'OK' } }) {
  return entry;
}

function contractMeta(entry = { 200: { description: 'OK' } }) {
  return { responses: responses(entry) };
}

function addRoute(router, routePath, meta) {
  const route = router.route(routePath, () => {});

  route.updateMeta({ responses: responses(), ...meta });

  return route;
}

function codes(result) {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

describe('module "openapi" - route projection', () => {
  test('keeps the router prefix and converts ":param" to "{param}"', () => {
    const router = new Router({ prefix: '/api/v1' });

    router
      .GET('/users/:id', () => {})
      .updateMeta({
        request: { params: 'user.id' },
        responses: {
          200: {
            description: 'The user',
            content: { 'application/json': { schema: 'user.view' } },
          },
        },
      });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(Object.keys(result.document.paths)).toEqual(['/api/v1/users/{id}']);

    const operation = result.document.paths['/api/v1/users/{id}'].get;

    expect(operation.parameters).toEqual([
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: { $ref: '#/components/schemas/input.user.id/properties/id' },
      },
    ]);
    expect(operation.responses['200']).toEqual({
      description: 'The user',
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/output.user.view' } },
      },
    });
  });

  test('supports the root path and an empty router', () => {
    const router = new Router();

    addRoute(router, 'GET:/', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.paths)).toEqual(['/']);

    const empty = generate(new Router().getAllRoutes('array'));

    expect(empty.ok).toBe(true);
    expect(empty.document.paths).toEqual({});
    expect(empty.document.components).toBeUndefined();
  });

  test('keeps several methods on one path, ASCII-sorted', () => {
    const router = new Router();

    addRoute(router, 'POST:/users', {});
    addRoute(router, 'GET:/users', {});
    addRoute(router, 'PATCH:/users', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expectSortedKeys(result.document.paths);
    expect(Object.keys(result.document.paths['/users'])).toEqual(['get', 'patch', 'post']);
  });

  test('supports HEAD, OPTIONS and TRACE', () => {
    const router = new Router();

    addRoute(router, 'HEAD:/probe', {});
    addRoute(router, 'OPTIONS:/probe', {});
    addRoute(router, 'TRACE:/probe', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.paths['/probe'])).toEqual(['head', 'options', 'trace']);
  });

  test('documents a path parameter without a schema as an unconstrained string', () => {
    const router = new Router();

    addRoute(router, 'GET:/users/:id', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(codes(result)).toEqual(['PATH_SCHEMA_MISSING']);
    expect(result.diagnostics[0].severity).toBe('warning');
    expect(result.document.paths['/users/{id}'].get.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });

  test('accepts parameter names with dots, as the router does', () => {
    const router = new Router();

    addRoute(router, 'GET:/users/:user.id', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.paths)).toEqual(['/users/{user.id}']);
  });
});

describe('module "openapi" - unsupported route shapes', () => {
  test('rejects ALL routes', () => {
    const router = new Router();

    addRoute(router, 'ALL:/health', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_ALL_METHOD_UNSUPPORTED']);
  });

  test('rejects wildcard segments', () => {
    const router = new Router();

    addRoute(router, 'GET:/files/*', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_WILDCARD_UNSUPPORTED']);
  });

  test('rejects a method OpenAPI has no operation for', () => {
    const result = generate([fakeRoute('LOCK', 'LOCK:/documents', contractMeta())]);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_METHOD_UNSUPPORTED']);
  });

  test('rejects a route path without its method prefix', () => {
    const result = generate([fakeRoute('GET', '/missing-method', contractMeta())]);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_PATH_INVALID']);
  });

  test('rejects duplicate method + path declarations', () => {
    const route = fakeRoute('GET', 'GET:/users', contractMeta());
    const result = generate([route, { ...route }]);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_DUPLICATE_PATH']);
  });

  test('rejects equivalent templates that differ only by parameter name', () => {
    const router = new Router();

    addRoute(router, 'GET:/users/:id', {});
    addRoute(router, 'POST:/users/:name', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toContain('ROUTE_TEMPLATE_CONFLICT');

    const conflict = result.diagnostics.find(
      (diagnostic) => diagnostic.code === 'ROUTE_TEMPLATE_CONFLICT',
    );

    expect(conflict.message).toContain('GET:/users/:id');
    expect(conflict.message).toContain('POST:/users/:name');
  });

  test('rejects duplicate operationId values', () => {
    const router = new Router();

    addRoute(router, 'GET:/a', { openapi: { operationId: 'same' } });
    addRoute(router, 'GET:/b', { openapi: { operationId: 'same' } });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_DUPLICATE_OPERATION_ID']);
  });
});

describe('module "openapi" - response requirements and hidden routes', () => {
  test('fails a route without meta.responses', () => {
    const router = new Router();

    router.GET('/no-contract', () => {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_MISSING_RESPONSES']);
  });

  test('fails a request-only contract', () => {
    const router = new Router();

    router.GET('/request-only', () => {}).updateMeta({ request: { query: 'list.query' } });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_MISSING_RESPONSES']);
  });

  test('skips hidden routes entirely, even without responses', () => {
    const router = new Router();

    router.GET('/internal', () => {}).updateMeta({ openapi: { hidden: true } });
    addRoute(router, 'GET:/public', {});

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.paths)).toEqual(['/public']);
  });

  test('accepts the "default" response key', () => {
    const router = new Router();

    addRoute(router, 'GET:/fallback', {
      responses: { 200: { description: 'OK' }, default: { description: 'Error' } },
    });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.paths['/fallback'].get.responses)).toEqual([
      '200',
      'default',
    ]);
  });
});

describe('module "openapi" - meta.openapi descriptive fields', () => {
  test('projects the documented descriptive fields only', () => {
    const router = new Router();

    addRoute(router, 'GET:/users/:id', {
      request: { params: 'user.id' },
      openapi: {
        operationId: 'getUser',
        summary: 'Get a user',
        description: 'Returns one user.',
        tags: ['Users'],
        deprecated: true,
      },
    });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(result.document.paths['/users/{id}'].get).toEqual({
      tags: ['Users'],
      summary: 'Get a user',
      description: 'Returns one user.',
      operationId: 'getUser',
      deprecated: true,
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: { $ref: '#/components/schemas/input.user.id/properties/id' },
        },
      ],
      responses: { 200: { description: 'OK' } },
    });
  });

  test('ignores unrelated meta namespaces', () => {
    const router = new Router();

    addRoute(router, 'GET:/x', { id: 'route-id', custom: { nested: [1, 2, 3] } });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  test('reports an unknown meta.openapi key', () => {
    const router = new Router();

    addRoute(router, 'GET:/x', { openapi: { operationID: 'typo' } });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_META_OPENAPI_INVALID']);
    expect(result.diagnostics[0].message).toContain('operationID');
  });

  test('reports wrong meta.openapi field types', () => {
    const router = new Router();

    addRoute(router, 'GET:/x', { openapi: { tags: ['Users', 42] } });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_META_OPENAPI_INVALID']);
    expect(result.diagnostics[0].message).toContain('tags');
  });

  test('reports a non-object meta.openapi value', () => {
    const result = generate([
      fakeRoute('GET', 'GET:/x', { ...responses(), openapi: 'nope', responses: responses() }),
    ]);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_META_OPENAPI_INVALID']);
  });
});

describe('module "openapi" - security', () => {
  const securitySchemes = { bearer: { type: 'http', scheme: 'bearer' } };

  test('emits document-level and operation-level security', () => {
    const router = new Router();

    addRoute(router, 'GET:/private', { openapi: { security: [{ bearer: [] }] } });

    const result = generate(router.getAllRoutes('array'), createRegistry(), {
      securitySchemes,
      security: [{ bearer: [] }],
    });

    expect(result.ok).toBe(true);
    expect(result.document.security).toEqual([{ bearer: [] }]);
    expect(result.document.components.securitySchemes).toEqual(securitySchemes);
    expect(result.document.paths['/private'].get.security).toEqual([{ bearer: [] }]);
  });

  test('reports an operation-level security scheme that is not declared', () => {
    const router = new Router();

    addRoute(router, 'GET:/private', { openapi: { security: [{ nope: [] }] } });

    const result = generate(router.getAllRoutes('array'), createRegistry(), { securitySchemes });

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_SECURITY_UNKNOWN_SCHEME']);
  });
});

describe('module "openapi" - configuration type errors', () => {
  const registry = createRegistry();

  test('throws TypeError for missing or malformed options', () => {
    expect(() => generateOpenAPI()).toThrow(TypeError);
    expect(() => generateOpenAPI({ routes: [], registry, info: INFO, extra: true })).toThrow(
      TypeError,
    );
    expect(() => generateOpenAPI({ routes: 'nope', registry, info: INFO })).toThrow(TypeError);
    expect(() => generateOpenAPI({ routes: [{}], registry, info: INFO })).toThrow(TypeError);
    expect(() => generateOpenAPI({ routes: [], registry: {}, info: INFO })).toThrow(TypeError);
    expect(() => generateOpenAPI({ routes: [] })).toThrow(TypeError);
  });

  test('throws TypeError for malformed info, servers and security config', () => {
    const base = { routes: [], registry, info: INFO };

    expect(() => generateOpenAPI({ ...base, info: { title: 'x' } })).toThrow(TypeError);
    expect(() => generateOpenAPI({ ...base, info: { ...INFO, unknown: true } })).toThrow(TypeError);
    expect(() => generateOpenAPI({ ...base, servers: 'nope' })).toThrow(TypeError);
    expect(() => generateOpenAPI({ ...base, servers: [{}] })).toThrow(TypeError);
    expect(() =>
      generateOpenAPI({ ...base, securitySchemes: { key: { type: 'apiKey' } } }),
    ).toThrow(TypeError);
    expect(() => generateOpenAPI({ ...base, security: 'nope' })).toThrow(TypeError);
    expect(() =>
      generateOpenAPI({
        ...base,
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
        security: [{ undeclared: [] }],
      }),
    ).toThrow(TypeError);
  });
});

describe('module "openapi" - determinism', () => {
  test('sorts paths, operations and components and is stable across calls', () => {
    const router = new Router();

    addRoute(router, 'POST:/zeta', {});
    addRoute(router, 'GET:/alpha', {
      responses: {
        200: { description: 'OK', content: { 'application/json': { schema: 'error' } } },
      },
    });
    addRoute(router, 'GET:/middle/:id', {});

    const registry = createRegistry();
    const first = generate(router.getAllRoutes('array'), registry);
    const second = generate(router.getAllRoutes('array'), registry);

    expect(first.ok).toBe(true);
    expect(JSON.stringify(first.document)).toBe(JSON.stringify(second.document));
    expect(JSON.stringify(first.diagnostics)).toBe(JSON.stringify(second.diagnostics));
    expectSortedKeys(first.document.paths);
    expectSortedKeys(first.document.components.schemas);
    expect(Object.keys(first.document.paths)).toEqual(['/alpha', '/middle/{id}', '/zeta']);
  });

  test('returns a snapshot isolated from later caller mutation', () => {
    const router = new Router();

    addRoute(router, 'GET:/users/:id', { request: { params: 'user.id' } });

    const registry = createRegistry();
    const first = generate(router.getAllRoutes('array'), registry);
    const snapshot = JSON.stringify(first.document);

    first.document.paths['/users/{id}'].get.responses['200'].description = 'mutated';
    first.document.components.schemas['input.user.id'].type = 'string';

    const second = generate(router.getAllRoutes('array'), registry);

    expect(JSON.stringify(second.document)).toBe(snapshot);
  });
});
