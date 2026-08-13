import { describe, expect, test } from 'vitest';

import { HttpError } from '#lib/errors';

describe('lib - class "HttpError"', () => {
  test('validate status', () => {
    expect(() => new HttpError(200.5)).toThrow(TypeError);
    expect(() => new HttpError(99)).toThrow(TypeError);
    expect(() => new HttpError(600)).toThrow(TypeError);
  });

  test('defaults message from status', () => {
    const error = new HttpError(404);
    expect(error.message).toBe('HTTP Error 404');
    expect(error.status).toBe(404);
    expect(error.name).toBe('HttpError');
    expect(error).toBeInstanceOf(Error);
  });

  test('expose defaults to status < 500', () => {
    expect(new HttpError(404).expose).toBe(true);
    expect(new HttpError(500).expose).toBe(false);
    expect(new HttpError(500, 'boom', { expose: true }).expose).toBe(true);
  });

  test('carries custom message and details', () => {
    const error = new HttpError(422, 'invalid input', { details: { field: 'email' } });
    expect(error.message).toBe('invalid input');
    expect(error.details).toEqual({ field: 'email' });
  });
});
