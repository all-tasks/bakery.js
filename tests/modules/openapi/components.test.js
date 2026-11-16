import { describe, expect, test } from 'vitest';
import { z } from 'zod';

import { generateOpenAPI } from '#modules/openapi';
import { Router } from '#modules/router';
import { SchemaRegistry } from '#modules/schema';

import { createRegistry, resolveRef } from './openapi.fixture.js';

const INFO = { title: 'Test API', version: '1.0.0' };
const DIALECT = 'https://json-schema.org/draft/2020-12/schema';

function registryReturning(resource) {
  return new SchemaRegistry({ jsonSchema: () => resource }).register('shape', z.object({}));
}

function routesUsing(schemaId) {
  const router = new Router();

  router
    .GET('/resource', () => {})
    .updateMeta({
      responses: {
        200: { description: 'OK', content: { 'application/json': { schema: schemaId } } },
      },
    });

  return router.getAllRoutes('array');
}

function generateShape(resource) {
  return generateOpenAPI({
    routes: routesUsing('shape'),
    registry: registryReturning(resource),
    info: INFO,
  });
}

function handRolledSchema() {
  return { '~standard': { version: 1, vendor: 'hand-rolled', validate: (value) => ({ value }) } };
}

function codes(result) {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

describe('module "openapi" - component selection', () => {
  test('exports only schemas referenced by a visible route', () => {
    const registry = createRegistry();

    registry.register('never-used', handRolledSchema());

    const router = new Router();

    router
      .GET('/error', () => {})
      .updateMeta({
        responses: {
          500: { description: 'Error', content: { 'application/json': { schema: 'error' } } },
        },
      });

    const result = generateOpenAPI({ routes: router.getAllRoutes('array'), registry, info: INFO });

    expect(result.ok).toBe(true);
    expect(Object.keys(result.document.components.schemas)).toEqual(['output.error']);

    const schema = result.document.components.schemas['output.error'];

    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
  });

  test('exposes a boolean schema as a boolean component', () => {
    const result = generateShape(true);

    expect(result.ok).toBe(true);
    expect(result.document.components.schemas['output.shape']).toBe(true);
  });
});

describe('module "openapi" - reference rebasing', () => {
  test('rebases a recursive "$ref": "#" to its own component', () => {
    const router = new Router();

    router
      .GET('/node', () => {})
      .updateMeta({
        responses: {
          200: { description: 'OK', content: { 'application/json': { schema: 'node' } } },
        },
      });

    const result = generateOpenAPI({
      routes: router.getAllRoutes('array'),
      registry: createRegistry(),
      info: INFO,
    });

    expect(result.ok).toBe(true);

    const schema = result.document.components.schemas['output.node'];

    expect(schema.properties.children.items).toEqual({
      $ref: '#/components/schemas/output.node',
    });
    expect(JSON.stringify(schema)).not.toContain('"#"');
    expect(resolveRef(result.document, schema.properties.children.items.$ref)).toBe(schema);
  });

  test('keeps $defs and rebases references through them', () => {
    const router = new Router();

    router
      .GET('/tree', () => {})
      .updateMeta({
        responses: {
          200: { description: 'OK', content: { 'application/json': { schema: 'tree' } } },
        },
      });

    const result = generateOpenAPI({
      routes: router.getAllRoutes('array'),
      registry: createRegistry(),
      info: INFO,
    });

    expect(result.ok).toBe(true);

    const schema = result.document.components.schemas['output.tree'];
    const def = schema.$defs.__schema0;

    expect(schema.properties.root).toEqual({
      $ref: '#/components/schemas/output.tree/$defs/__schema0',
    });
    expect(def.properties.children.items).toEqual({
      $ref: '#/components/schemas/output.tree/$defs/__schema0',
    });
    expect(resolveRef(result.document, schema.properties.root.$ref)).toBe(def);
  });

  test('rebases an explicit JSON Pointer reference', () => {
    const result = generateShape({
      type: 'object',
      properties: { tag: { $ref: '#/$defs/Tag' } },
      $defs: { Tag: { type: 'string', minLength: 1 } },
    });

    expect(result.ok).toBe(true);

    const schema = result.document.components.schemas['output.shape'];

    expect(schema.properties.tag).toEqual({
      $ref: '#/components/schemas/output.shape/$defs/Tag',
    });
    expect(resolveRef(result.document, schema.properties.tag.$ref)).toEqual({
      type: 'string',
      minLength: 1,
    });
  });

  test('strips $schema from schema positions but keeps example data untouched', () => {
    const lookalike = { $ref: '#/$defs/Tag' };
    const result = generateShape({
      $schema: DIALECT,
      type: 'object',
      properties: { tag: { $ref: '#/$defs/Tag' } },
      examples: [lookalike],
      default: lookalike,
      const: lookalike,
      $defs: { Tag: { $schema: DIALECT, type: 'string' } },
    });

    expect(result.ok).toBe(true);

    const schema = result.document.components.schemas['output.shape'];

    expect(Object.hasOwn(schema, '$schema')).toBe(false);
    expect(Object.hasOwn(schema.$defs.Tag, '$schema')).toBe(false);
    expect(schema.examples).toEqual([{ $ref: '#/$defs/Tag' }]);
    expect(schema.default).toEqual({ $ref: '#/$defs/Tag' });
    expect(schema.const).toEqual({ $ref: '#/$defs/Tag' });
    expect(schema.properties.tag.$ref).toBe('#/components/schemas/output.shape/$defs/Tag');
    expect(JSON.stringify(schema)).not.toContain('json-schema.org');
  });
});

describe('module "openapi" - unsupported schema references', () => {
  const cases = [
    ['an external reference', { $ref: 'https://example.com/schema.json' }, 'SCHEMA_REF_EXTERNAL'],
    ['a relative reference', { $ref: './schema.json' }, 'SCHEMA_REF_EXTERNAL'],
    ['a cross-schema bare reference', { $ref: 'other-id' }, 'SCHEMA_REF_EXTERNAL'],
    ['an anchor reference', { $ref: '#anchor' }, 'SCHEMA_REF_ANCHOR'],
    ['an unresolvable pointer', { $ref: '#/$defs/missing', $defs: {} }, 'SCHEMA_REF_UNRESOLVED'],
    ['$id', { $id: 'urn:example:shape', type: 'object' }, 'SCHEMA_ID_UNSUPPORTED'],
    ['$anchor', { $anchor: 'shape', type: 'object' }, 'SCHEMA_ANCHOR_UNSUPPORTED'],
    ['$dynamicRef', { $dynamicRef: '#shape' }, 'SCHEMA_DYNAMIC_REF_UNSUPPORTED'],
    [
      '$vocabulary',
      { $vocabulary: { 'https://example.com/vocab': true } },
      'SCHEMA_VOCABULARY_UNSUPPORTED',
    ],
    ['legacy dependencies', { type: 'object', dependencies: { a: ['b'] } }, 'SCHEMA_SHAPE_INVALID'],
  ];

  for (const [label, resource, code] of cases) {
    test(`rejects ${label}`, () => {
      const result = generateShape(resource);

      expect(result.ok).toBe(false);
      expect(codes(result)).toContain(code);

      const diagnostic = result.diagnostics.find((item) => item.code === code);

      expect(diagnostic.schemaId).toBe('shape');
      expect(diagnostic.io).toBe('output');
      expect(diagnostic.pointer).toBeDefined();
      expect(diagnostic.severity).toBe('error');
      expect(result.document).toBeUndefined();
    });
  }
});

describe('module "openapi" - strict export failures', () => {
  test('reports a non-JSON-safe converter result with its pointer', () => {
    const result = generateShape({ type: 'object', default: undefined });

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['SCHEMA_EXPORT_FAILED']);
    expect(result.diagnostics[0].pointer).toBe('/default');
    expect(result.diagnostics[0].schemaId).toBe('shape');
  });

  test('reports a converter that returns a thenable', () => {
    const registry = new SchemaRegistry({
      jsonSchema: () => Promise.resolve({ type: 'object' }),
    }).register('shape', z.object({}));

    const result = generateOpenAPI({
      routes: routesUsing('shape'),
      registry,
      info: INFO,
    });

    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['SCHEMA_EXPORT_FAILED']);
    expect(result.diagnostics[0].message).toContain('thenable');
  });
});
