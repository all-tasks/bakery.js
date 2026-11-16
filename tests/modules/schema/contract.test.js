import { describe, expect, test } from 'vitest';

import { readContract } from '../../../modules/schema/contract.ts';

function route(meta, method = 'GET', path = '/users') {
  return { method, path, meta };
}

function readOrFail(meta) {
  try {
    readContract(route(meta));
  } catch (error) {
    return error;
  }
  throw new Error('expected readContract() to throw');
}

describe('module "schema" - function "readContract"', () => {
  test('returns undefined when there is no route, no meta, or no contract namespace', () => {
    expect(readContract(undefined)).toBeUndefined();
    expect(readContract({ method: 'GET', path: '/x' })).toBeUndefined();
    expect(readContract(route({ id: 'x', openapi: { hidden: true } }))).toBeUndefined();
  });

  test('normalizes request params/query and defaults an absent body.required to omitted', () => {
    const contract = readContract(
      route({
        request: {
          params: 'user.id',
          query: 'list.query',
          body: { content: { 'application/json': { schema: 'user.create' } } },
        },
      }),
    );

    expect(contract).toEqual({
      request: {
        params: 'user.id',
        query: 'list.query',
        body: { content: { 'application/json': { schema: 'user.create' } } },
      },
      responses: {},
    });
    expect(Object.hasOwn(contract.request.body, 'required')).toBe(false);
  });

  test('normalizes required: true on a request body', () => {
    const contract = readContract(
      route({
        request: {
          body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
        },
      }),
    );

    expect(contract.request.body.required).toBe(true);
  });

  test('normalizes response entries with and without content', () => {
    const contract = readContract(
      route({
        responses: {
          200: {
            description: 'Ok',
            content: {
              'application/json': { schema: 'user.view' },
              'text/plain': {},
            },
          },
          204: { description: 'No Content' },
          default: { description: 'Fallback' },
        },
      }),
    );

    expect(contract).toEqual({
      responses: {
        200: {
          description: 'Ok',
          content: { 'application/json': { schema: 'user.view' }, 'text/plain': {} },
        },
        204: { description: 'No Content' },
        default: { description: 'Fallback' },
      },
    });
  });

  test('rejects the removed meta.schema with an explicit migration message', () => {
    const error = readOrFail({ schema: { body: 'user.create' } });

    expect(error.message).toContain('invalid meta.schema on route GET /users');
    expect(error.message).toContain('meta.schema is no longer supported');
    expect(error.message).toContain('meta.request');
    expect(error.message).toContain('meta.responses');
  });

  test('rejects a non-object meta / request / responses', () => {
    expect(() => readContract({ method: 'GET', path: '/x', meta: null })).toThrow(
      'invalid meta on route GET /x',
    );
    expect(readOrFail({ request: [] }).message).toContain(
      'invalid meta.request on route GET /users',
    );
    expect(readOrFail({ request: 'user.id' }).message).toContain('invalid meta.request');
    expect(readOrFail({ responses: [] }).message).toContain('invalid meta.responses');
  });

  test('rejects unknown request keys and slots', () => {
    expect(readOrFail({ request: { headers: 'x' } }).message).toContain('unknown key "headers"');
    expect(readOrFail({ request: { params: 42 } }).message).toContain(
      'invalid meta.request.params',
    );
    expect(readOrFail({ request: { query: 'list query' } }).message).toContain(
      'invalid meta.request.query',
    );
    expect(readOrFail({ request: { body: null } }).message).toContain('invalid meta.request.body');
  });

  test('rejects a malformed request body contract', () => {
    expect(readOrFail({ request: { body: { content: {} } } }).message).toContain(
      'must declare at least one media type',
    );
    expect(readOrFail({ request: { body: {} } }).message).toContain('"content" is required');
    expect(readOrFail({ request: { body: { content: 'json' } } }).message).toContain(
      'invalid meta.request.body.content',
    );
    expect(readOrFail({ request: { body: { unknown: 1, content: {} } } }).message).toContain(
      'unknown key "unknown"',
    );
    expect(
      readOrFail({ request: { body: { content: { 'text/plain': { schema: 'x' } } } } }).message,
    ).toContain('media type "text/plain" is not supported');
    expect(
      readOrFail({ request: { body: { content: { 'application/json': { schema: 1 } } } } }).message,
    ).toContain('meta.request.body.content["application/json"].schema');
    expect(
      readOrFail({ request: { body: { content: { 'application/json': {} } } } }).message,
    ).toContain('meta.request.body.content["application/json"].schema');
    expect(
      readOrFail({
        request: { body: { required: 'yes', content: { 'application/json': { schema: 'x' } } } },
      }).message,
    ).toContain('invalid meta.request.body.required');
  });

  test('rejects malformed response contracts', () => {
    expect(readOrFail({ responses: {} }).message).toContain('must declare at least one status');
    expect(readOrFail({ responses: { '2XX': { description: 'x' } } }).message).toContain(
      'is not a status code',
    );
    expect(readOrFail({ responses: { 200: null } }).message).toContain(
      'invalid meta.responses["200"]',
    );
    expect(readOrFail({ responses: { 200: { description: '' } } }).message).toContain(
      'meta.responses["200"].description',
    );
    expect(readOrFail({ responses: { 200: { description: 'x', unknown: 1 } } }).message).toContain(
      'unknown key "unknown"',
    );
    expect(readOrFail({ responses: { 200: { description: 'x', content: {} } } }).message).toContain(
      'must declare at least one media type',
    );
    expect(
      readOrFail({ responses: { 200: { description: 'x', content: { '': { schema: 'y' } } } } })
        .message,
    ).toContain('media type must be a non-empty string');
    expect(
      readOrFail({ responses: { 200: { description: 'x', content: { 'application/json': 1 } } } })
        .message,
    ).toContain('invalid meta.responses["200"].content["application/json"]');
    expect(
      readOrFail({
        responses: { 200: { description: 'x', content: { 'application/json': { schema: 1 } } } },
      }).message,
    ).toContain('meta.responses["200"].content["application/json"].schema');
  });
});
