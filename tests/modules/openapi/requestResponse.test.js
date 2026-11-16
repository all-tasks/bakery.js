import { describe, expect, test } from 'vitest';
import { z } from 'zod';

import { generateOpenAPI } from '#modules/openapi';
import { Router } from '#modules/router';
import { SchemaRegistry } from '#modules/schema';

import { createRegistry } from './openapi.fixture.js';

const INFO = { title: 'Test API', version: '1.0.0' };

function generate(routes, registry = createRegistry()) {
  return generateOpenAPI({ routes, registry, info: INFO });
}

function codes(result) {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function registryReturning(resource, id = 'shape') {
  return new SchemaRegistry({ jsonSchema: () => resource }).register(id, z.object({}));
}

function routeWithRequest(meta) {
  const router = new Router();

  router.route('POST:/users/:id', () => {}).updateMeta(meta);

  return router.getAllRoutes('array');
}

function queryRoutes(meta) {
  const router = new Router();

  router.route('POST:/users', () => {}).updateMeta(meta);

  return router.getAllRoutes('array');
}

describe('module "openapi" - request projection', () => {
  test('projects params, query and a required JSON body', () => {
    const routes = routeWithRequest({
      request: {
        params: 'user.id',
        query: 'list.query',
        body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
      },
      responses: {
        201: {
          description: 'Created',
          content: { 'application/json': { schema: 'user.view' } },
        },
      },
    });

    const result = generate(routes);

    expect(result.ok).toBe(true);

    const operation = result.document.paths['/users/{id}'].post;

    expect(operation.parameters).toEqual([
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: { $ref: '#/components/schemas/input.user.id/properties/id' },
      },
      {
        name: 'page',
        in: 'query',
        required: false,
        schema: { $ref: '#/components/schemas/input.list.query/properties/page' },
      },
      {
        name: 'q',
        in: 'query',
        required: false,
        schema: { $ref: '#/components/schemas/input.list.query/properties/q' },
      },
    ]);
    expect(operation.requestBody).toEqual({
      required: true,
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/input.user.create' } },
      },
    });
    expect(Object.keys(result.document.components.schemas)).toEqual([
      'input.list.query',
      'input.user.create',
      'input.user.id',
      'output.user.view',
    ]);
  });

  test('omits requestBody.required when the contract does not require a body', () => {
    const router = new Router();

    router
      .POST('/users', () => {})
      .updateMeta({
        request: { body: { content: { 'application/json': { schema: 'user.create' } } } },
        responses: { 201: { description: 'Created' } },
      });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(result.document.paths['/users'].post.requestBody).toEqual({
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/input.user.create' } },
      },
    });
  });

  test('a query parameter declared "required" is required in the document', () => {
    const routes = routeWithRequest({
      request: { query: 'strict.query' },
      responses: { 200: { description: 'OK' } },
    });
    const registry = createRegistry();

    registry.register(
      'strict.query',
      z.object({ page: z.string(), optional: z.string().optional() }),
    );

    const result = generate(routes, registry);

    expect(result.ok).toBe(true);

    const query = result.document.paths['/users/{id}'].post.parameters.filter(
      (parameter) => parameter.in === 'query',
    );

    expect(query).toEqual([
      {
        name: 'optional',
        in: 'query',
        required: false,
        schema: { $ref: '#/components/schemas/input.strict.query/properties/optional' },
      },
      {
        name: 'page',
        in: 'query',
        required: true,
        schema: { $ref: '#/components/schemas/input.strict.query/properties/page' },
      },
    ]);
  });

  test('supports a parameter schema behind a root $ref', () => {
    const routes = routeWithRequest({
      request: { query: 'shape' },
      responses: { 200: { description: 'OK' } },
    });
    const registry = registryReturning({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $ref: '#/$defs/Query',
      $defs: {
        Query: {
          type: 'object',
          properties: { page: { type: 'string', minLength: 1 } },
          required: ['page'],
        },
      },
    });

    const result = generate(routes, registry);

    expect(result.ok).toBe(true);
    expect(result.document.paths['/users/{id}'].post.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      {
        name: 'page',
        in: 'query',
        required: true,
        schema: {
          $ref: '#/components/schemas/input.shape/$defs/Query/properties/page',
        },
      },
    ]);
  });
});

describe('module "openapi" - unsupported parameter schemas', () => {
  test('reports array and numeric query properties', () => {
    const routes = queryRoutes({
      request: { query: 'shape' },
      responses: { 200: { description: 'OK' } },
    });
    const registry = registryReturning({
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' } },
        page: { type: 'integer', minimum: 1 },
      },
    });

    const result = generate(routes, registry);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['PARAM_SCHEMA_UNSUPPORTED', 'PARAM_SCHEMA_UNSUPPORTED']);
    expect(
      result.diagnostics.filter((diagnostic) => diagnostic.pointer !== undefined),
    ).toHaveLength(2);
  });

  test('reports constraints that cannot be expressed per parameter', () => {
    const routes = queryRoutes({
      request: { query: 'shape' },
      responses: { 200: { description: 'OK' } },
    });
    const schemas = [
      { type: 'object', properties: {}, minProperties: 1 },
      { type: 'object', properties: {}, additionalProperties: false },
      { type: 'object', oneOf: [{ type: 'object', properties: {} }] },
    ];

    for (const schema of schemas) {
      const result = generate(routes, registryReturning(schema));

      expect(result.ok, JSON.stringify(schema)).toBe(false);
    }
  });

  test('reports a params schema property that is not a path parameter', () => {
    const routes = routeWithRequest({
      request: { params: 'shape' },
      responses: { 200: { description: 'OK' } },
    });
    const registry = registryReturning({
      type: 'object',
      properties: { id: { type: 'string' }, extra: { type: 'string' } },
    });

    const result = generate(routes, registry);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['PARAM_SCHEMA_UNSUPPORTED']);
    expect(result.diagnostics[0].message).toContain('"extra"');
  });

  test('reports a required name that is not declared', () => {
    const routes = queryRoutes({
      request: { query: 'shape' },
      responses: { 200: { description: 'OK' } },
    });
    const registry = registryReturning({
      type: 'object',
      properties: { page: { type: 'string' } },
      required: ['missing'],
    });

    const result = generate(routes, registry);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['PARAM_REQUIRED_UNKNOWN']);
  });

  test('reports a non-object parameter root', () => {
    const routes = queryRoutes({
      request: { query: 'shape' },
      responses: { 200: { description: 'OK' } },
    });
    const result = generate(routes, registryReturning({ type: 'array' }));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['PARAM_SCHEMA_UNSUPPORTED']);
  });
});

describe('module "openapi" - response projection', () => {
  test('keeps status keys sorted and media types sorted', () => {
    const router = new Router();

    router
      .GET('/view', () => {})
      .updateMeta({
        responses: {
          201: { description: 'Created' },
          200: {
            description: 'OK',
            content: {
              'text/plain': {},
              'application/json': { schema: 'user.view' },
            },
          },
        },
      });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);

    const responses = result.document.paths['/view'].get.responses;

    expect(Object.keys(responses)).toEqual(['200', '201']);
    expect(responses['200']).toEqual({
      description: 'OK',
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/output.user.view' } },
        'text/plain': {},
      },
    });
    expect(responses['201']).toEqual({ description: 'Created' });
  });

  test('allows a bodyless 204 and rejects content on 204 and 304', () => {
    const router = new Router();

    router
      .GET('/no-content', () => {})
      .updateMeta({
        responses: { 204: { description: 'No Content' } },
      });

    expect(generate(router.getAllRoutes('array')).ok).toBe(true);

    for (const status of ['204', '304']) {
      const withBody = new Router();

      withBody
        .GET('/with-body', () => {})
        .updateMeta({
          responses: {
            [status]: {
              description: 'Not allowed',
              content: { 'application/json': { schema: 'user.view' } },
            },
          },
        });

      const result = generate(withBody.getAllRoutes('array'));

      expect(result.ok, status).toBe(false);
      expect(codes(result)).toEqual(['RESPONSE_BODY_NOT_ALLOWED']);
    }
  });

  test('exports separate input and output components for the same id', () => {
    const router = new Router();

    router
      .POST('/echo', () => {})
      .updateMeta({
        request: {
          body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
        },
        responses: {
          200: {
            description: 'Echo',
            content: { 'application/json': { schema: 'user.create' } },
          },
        },
      });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.components.schemas)).toEqual([
      'input.user.create',
      'output.user.create',
    ]);
  });
});

describe('module "openapi" - contract and schema failures', () => {
  test('reports a legacy meta.schema contract', () => {
    const router = new Router();

    router
      .GET('/legacy', () => {})
      .updateMeta({
        schema: { params: 'user.id' },
        responses: { 200: { description: 'OK' } },
      });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_CONTRACT_INVALID']);
    expect(result.diagnostics[0].message).toContain('meta.schema');
  });

  test('reports a malformed response contract', () => {
    const router = new Router();

    router.GET('/bad', () => {}).updateMeta({ responses: { 200: {} } });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['ROUTE_CONTRACT_INVALID']);
  });

  test('reports a schema id that is not registered', () => {
    const router = new Router();

    router
      .GET('/missing', () => {})
      .updateMeta({
        responses: {
          200: { description: 'OK', content: { 'application/json': { schema: 'nope' } } },
        },
      });

    const result = generate(router.getAllRoutes('array'));

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['SCHEMA_NOT_REGISTERED']);

    const diagnostic = result.diagnostics[0];

    expect(diagnostic.schemaId).toBe('nope');
    expect(diagnostic.io).toBe('output');
    expect(diagnostic.routeKey).toBe('GET:/missing');
  });

  test('reports a schema without a directional JSON Schema export', () => {
    const registry = new SchemaRegistry().register('plain', {
      '~standard': {
        version: 1,
        vendor: 'hand-rolled',
        validate: (value) => ({ value }),
      },
    });
    const router = new Router();

    router
      .GET('/plain', () => {})
      .updateMeta({
        responses: {
          200: { description: 'OK', content: { 'application/json': { schema: 'plain' } } },
        },
      });

    const result = generate(router.getAllRoutes('array'), registry);

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['SCHEMA_EXPORT_FAILED']);
    expect(result.diagnostics[0].message).toContain('hand-rolled');
    expect(result.diagnostics[0].schemaId).toBe('plain');
    expect(result.diagnostics[0].io).toBe('output');
  });
});
