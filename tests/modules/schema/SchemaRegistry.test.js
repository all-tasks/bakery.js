import { describe, expect, test } from 'vitest';

import { SchemaRegistry } from '#modules/schema';

import {
  noJsonSchemaExportVendorSchema,
  syncSuccessSchema,
  typeBoxLikeSchema,
} from './schema.fixture.js';

describe('module "schema" - class "SchemaRegistry"', () => {
  test('constructor validates options', () => {
    expect(() => new SchemaRegistry(null)).toThrow(TypeError);
    expect(() => new SchemaRegistry([])).toThrow(TypeError);
    expect(() => new SchemaRegistry({ toJSONSchema: 'nope' })).toThrow(TypeError);
    expect(() => new SchemaRegistry({ jsonSchema: 'nope' })).toThrow(TypeError);
    expect(() => new SchemaRegistry()).not.toThrow();
    expect(() => new SchemaRegistry({})).not.toThrow();
  });

  test('registerAll() validates the entries argument itself', () => {
    const registry = new SchemaRegistry();
    expect(() => registry.registerAll(null)).toThrow(TypeError);
    expect(() => registry.registerAll([])).toThrow(TypeError);
    expect(() => registry.registerAll('nope')).toThrow(TypeError);
  });

  test('register() rejects invalid ids and non-Standard-Schema values with TypeError', () => {
    const registry = new SchemaRegistry();

    expect(() => registry.register('', syncSuccessSchema())).toThrow(TypeError);
    expect(() => registry.register('!not-valid', syncSuccessSchema())).toThrow(TypeError);
    expect(() => registry.register(' user.id', syncSuccessSchema())).toThrow(TypeError);
    expect(() => registry.register('user.id', {})).toThrow(TypeError);
    expect(() => registry.register('user.id', null)).toThrow(TypeError);
    expect(() => registry.register('user.id', undefined)).toThrow(TypeError);
  });

  test('register() accepts a valid id + Standard Schema and returns "this" (chainable)', () => {
    const registry = new SchemaRegistry();
    const schema = syncSuccessSchema();

    expect(registry.register('user.id', schema)).toBe(registry);
    expect(registry.get('user.id')).toBe(schema);
  });

  test('register() throws a plain Error (not TypeError) on duplicate id, does not overwrite', () => {
    const registry = new SchemaRegistry();
    const first = syncSuccessSchema();
    const second = syncSuccessSchema();

    registry.register('user.id', first);

    expect(() => registry.register('user.id', second)).toThrow(Error);
    expect(() => registry.register('user.id', second)).not.toThrow(TypeError);
    expect(registry.get('user.id')).toBe(first);
  });

  test('registerAll() registers every entry and is chainable', () => {
    const registry = new SchemaRegistry();
    const idSchema = syncSuccessSchema();
    const createSchema = syncSuccessSchema();

    expect(registry.registerAll({ 'user.id': idSchema, 'user.create': createSchema })).toBe(
      registry,
    );
    expect(registry.get('user.id')).toBe(idSchema);
    expect(registry.get('user.create')).toBe(createSchema);
    expect(registry.size).toBe(2);
  });

  test('registerAll() throws like register() would, and does not roll back what already registered', () => {
    const registry = new SchemaRegistry();

    expect(() =>
      registry.registerAll({ 'user.id': syncSuccessSchema(), 'user.create': {} }),
    ).toThrow(TypeError);

    // "user.id" was registered before the failing entry - MVP does not roll back.
    expect(registry.has('user.id')).toBe(true);
    expect(registry.has('user.create')).toBe(false);
  });

  test('has() reports presence without throwing for unknown ids', () => {
    const registry = new SchemaRegistry();
    registry.register('user.id', syncSuccessSchema());

    expect(registry.has('user.id')).toBe(true);
    expect(registry.has('unknown.id')).toBe(false);
  });

  test('get() returns undefined for unknown ids', () => {
    const registry = new SchemaRegistry();
    expect(registry.get('unknown.id')).toBeUndefined();
  });

  test('resolve() returns the schema for a known id, throws Error for unknown id', () => {
    const registry = new SchemaRegistry();
    const schema = syncSuccessSchema();
    registry.register('user.id', schema);

    expect(registry.resolve('user.id')).toBe(schema);
    expect(() => registry.resolve('unknown.id')).toThrow(Error);
  });

  test('size reflects the number of registered schemas and is read-only', () => {
    const registry = new SchemaRegistry();
    expect(registry.size).toBe(0);
    registry.register('user.id', syncSuccessSchema());
    expect(registry.size).toBe(1);
    expect(() => {
      registry.size = 5;
    }).toThrow();
  });

  test('list() returns a JSON-serializable, read-only summary of registered schemas', () => {
    const registry = new SchemaRegistry();
    registry.register('user.id', syncSuccessSchema());
    registry.register('user.create', typeBoxLikeSchema());

    const list = registry.list();

    expect(JSON.parse(JSON.stringify(list))).toEqual(list);
    expect(list).toEqual(
      expect.arrayContaining([
        { id: 'user.id', vendor: 'fixture', version: 1 },
        { id: 'user.create', vendor: 'typebox', version: 1 },
      ]),
    );
    expect(() => {
      list.push({ id: 'x', vendor: 'x', version: 1 });
    }).toThrow();
  });

  describe('toJSONSchema()', () => {
    test('uses the injected converter when one was provided at construction', () => {
      const converted = { type: 'string' };
      const toJSONSchema = (schema) => {
        expect(schema).toBe(injectedSchema);
        return converted;
      };
      const registry = new SchemaRegistry({ toJSONSchema });
      const injectedSchema = noJsonSchemaExportVendorSchema();

      registry.register('thing', injectedSchema);

      expect(registry.toJSONSchema('thing')).toBe(converted);
    });

    test('falls back to a stripped clone when the schema is TypeBox-shaped, without a converter', () => {
      const registry = new SchemaRegistry();
      registry.register('thing', typeBoxLikeSchema());

      const result = registry.toJSONSchema('thing');

      expect(result).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
      expect(result).not.toHaveProperty('~standard');
    });

    test('does NOT duck-type a non-typebox vendor that merely has type/kind keys', () => {
      const registry = new SchemaRegistry();
      registry.register('thing', noJsonSchemaExportVendorSchema());

      expect(() => registry.toJSONSchema('thing')).toThrow(/vendor "valibot"/);
    });

    test('throws a clear Error naming the id and vendor when no export capability exists', () => {
      const registry = new SchemaRegistry();
      registry.register('user.create', noJsonSchemaExportVendorSchema());

      expect(() => registry.toJSONSchema('user.create')).toThrow(
        'cannot export JSON Schema for schema "user.create" (vendor "valibot"): register a toJSONSchema converter',
      );
    });

    test('the strict overload validates options and resolves the id through the registry', () => {
      const registry = new SchemaRegistry();
      expect(() =>
        registry.toJSONSchema('unknown.id', { io: 'input', target: 'draft-2020-12' }),
      ).toThrow(/not registered/);

      registry.register('user.id', typeBoxLikeSchema());
      // TypeBox-shaped but no `~standard.jsonSchema` and no strict converter: explicit failure.
      expect(() =>
        registry.toJSONSchema('user.id', { io: 'input', target: 'draft-2020-12' }),
      ).toThrow(/no directional JSON Schema export capability/);
    });

    test('throws for an unknown id', () => {
      const registry = new SchemaRegistry();
      expect(() => registry.toJSONSchema('unknown.id')).toThrow(Error);
    });
  });

  describe('export()', () => {
    test('returns { [id]: jsonSchema } for every registered, convertible schema', () => {
      const registry = new SchemaRegistry({ toJSONSchema: () => ({ type: 'string' }) });
      registry.register('user.id', syncSuccessSchema());
      registry.register('user.create', syncSuccessSchema());

      expect(registry.export()).toEqual({
        'user.id': { type: 'string' },
        'user.create': { type: 'string' },
      });
    });

    test('throws (whole call) when any registered schema cannot be converted', () => {
      const registry = new SchemaRegistry();
      registry.register('user.id', typeBoxLikeSchema());
      registry.register('user.create', noJsonSchemaExportVendorSchema());

      expect(() => registry.export()).toThrow(/vendor "valibot"/);
    });
  });
});
