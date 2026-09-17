import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HttpError } from '#lib/errors';
import { createFetchHandler } from '#lib/fetchHandler';

describe('lib - function "createFetchHandler"', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('runs steps and returns the built response', async () => {
    const handler = createFetchHandler(
      [
        async function ok(context) {
          context.response.body = 'ok';
        },
      ],
      {},
    );

    const response = await handler(new Request('http://localhost/'));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
  });

  test('returns a bare 500 when a step throws and no onError is configured', async () => {
    const handler = createFetchHandler(
      [
        async function fail() {
          throw new Error('boom');
        },
      ],
      {},
    );

    const response = await handler(new Request('http://localhost/'));

    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith(expect.any(Error));
  });

  test('delegates to onError when a step throws, using its returned Response', async () => {
    const onError = vi.fn((error, req) => {
      expect(error).toBeInstanceOf(HttpError);
      expect(req).toBeInstanceOf(Request);
      return new Response('teapot', { status: 418 });
    });

    const handler = createFetchHandler(
      [
        async function fail() {
          throw new HttpError(418, 'teapot');
        },
      ],
      { onError },
    );

    const response = await handler(new Request('http://localhost/'));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(418);
    expect(await response.text()).toBe('teapot');
  });

  test('passes the pipeline context to onError, keeping state written by earlier steps', async () => {
    const onError = vi.fn(() => new Response('handled', { status: 503 }));

    const handler = createFetchHandler(
      [
        async function tagRequest(context) {
          context.response.headers.set('x-trace', 'abc');
          await context.steps.next();
        },
        async function fail() {
          throw new Error('boom');
        },
      ],
      { onError },
    );

    const response = await handler(new Request('http://localhost/'));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);

    const context = onError.mock.calls[0][2];

    expect(context).toBeDefined();
    expect(context.requestId).toBeTypeOf('string');
    expect(context.response.headers.get('x-trace')).toBe('abc');
  });

  test('falls back to bare 500 when onError returns undefined', async () => {
    const handler = createFetchHandler(
      [
        async function fail() {
          throw new Error('boom');
        },
      ],
      { onError: () => undefined },
    );

    const response = await handler(new Request('http://localhost/'));

    expect(response.status).toBe(500);
  });
});
