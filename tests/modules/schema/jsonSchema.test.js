import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import {
  exportJSONSchema,
  isStandardJSONSchema,
  JSONSchemaExportError,
  SchemaRegistry,
} from '#modules/schema';

const TARGET = 'draft-2020-12';

function strict(registry, id, io = 'input', target = TARGET) {
  return registry.toJSONSchema(id, { io, target });
}

function capture(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

/** Minimal Standard Schema that can optionally implement `~standard.jsonSchema`. */
function fakeSchema({ jsonSchema, vendor = 'fake-json-schema', shape } = {}) {
  return {
    ...shape,
    '~standard': {
      version: 1,
      vendor,
      validate: (value) => ({ value }),
      ...(jsonSchema === undefined ? {} : { jsonSchema }),
    },
  };
}

function registryWith(value, id = 'thing') {
  const registry = new SchemaRegistry({ jsonSchema: () => value });
  registry.register(id, fakeSchema());
  return registry;
}

describe('module "schema" - strict directional JSON Schema export', () => {
  describe('real Zod v4 ~standard.jsonSchema support', () => {
    const userCreate = z.object({
      name: z.string(),
      page: z.number().int().default(1),
    });

    test('input and output diverge on a field with .default()', () => {
      const registry = new SchemaRegistry();
      registry.register('user.create', userCreate);

      const input = strict(registry, 'user.create', 'input');
      const output = strict(registry, 'user.create', 'output');

      expect(input.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(input.required).toEqual(['name']);
      expect(output.required).toEqual(['name', 'page']);
      expect(input.required).not.toEqual(output.required);
    });

    test('a recursive schema keeps `$ref: "#"` and stays JSON-safe', () => {
      const node = z.object({
        name: z.string(),
        get children() {
          return z.array(node);
        },
      });
      const registry = new SchemaRegistry();
      registry.register('node', node);

      const schema = strict(registry, 'node', 'input');

      expect(JSON.stringify(schema)).toContain('"$ref":"#"');
      expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    });

    test('returns a fresh deep copy on every call', () => {
      const registry = new SchemaRegistry();
      registry.register('user.create', userCreate);

      const first = strict(registry, 'user.create', 'input');
      first.properties.name.type = 'number';

      const second = strict(registry, 'user.create', 'input');

      expect(second).not.toBe(first);
      expect(second.properties.name.type).toBe('string');
    });

    test('validates the strict options and the registered id', () => {
      const registry = new SchemaRegistry();
      registry.register('user.create', userCreate);

      expect(() => registry.toJSONSchema('user.create', {})).toThrow(TypeError);
      expect(() => registry.toJSONSchema('user.create', { io: 'input' })).toThrow(
        /options\.target/,
      );
      expect(() =>
        registry.toJSONSchema('user.create', { io: 'sideways', target: TARGET }),
      ).toThrow(/options\.io/);
      expect(() =>
        registry.toJSONSchema('user.create', { io: 'input', target: 'draft-07' }),
      ).toThrow(/options\.target/);
      expect(() => registry.toJSONSchema('user.create', null)).toThrow(TypeError);
      expect(() => registry.toJSONSchema('user.unknown', { io: 'input', target: TARGET })).toThrow(
        /not registered/,
      );
    });
  });

  describe('converter priority and context', () => {
    test('an explicit jsonSchema converter wins over ~standard.jsonSchema', () => {
      const contexts = [];
      const registry = new SchemaRegistry({
        jsonSchema: (schema, context) => {
          contexts.push({ schema, context });
          return { type: 'string', title: context.io };
        },
      });
      registry.register('user.id', z.object({ id: z.uuid() }));

      const output = strict(registry, 'user.id', 'output');

      expect(output).toEqual({ type: 'string', title: 'output' });
      expect(contexts).toHaveLength(1);
      expect(contexts[0].context).toEqual({
        id: 'user.id',
        io: 'output',
        target: TARGET,
        vendor: 'zod',
      });
      expect(isStandardJSONSchema(contexts[0].schema)).toBe(true);
    });

    test('the converter is never used by the legacy one-argument path', () => {
      const registry = new SchemaRegistry({
        jsonSchema: () => ({ type: 'string' }),
        toJSONSchema: () => ({ type: 'legacy' }),
      });
      registry.register('user.id', z.object({ id: z.uuid() }));

      expect(registry.toJSONSchema('user.id')).toEqual({ type: 'legacy' });
    });
  });

  describe('converter failure modes', () => {
    test('a returned Promise is an explicit error, never serialized as {}', () => {
      const error = capture(() =>
        strict(registryWith(Promise.resolve({ type: 'string' })), 'thing'),
      );

      expect(error).toBeInstanceOf(JSONSchemaExportError);
      expect(error.message).toContain('thenable');
      expect(error.io).toBe('input');
      expect(error.target).toBe(TARGET);
      expect(error.id).toBe('thing');
    });

    test('a returned undefined is a root-shape error, not an empty schema', () => {
      const error = capture(() => strict(registryWith(undefined), 'thing'));

      expect(error.message).toContain('root must be a boolean or a plain object');
      expect(error.message).toContain('got undefined');
    });

    test('a thrown converter error is wrapped and preserves the original as cause', () => {
      const boom = new Error('boom');
      const registry = new SchemaRegistry({
        jsonSchema: () => {
          throw boom;
        },
      });
      registry.register('thing', fakeSchema());

      const error = capture(() => strict(registry, 'thing'));

      expect(error).toBeInstanceOf(JSONSchemaExportError);
      expect(error.message).toContain('jsonSchema converter threw');
      expect(error.cause).toBe(boom);
    });

    test('a boolean root is a valid unrestricted/impossible schema', () => {
      expect(strict(registryWith(true), 'thing')).toBe(true);
      expect(strict(registryWith(false), 'thing')).toBe(false);
    });

    const invalidRoots = [
      ['null', null],
      ['an array', []],
      ['a number', 42],
      ['a string', 'type'],
    ];

    for (const [name, value] of invalidRoots) {
      test(`rejects ${name} as the root`, () => {
        const error = capture(() => strict(registryWith(value), 'thing'));

        expect(error.message).toContain('root must be a boolean or a plain object');
      });
    }
  });

  describe('recursive JSON-safety validation', () => {
    const cyclic = (() => {
      const schema = { type: 'object' };
      schema.properties = schema;
      return schema;
    })();
    const accessor = Object.defineProperties(
      {},
      {
        type: { enumerable: true, get: () => 'object' },
      },
    );
    const classInstance = { type: 'object', default: new (class Widget {})() };

    const unsafeCases = [
      ['undefined', { type: 'object', properties: { x: undefined } }, '/properties/x'],
      ['a function', { type: 'object', fn: () => 'x' }, '/fn'],
      ['a symbol value', { const: Symbol('x') }, '/const'],
      ['a bigint', { default: 1n }, '/default'],
      ['a Date', { default: new Date(0) }, '/default'],
      ['a Map', { default: new Map() }, '/default'],
      ['a Set', { default: new Set() }, '/default'],
      ['a class instance', classInstance, '/default'],
      ['a non-finite number', { minimum: Number.POSITIVE_INFINITY }, '/minimum'],
      ['a cycle', cyclic, '/properties'],
      ['an accessor', accessor, '/type'],
    ];

    for (const [name, value, pointer] of unsafeCases) {
      test(`rejects ${name} with a JSON Pointer diagnostic`, () => {
        const error = capture(() => strict(registryWith(value), 'thing'));

        expect(error).toBeInstanceOf(JSONSchemaExportError);
        expect(error.message).toContain('not JSON-safe');
        expect(error.pointer).toBe(pointer);
        if (pointer !== undefined) {
          expect(error.message).toContain(`at ${pointer}`);
        }
      });
    }

    test('ignores non-enumerable and symbol-keyed properties (they are not part of JSON)', () => {
      const schema = Object.defineProperties(
        { type: 'object' },
        {
          hidden: { enumerable: false, value: 1 },
          [Symbol('meta')]: { enumerable: true, value: 2 },
        },
      );

      expect(strict(registryWith(schema), 'thing')).toEqual({ type: 'object' });
    });

    test('a shared (non-cyclic) sub-schema is accepted', () => {
      const shared = { type: 'string' };
      const schema = { type: 'object', properties: { a: shared, b: shared } };

      expect(strict(registryWith(schema), 'thing')).toEqual(schema);
    });
  });

  describe('dialect compatibility', () => {
    test('accepts a matching $schema, with or without a trailing #', () => {
      expect(
        strict(
          registryWith({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'string' }),
          'thing',
        ),
      ).toEqual({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'string' });
      expect(
        strict(
          registryWith({ $schema: 'http://json-schema.org/draft/2020-12/schema#', type: 'string' }),
          'thing',
        ),
      ).toMatchObject({ type: 'string' });
    });

    test('rejects a different dialect instead of rewriting it', () => {
      const error = capture(() =>
        strict(
          registryWith({ $schema: 'https://json-schema.org/draft-07/schema#', type: 'string' }),
          'thing',
        ),
      );

      expect(error.message).toContain('not compatible with target "draft-2020-12"');
      expect(error.pointer).toBe('/$schema');
    });

    test('rejects a non-string $schema', () => {
      const error = capture(() => strict(registryWith({ $schema: 1 }), 'thing'));

      expect(error.message).toContain('$schema must be a string');
    });
  });

  describe('~standard.jsonSchema failure modes', () => {
    test('a throwing standard exporter is wrapped with its direction', () => {
      const boom = new Error('nope');
      const registry = new SchemaRegistry();
      registry.register(
        'thing',
        fakeSchema({
          jsonSchema: {
            input: () => {
              throw boom;
            },
            output: () => ({}),
          },
        }),
      );

      const error = capture(() => strict(registry, 'thing', 'input'));

      expect(error.message).toContain('"~standard.jsonSchema.input" threw');
      expect(error.cause).toBe(boom);
    });

    test('an async standard exporter is rejected as non-synchronous', () => {
      const registry = new SchemaRegistry();
      registry.register(
        'thing',
        fakeSchema({
          jsonSchema: { input: async () => ({}), output: () => ({}) },
        }),
      );

      const error = capture(() => strict(registry, 'thing', 'input'));

      expect(error.message).toContain('thenable');
      expect(error.message).toContain('~standard.jsonSchema.input');
    });

    test('a schema with no JSON Schema capability names id, direction, target and vendor', () => {
      const registry = new SchemaRegistry();
      registry.register('thing', fakeSchema({ vendor: 'plain' }));

      const error = capture(() => strict(registry, 'thing', 'output'));

      expect(error).toBeInstanceOf(JSONSchemaExportError);
      expect(error.message).toContain('no directional JSON Schema export capability');
      expect(error.message).toContain('vendor "plain"');
      expect(error.id).toBe('thing');
      expect(error.io).toBe('output');
      expect(error.target).toBe(TARGET);
    });
  });

  describe('per-generation cache', () => {
    test('converts once per (id, io, target) and still returns fresh copies', () => {
      const converter = vi.fn(() => ({ type: 'string' }));
      const schema = fakeSchema();
      const cache = new Map();
      const options = { id: 'thing', io: 'input', target: TARGET, converter, cache };

      const first = exportJSONSchema(schema, options);
      const second = exportJSONSchema(schema, options);
      const output = exportJSONSchema(schema, { ...options, io: 'output' });

      expect(converter).toHaveBeenCalledTimes(2);
      expect(second).not.toBe(first);
      expect(second).toEqual(first);
      expect(first).toEqual({ type: 'string' });
      expect(output).toEqual({ type: 'string' });
    });

    test('no cache means no memoization across calls', () => {
      const converter = vi.fn(() => ({ type: 'string' }));
      const schema = fakeSchema();
      const options = { id: 'thing', io: 'input', target: TARGET, converter };

      exportJSONSchema(schema, options);
      exportJSONSchema(schema, options);

      expect(converter).toHaveBeenCalledTimes(2);
    });

    test('rejects invalid options before touching the schema', () => {
      const schema = fakeSchema();

      expect(() =>
        exportJSONSchema(schema, { id: 'thing', io: 'input', target: 'draft-07' }),
      ).toThrow(TypeError);
      expect(() =>
        exportJSONSchema(schema, { id: 'thing', io: 'sideways', target: TARGET }),
      ).toThrow(TypeError);
      expect(() => exportJSONSchema(schema, null)).toThrow(TypeError);
    });
  });

  describe('legacy path stays unchanged', () => {
    test('the legacy converter result is returned as-is by the one-argument call', () => {
      const converted = { type: 'string' };
      const registry = new SchemaRegistry({ toJSONSchema: () => converted });
      registry.register('thing', fakeSchema());

      expect(registry.toJSONSchema('thing')).toBe(converted);
    });

    test('the strict path does not fall back to the legacy converter', () => {
      const registry = new SchemaRegistry({ toJSONSchema: () => ({ type: 'legacy' }) });
      registry.register('thing', fakeSchema({ vendor: 'valibot' }));

      const error = capture(() => strict(registry, 'thing'));

      expect(error.message).toContain('no directional JSON Schema export capability');
    });

    test('the strict path does not fall back to the TypeBox vendor pass-through', () => {
      const registry = new SchemaRegistry();
      registry.register(
        'thing',
        fakeSchema({
          vendor: 'typebox',
          shape: { type: 'object', properties: { id: { type: 'string' } } },
        }),
      );

      expect(registry.toJSONSchema('thing')).toEqual({
        type: 'object',
        properties: { id: { type: 'string' } },
      });
      expect(() => strict(registry, 'thing')).toThrow(JSONSchemaExportError);
    });

    test('export() uses the legacy one-argument path for every id', () => {
      const registry = new SchemaRegistry({
        toJSONSchema: (schema) => ({ type: 'string', vendor: schema['~standard'].vendor }),
      });
      registry.register('user.id', fakeSchema({ vendor: 'a' }));
      registry.register('user.create', fakeSchema({ vendor: 'b' }));

      expect(registry.export()).toEqual({
        'user.id': { type: 'string', vendor: 'a' },
        'user.create': { type: 'string', vendor: 'b' },
      });
    });
  });
});
