#!/usr/bin/env bun
// OpenAPI 3.1 generation demo: declare routes with the flat HTTP contract (meta.request /
// meta.responses), then project the router into a document. Nothing here starts a server or runs a
// handler - the generator is a pure function from declarations to JSON.
//
// Run with: bun demos/21.openapi/index.js

import { z } from 'zod';

import { generateOpenAPI } from '#modules/openapi';
import { Router } from '#modules/router';
import { SchemaRegistry } from '#modules/schema';

// A recursive schema: Zod exports it with a local reference, which the generator rebases onto the
// component that owns it (`#/components/schemas/output.tree/$defs/...`).
const node = z.object({
  name: z.string(),
  get children() {
    return z.array(node);
  },
});

const schemas = new SchemaRegistry()
  .register('user.params', z.object({ id: z.uuid() }))
  .register('user.create', z.object({ name: z.string().min(1), email: z.email() }))
  .register('user.view', z.object({ id: z.uuid(), name: z.string() }))
  .register('list.query', z.object({ page: z.string().optional(), q: z.string().optional() }))
  .register('error', z.object({ message: z.string() }))
  .register('tree', z.object({ root: node }));

const router = new Router({ prefix: '/api/v1' });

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
        description: 'The user does not exist',
        content: { 'application/json': { schema: 'error' } },
      },
    },
    openapi: { operationId: 'getUser', summary: 'Get a user', tags: ['Users'] },
  });

router
  .GET('/users', () => {})
  .updateMeta({
    request: { query: 'list.query' },
    responses: {
      200: {
        description: 'A page of users',
        content: { 'application/json': { schema: 'user.view' } },
      },
    },
    openapi: { operationId: 'listUsers', tags: ['Users'] },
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
        description: 'Email already taken',
        content: { 'application/json': { schema: 'error' } },
      },
    },
    openapi: { operationId: 'createUser', summary: 'Create a user', tags: ['Users'] },
  });

router
  .GET('/users/:id/tree', () => {})
  .updateMeta({
    request: { params: 'user.params' },
    responses: {
      200: {
        description: 'The recursive subtree of the user',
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

// No responses and no hidden flag would be a hard failure; hidden routes are intentionally skipped.
router.GET('/internal/debug', () => {}).updateMeta({ openapi: { hidden: true } });

const result = generateOpenAPI({
  routes: router.getAllRoutes('array'),
  registry: schemas,
  info: {
    title: 'Bakery Users API',
    version: '1.0.0',
    description: 'Generated from route meta by modules/openapi.',
  },
  servers: [{ url: 'https://api.example.com/api/v1', description: 'Production' }],
  security: [{ bearer: [] }],
  securitySchemes: {
    bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  },
});

if (!result.ok) {
  console.error('OpenAPI generation failed:');
  console.error(JSON.stringify(result.diagnostics, null, 2));
  process.exitCode = 1;
} else {
  for (const diagnostic of result.diagnostics) {
    console.warn(`${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`);
  }

  console.info('OpenAPI 3.1 document:');
  console.info(JSON.stringify(result.document, null, 2));
}
