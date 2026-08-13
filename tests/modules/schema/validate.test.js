import { describe, expect, test, vi } from 'vitest';

import { createContext } from '#lib/context';
import { HttpError } from '#lib/errors';
import runSteps from '#lib/steps';
import { SchemaRegistry, validate } from '#modules/schema';

import { formatPath } from '../../../modules/schema/validate.ts';
import {
  asyncFailureSchema,
  asyncSuccessSchema,
  objectPathFailureSchema,
  syncFailureSchema,
  syncSuccessSchema,
} from './schema.fixture.js';

function createRegistry(entries = {}) {
  const registry = new SchemaRegistry();
  registry.registerAll(entries);
  return registry;
}

function createRequestStub({ params, query, body } = {}) {
  const bodyFn = vi.fn(async () => body);
  return {
    params,
    query,
    body: bodyFn,
  };
}

describe('module "schema" - function "validate"', () => {
  describe('factory', () => {
    test('throws TypeError immediately when registry is missing or not a SchemaRegistry', () => {
      expect(() => validate({})).toThrow(TypeError);
      expect(() => validate({ registry: {} })).toThrow(TypeError);
      expect(() => validate({ registry: undefined })).toThrow(TypeError);
      expect(() => validate({ registry: new SchemaRegistry() })).not.toThrow();
    });
  });

  describe('no schema declared', () => {
    test('calls next() when context.route is undefined', async () => {
      const step = validate({ registry: createRegistry() });
      const order = [];

      await runSteps(
        [
          step,
          async function after() {
            order.push('after');
          },
        ],
        { route: undefined, request: createRequestStub() },
      );

      expect(order).toEqual(['after']);
    });

    test('calls next() when meta.schema is undefined', async () => {
      const step = validate({ registry: createRegistry() });
      const order = [];

      await runSteps(
        [
          step,
          async function after() {
            order.push('after');
          },
        ],
        {
          route: { method: 'GET', path: '/x', meta: {} },
          request: createRequestStub(),
        },
      );

      expect(order).toEqual(['after']);
    });

    test('calls next() when meta.schema is an object with none of params/query/body set', async () => {
      const step = validate({ registry: createRegistry() });
      const order = [];

      await runSteps(
        [
          step,
          async function after() {
            order.push('after');
          },
        ],
        {
          route: { method: 'GET', path: '/x', meta: { schema: {} } },
          request: createRequestStub(),
        },
      );

      expect(order).toEqual(['after']);
    });

    test('missing request.params falls back to {} when a params schema is declared', async () => {
      const registry = createRegistry({ 'user.id': syncSuccessSchema({ id: 'ok' }) });
      const step = validate({ registry });
      const order = [];

      await runSteps(
        [
          step,
          async function after() {
            order.push('after');
          },
        ],
        {
          route: { method: 'GET', path: '/users', meta: { schema: { params: 'user.id' } } },
          request: createRequestStub(), // params is undefined
          provide(name, initial) {
            this[name] = initial;
            return { update() {}, replace() {}, seal() {} };
          },
        },
      );

      expect(order).toEqual(['after']);
    });
  });

  describe('invalid meta.schema shape', () => {
    async function fail(route) {
      const step = validate({ registry: createRegistry() });
      return runSteps([step], { route, request: createRequestStub() }).catch((e) => e);
    }

    test('meta.schema as a bare string names method, path, and "meta.schema"', async () => {
      const error = await fail({ method: 'POST', path: '/users', meta: { schema: 'user.create' } });

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(HttpError);
      expect(error.message).toContain('POST');
      expect(error.message).toContain('/users');
      expect(error.message).toContain('meta.schema');
    });

    test('meta.schema.body as an inline object names method, path, and "meta.schema.body"', async () => {
      const error = await fail({
        method: 'POST',
        path: '/users',
        meta: { schema: { body: { inline: true } } },
      });

      expect(error.message).toContain('POST');
      expect(error.message).toContain('/users');
      expect(error.message).toContain('meta.schema.body');
    });

    test('meta.schema.body as a number also names "meta.schema.body"', async () => {
      const error = await fail({ method: 'POST', path: '/users', meta: { schema: { body: 42 } } });

      expect(error.message).toContain('meta.schema.body');
    });

    test('meta.schema as null or an array is also rejected', async () => {
      const nullError = await fail({ method: 'GET', path: '/x', meta: { schema: null } });
      expect(nullError.message).toContain('meta.schema');

      const arrayError = await fail({ method: 'GET', path: '/x', meta: { schema: [] } });
      expect(arrayError.message).toContain('meta.schema');
    });

    test('meta.schema.body as null is rejected', async () => {
      const error = await fail({
        method: 'POST',
        path: '/users',
        meta: { schema: { body: null } },
      });
      expect(error.message).toContain('meta.schema.body');
    });
  });

  describe('params + query validation', () => {
    test('single-source failure throws HttpError(400) with formatted issues', async () => {
      const registry = createRegistry({ 'user.id': syncFailureSchema('bad id', ['id']) });
      const step = validate({ registry });

      const error = await runSteps([step], {
        route: { method: 'GET', path: '/users/:id', meta: { schema: { params: 'user.id' } } },
        request: createRequestStub({ params: { id: 'x' } }),
      }).catch((e) => e);

      expect(error).toBeInstanceOf(HttpError);
      expect(error.status).toBe(400);
      expect(error.message).toBe('Validation Failed');
      expect(error.details).toEqual({
        issues: [{ source: 'params', path: 'id', message: 'bad id' }],
      });
    });

    test('collects issues from BOTH params and query when both fail (not fail-fast)', async () => {
      const registry = createRegistry({
        'user.id': syncFailureSchema('bad id', ['id']),
        'list.query': syncFailureSchema('bad query', ['page']),
      });
      const step = validate({ registry });

      const error = await runSteps([step], {
        route: {
          method: 'GET',
          path: '/users/:id',
          meta: { schema: { params: 'user.id', query: 'list.query' } },
        },
        request: createRequestStub({ params: { id: 'x' }, query: { page: 'x' } }),
      }).catch((e) => e);

      expect(error).toBeInstanceOf(HttpError);
      expect(error.details.issues).toEqual(
        expect.arrayContaining([
          { source: 'params', path: 'id', message: 'bad id' },
          { source: 'query', path: 'page', message: 'bad query' },
        ]),
      );
      expect(error.details.issues).toHaveLength(2);
    });

    test('calls next() and passes through on success', async () => {
      const registry = createRegistry({ 'user.id': syncSuccessSchema({ id: 'ok' }) });
      const step = validate({ registry });
      const order = [];

      await runSteps(
        [
          step,
          async function after() {
            order.push('after');
          },
        ],
        {
          route: { method: 'GET', path: '/users/:id', meta: { schema: { params: 'user.id' } } },
          request: createRequestStub({ params: { id: 'x' } }),
          provide(name, initial) {
            this[name] = initial;
            return { update() {}, replace() {}, seal() {} };
          },
        },
      );

      expect(order).toEqual(['after']);
    });
  });

  describe('body validation', () => {
    test('does not call request.body() when body schema is not declared', async () => {
      const registry = createRegistry({ 'user.id': syncSuccessSchema({ id: 'ok' }) });
      const step = validate({ registry });
      const request = createRequestStub({ params: { id: 'x' } });

      await runSteps([step], {
        route: { method: 'GET', path: '/users/:id', meta: { schema: { params: 'user.id' } } },
        request,
        provide(name, initial) {
          this[name] = initial;
          return { update() {}, replace() {}, seal() {} };
        },
      });

      expect(request.body).not.toHaveBeenCalled();
    });

    test('awaits an async schema and produces the same result shape as a sync one', async () => {
      const registry = createRegistry({ 'user.create': asyncSuccessSchema({ name: 'ok' }) });
      const step = validate({ registry });
      let provided;

      await runSteps([step], {
        route: { method: 'POST', path: '/users', meta: { schema: { body: 'user.create' } } },
        request: createRequestStub({ body: { name: 'raw' } }),
        provide(_name, initial) {
          provided = initial;
          return { update() {}, replace() {}, seal() {} };
        },
      });

      expect(provided.body).toEqual({ name: 'ok' });
    });

    test('async failure produces the same HttpError shape as sync failure', async () => {
      const registry = createRegistry({ 'user.create': asyncFailureSchema('bad body', ['name']) });
      const step = validate({ registry });

      const error = await runSteps([step], {
        route: { method: 'POST', path: '/users', meta: { schema: { body: 'user.create' } } },
        request: createRequestStub({ body: { name: '' } }),
      }).catch((e) => e);

      expect(error).toBeInstanceOf(HttpError);
      expect(error.details).toEqual({
        issues: [{ source: 'body', path: 'name', message: 'bad body' }],
      });
    });
  });

  describe('formatPath', () => {
    test('handles bare PropertyKey segments and object { key } segments identically', () => {
      expect(formatPath(['a', 'b'])).toBe('a.b');
      expect(formatPath([{ key: 'a' }, { key: 'b' }])).toBe('a.b');
      expect(formatPath(['a', { key: 'b' }])).toBe('a.b');
    });

    test('array indices land in the path', () => {
      expect(formatPath(['items', 0, 'name'])).toBe('items.0.name');
    });

    test('empty/missing path formats to an empty string', () => {
      expect(formatPath()).toBe('');
      expect(formatPath([])).toBe('');
    });

    test('symbol segments do not throw and produce a JSON-serializable string', () => {
      const sym = Symbol('x');
      const result = formatPath([sym]);
      expect(() => JSON.stringify({ path: result })).not.toThrow();
      expect(result).toBe('Symbol(x)');
    });
  });

  describe('context.valid (T9)', () => {
    test('coerced values are readable on context.valid, not the raw request', async () => {
      const registry = createRegistry({ 'list.query': syncSuccessSchema({ page: 1 }) });
      const step = validate({ registry });

      const context = createContext(new Request('http://localhost/users?page=1'));
      context.route = { method: 'GET', path: '/users', meta: { schema: { query: 'list.query' } } };

      await runSteps([step], context);

      expect(context.valid.query.page).toBe(1);
      expect(typeof context.valid.query.page).toBe('number');
      // The raw, pre-validation query is untouched - coercion only shows up via context.valid.
      expect(context.request.query.page).toBe('1');
    });

    test('context.valid cannot be reassigned', async () => {
      const registry = createRegistry({ 'list.query': syncSuccessSchema({ page: 1 }) });
      const step = validate({ registry });

      const context = createContext(new Request('http://localhost/users?page=1'));
      context.route = { method: 'GET', path: '/users', meta: { schema: { query: 'list.query' } } };

      await runSteps([step], context);

      expect(() => {
        context.valid = { query: {} };
      }).toThrow();
    });

    test('running validate() twice on the same context throws "already taken", not silently ignored', async () => {
      const registry = createRegistry({ 'list.query': syncSuccessSchema({ page: 1 }) });
      const step = validate({ registry });

      const context = createContext(new Request('http://localhost/users?page=1'));
      context.route = { method: 'GET', path: '/users', meta: { schema: { query: 'list.query' } } };

      await expect(runSteps([step, step], context)).rejects.toThrow(
        'namespace "valid" is already taken',
      );
    });
  });

  test('object-{key} path segment issue uses the same formatting as bare segments', async () => {
    const registry = createRegistry({ 'user.id': objectPathFailureSchema('bad', 'id') });
    const step = validate({ registry });

    const error = await runSteps([step], {
      route: { method: 'GET', path: '/users/:id', meta: { schema: { params: 'user.id' } } },
      request: createRequestStub({ params: { id: 'x' } }),
    }).catch((e) => e);

    expect(error.details.issues[0].path).toBe('id');
  });
});
