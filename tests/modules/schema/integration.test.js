// cspell:ignore craete - deliberately misspelled below, as an example typo.
import { describe, expect, test, vi } from 'vitest';

import { createContext } from '#lib/context';
import errorBoundary, { jsonErrorHandler } from '#lib/errorBoundary';
import { HttpError } from '#lib/errors';
import runSteps from '#lib/steps';
import { Router } from '#modules/router';
import { SchemaRegistry, validate } from '#modules/schema';

import { syncFailureSchema, syncSuccessSchema } from './schema.fixture.js';

function jsonBody(id, required = false) {
  return { body: { required, content: { 'application/json': { schema: id } } } };
}

// End-to-end: errorBoundary -> router.routing() -> validate() -> route handler, exercising the
// exact composition an application would use (this is the same createContext + runSteps pair
// `Bakery`'s fetch handler runs). Also exercises the V0813 discipline: `expose x details` must be
// checked as a combination, with `toEqual` asserting the WHOLE response body (not
// `toMatchObject`), so an accidental extra key goes red.
describe('module "schema" - end to end', () => {
  function buildApp() {
    const registry = new SchemaRegistry();
    registry.register('user.create', syncFailureSchema('Invalid email', ['email']));
    registry.register('user.ok', syncSuccessSchema({ name: 'ok' }));

    const router = new Router();
    router.addGlobalSteps(validate({ registry }));

    router
      .POST('/users', async function createUser(context) {
        context.response.status = 201;
        context.response.body = { created: true };
        return context.steps.next();
      })
      .updateMeta({ request: jsonBody('user.create') });

    router
      .POST('/ok-users', async function createOkUser(context) {
        context.response.status = 201;
        context.response.body = { created: true, valid: context.valid.body };
        return context.steps.next();
      })
      .updateMeta({ request: jsonBody('user.ok') });

    router
      .POST('/typed-users', async function createTypedUser(context) {
        context.response.status = 201;
        context.response.body = { created: context.valid.body };
        return context.steps.next();
      })
      .updateMeta({
        request: jsonBody('user.ok', true),
        responses: {
          201: {
            description: 'Created',
            content: { 'application/json': { schema: 'user.ok' } },
          },
        },
      });

    router
      .POST('/broken', async function neverRuns(context) {
        context.response.status = 201;
        return context.steps.next();
      })
      .updateMeta({ request: jsonBody('user.craete') }); // typo'd, unregistered id

    router
      .POST('/legacy', async function neverRuns(context) {
        context.response.status = 201;
        return context.steps.next();
      })
      .updateMeta({ schema: { body: 'user.ok' } }); // removed shape: must fail loudly

    router.GET('/boom', async function boom() {
      throw new HttpError(500, 'db connection string leaked', { details: { dsn: 'secret' } });
    });

    return router;
  }

  async function send(router, req) {
    const context = createContext(req);
    await runSteps([errorBoundary(jsonErrorHandler), router.routing()], context);
    return context;
  }

  test('valid request passes through to the handler, coerced value available on context.valid', async () => {
    const router = buildApp();
    const context = await send(
      router,
      new Request('http://localhost/ok-users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'raw' }),
      }),
    );

    expect(context.response.status).toBe(201);
    expect(context.response.body).toEqual({ created: true, valid: { name: 'ok' } });
  });

  test('validation failure -> HttpError(400), body is exactly { error, details: { issues } }', async () => {
    const router = buildApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = await send(
      router,
      new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email' }),
      }),
    );

    expect(context.response.status).toBe(400);
    expect(context.response.body).toEqual({
      error: 'Validation Failed',
      details: { issues: [{ source: 'body', path: 'email', message: 'Invalid email' }] },
    });

    vi.restoreAllMocks();
  });

  test('a declared required body that is missing -> 400 with a root body issue', async () => {
    const router = buildApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = await send(
      router,
      new Request('http://localhost/typed-users', { method: 'POST' }),
    );

    expect(context.response.status).toBe(400);
    expect(context.response.body).toEqual({
      error: 'Validation Failed',
      details: {
        issues: [{ source: 'body', path: '', message: 'request body is required' }],
      },
    });

    vi.restoreAllMocks();
  });

  test('a declared body against a non-JSON Content-Type -> 415, never 400', async () => {
    const router = buildApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = await send(
      router,
      new Request('http://localhost/typed-users', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'Ada',
      }),
    );

    expect(context.response.status).toBe(415);
    expect(context.response.body).toEqual({
      error: 'Unsupported Media Type',
      details: { expected: ['application/json'], received: 'text/plain' },
    });

    vi.restoreAllMocks();
  });

  test('HttpError(500, ..., { details }) never leaks message or details', async () => {
    const router = buildApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = await send(router, new Request('http://localhost/boom'));

    expect(context.response.status).toBe(500);
    expect(context.response.body).toEqual({ error: 'Internal Server Error' });

    vi.restoreAllMocks();
  });

  test('unknown schema id -> opaque 500, response body does not mention the id', async () => {
    const router = buildApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = await send(
      router,
      new Request('http://localhost/broken', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );

    expect(context.response.status).toBe(500);
    expect(context.response.body).toEqual({ error: 'Internal Server Error' });
    expect(JSON.stringify(context.response.body)).not.toContain('user.craete');

    vi.restoreAllMocks();
  });

  test('legacy meta.schema on a routed request -> opaque 500 (migration guard is loud)', async () => {
    const router = buildApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = await send(
      router,
      new Request('http://localhost/legacy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      }),
    );

    expect(context.response.status).toBe(500);
    expect(context.response.body).toEqual({ error: 'Internal Server Error' });

    vi.restoreAllMocks();
  });
});
