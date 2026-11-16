import { describe, expect, test } from 'vitest';
import { z } from 'zod';

import { generateOpenAPI } from '#modules/openapi';
import { Router } from '#modules/router';
import { SchemaRegistry } from '#modules/schema';

import { assertDocumentInvariants, expectSortedKeys, resolveRef } from './openapi.fixture.js';

const INFO = {
  title: 'Bakery Users API',
  version: '2.3.1',
  description: 'A full-document fixture for the OpenAPI 3.1 generator.',
  termsOfService: 'https://example.com/terms',
  contact: { name: 'API Team', email: 'api@example.com' },
  license: { name: 'BSD-3-Clause', identifier: 'BSD-3-Clause' },
  'x-internal-id': 'users-api',
};

const SERVER = {
  url: 'https://{region}.example.com/api/v1',
  description: 'Regional endpoint',
  variables: { region: { default: 'us', enum: ['us', 'eu'] } },
};

const SECURITY_SCHEMES = {
  bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  apiKey: { type: 'apiKey', name: 'X-API-Key', in: 'header' },
};

function createFixture() {
  const node = z.object({
    name: z.string(),
    get children() {
      return z.array(node);
    },
  });

  const registry = new SchemaRegistry()
    .register('user.params', z.object({ id: z.uuid() }))
    .register('user.create', z.object({ name: z.string().min(1), email: z.email() }))
    .register('user.view', z.object({ id: z.uuid(), name: z.string() }))
    .register('list.query', z.object({ page: z.string().optional(), q: z.string().optional() }))
    .register('error', z.object({ message: z.string() }))
    .register('node', node)
    .register('tree', z.object({ root: node }));

  const router = new Router({ prefix: '/api/v1' });

  router
    .GET('/users', () => {})
    .updateMeta({
      request: { query: 'list.query' },
      responses: {
        200: {
          description: 'Users page',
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
      responses: {
        201: {
          description: 'Created',
          content: { 'application/json': { schema: 'user.view' } },
        },
        409: {
          description: 'Conflict',
          content: { 'application/json': { schema: 'error' } },
        },
        default: { description: 'Unexpected error' },
      },
      openapi: {
        operationId: 'createUser',
        summary: 'Create a user',
        tags: ['Users'],
        security: [{ bearer: [] }],
      },
    });

  router
    .GET('/users/:id', () => {})
    .updateMeta({
      request: { params: 'user.params' },
      responses: {
        200: {
          description: 'The requested user',
          content: { 'application/json': { schema: 'user.view' } },
        },
        404: {
          description: 'Not found',
          content: { 'application/json': { schema: 'error' } },
        },
      },
      openapi: { operationId: 'getUser', tags: ['Users'] },
    });

  router
    .PATCH('/users/:id', () => {})
    .updateMeta({
      request: {
        params: 'user.params',
        body: { content: { 'application/json': { schema: 'user.create' } } },
      },
      responses: {
        200: {
          description: 'Updated',
          content: { 'application/json': { schema: 'user.view' } },
        },
      },
      openapi: { operationId: 'updateUser', tags: ['Users'], deprecated: true },
    });

  router
    .GET('/users/:id/tree', () => {})
    .updateMeta({
      request: { params: 'user.params' },
      responses: {
        200: {
          description: 'The user tree',
          content: { 'application/json': { schema: 'tree' } },
        },
      },
      openapi: { operationId: 'getUserTree', tags: ['Users'] },
    });

  router
    .GET('/health', () => {})
    .updateMeta({
      responses: { 204: { description: 'Service is healthy' } },
      openapi: { operationId: 'getHealth', tags: ['Operations'] },
    });

  router.GET('/internal', () => {}).updateMeta({ openapi: { hidden: true } });

  return generateOpenAPI({
    routes: router.getAllRoutes('array'),
    registry,
    info: INFO,
    servers: [SERVER],
    security: [{ bearer: [] }],
    securitySchemes: SECURITY_SCHEMES,
  });
}

describe('module "openapi" - full document fixture', () => {
  test('generates a complete, self-consistent OpenAPI 3.1.0 document', () => {
    const result = createFixture();

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);

    const { document } = result;

    assertDocumentInvariants(document);
    expect(Object.keys(document)).toEqual([
      'openapi',
      'info',
      'servers',
      'security',
      'paths',
      'components',
    ]);
    expect(document.info).toEqual(INFO);
    expect(document.servers).toEqual([SERVER]);
    expect(document.security).toEqual([{ bearer: [] }]);
    expect(Object.keys(document.paths)).toEqual([
      '/api/v1/health',
      '/api/v1/users',
      '/api/v1/users/{id}',
      '/api/v1/users/{id}/tree',
    ]);
    expect(Object.keys(document.paths['/api/v1/users/{id}'])).toEqual(['get', 'patch']);
    expect(JSON.stringify(document)).not.toContain('json-schema.org');
  });

  test('only exports referenced schemas, with direction-prefixed names', () => {
    const result = createFixture();

    expect(result.ok).toBe(true);
    expectSortedKeys(result.document.components.schemas);
    expect(Object.keys(result.document.components.schemas)).toEqual([
      'input.list.query',
      'input.user.create',
      'input.user.params',
      'output.error',
      'output.tree',
      'output.user.view',
    ]);
    expect(Object.keys(result.document.components.securitySchemes)).toEqual(['apiKey', 'bearer']);
  });

  test('projects operations, parameters, bodies, responses and security', () => {
    const result = createFixture();

    expect(result.ok).toBe(true);

    const { document } = result;
    const { paths, components } = document;
    const create = paths['/api/v1/users'].post;

    expect(create.operationId).toBe('createUser');
    expect(create.tags).toEqual(['Users']);
    expect(create.requestBody.required).toBe(true);
    expect(Object.keys(create.responses)).toEqual(['201', '409', 'default']);
    expect(create.security).toEqual([{ bearer: [] }]);

    const getUser = paths['/api/v1/users/{id}'].get;

    expect(getUser.parameters).toEqual([
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: { $ref: '#/components/schemas/input.user.params/properties/id' },
      },
    ]);

    const list = paths['/api/v1/users'].get;

    expect(list.parameters.map(({ name, in: where }) => `${where}:${name}`)).toEqual([
      'query:page',
      'query:q',
    ]);

    expect(paths['/api/v1/health'].get.responses).toEqual({
      204: { description: 'Service is healthy' },
    });
    expect(paths['/api/v1/users/{id}/tree'].get.responses['200'].content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/output.tree' } },
    });

    const tree = components.schemas['output.tree'];

    expect(resolveRef(document, tree.properties.root.$ref)).toBe(tree.$defs.__schema0);
    expect(components.schemas['output.node']).toBeUndefined();
  });

  test('is deterministic and serializable', () => {
    const first = createFixture();
    const second = createFixture();

    expect(first.ok && second.ok).toBe(true);
    expect(JSON.stringify(first.document)).toBe(JSON.stringify(second.document));
    expect(JSON.parse(JSON.stringify(first.document))).toEqual(first.document);
  });
});
