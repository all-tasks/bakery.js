import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import errorBoundary, { jsonErrorHandler } from '#lib/errorBoundary';
import { HttpError } from '#lib/errors';
import runSteps from '#lib/steps';

describe('lib - function "errorBoundary"', () => {
  test('validate handler argument', () => {
    expect(() => errorBoundary(undefined)).toThrow(TypeError);
    expect(() => errorBoundary(true)).toThrow(TypeError);
  });

  test('does not call handler when later steps succeed', async () => {
    const handler = vi.fn();
    const order = [];

    await runSteps(
      [
        errorBoundary(handler),
        async function ok() {
          order.push('ok');
        },
      ],
      { order },
    );

    expect(order).toEqual(['ok']);
    expect(handler).not.toHaveBeenCalled();
  });

  test('catches errors thrown by later steps and delegates to handler', async () => {
    const error = new Error('boom');
    const handler = vi.fn();
    const context = {};

    await runSteps(
      [
        errorBoundary(handler),
        async function fail() {
          throw error;
        },
      ],
      context,
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(error, context);
  });

  test('does not swallow errors thrown by an outer step before next()', async () => {
    const steps = [
      async function outer() {
        throw new Error('outer error');
      },
      errorBoundary(vi.fn()),
    ];

    await expect(runSteps(steps, {})).rejects.toThrow('outer error');
  });
});

describe('lib - function "jsonErrorHandler"', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('maps HttpError to its own status/message/details', async () => {
    const context = { response: {} };

    await jsonErrorHandler(new HttpError(404, 'not found', { details: { id: 1 } }), context);

    expect(context.response.status).toBe(404);
    expect(context.response.body).toEqual({ error: 'not found', details: { id: 1 } });
  });

  test('hides non-exposed HttpError message', async () => {
    const context = { response: {} };

    await jsonErrorHandler(new HttpError(500, 'db connection string leaked'), context);

    expect(context.response.status).toBe(500);
    expect(context.response.body).toEqual({ error: 'Internal Server Error' });
  });

  test('maps unknown errors to an opaque 500', async () => {
    const context = { response: {} };

    await jsonErrorHandler(new Error('anything'), context);

    expect(context.response.status).toBe(500);
    expect(context.response.body).toEqual({ error: 'Internal Server Error' });
  });

  test('withholds details of a non-exposed HttpError', async () => {
    const context = { response: {} };

    await jsonErrorHandler(
      new HttpError(500, 'db connection string leaked', {
        details: { dsn: 'postgres://user:pass@host' },
      }),
      context,
    );

    expect(context.response.status).toBe(500);
    expect(context.response.body).toEqual({ error: 'Internal Server Error' });
  });
});
