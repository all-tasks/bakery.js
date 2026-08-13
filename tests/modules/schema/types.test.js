import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { isStandardSchema } from '../../../modules/schema/types.ts';

import { syncSuccessSchema, typeBoxLikeSchema } from './schema.fixture.js';

describe('module "schema" - function "isStandardSchema"', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('returns true for a schema that satisfies the Standard Schema v1 shape', () => {
    expect(isStandardSchema(syncSuccessSchema())).toBe(true);
    expect(isStandardSchema(typeBoxLikeSchema())).toBe(true);
    expect(console.warn).not.toBeCalled();
  });

  test('returns false when "~standard" is missing', () => {
    expect(isStandardSchema({})).toBe(false);
    expect(isStandardSchema(undefined)).toBe(false);
    expect(isStandardSchema(null)).toBe(false);
  });

  test('returns false for null and arrays', () => {
    expect(isStandardSchema(null)).toBe(false);
    expect(isStandardSchema([])).toBe(false);
    expect(isStandardSchema(['~standard'])).toBe(false);
  });

  test('returns false when "~standard.validate" is not a function', () => {
    expect(
      isStandardSchema({ '~standard': { version: 1, vendor: 'x', validate: undefined } }),
    ).toBe(false);
    expect(isStandardSchema({ '~standard': { version: 1, vendor: 'x', validate: 'nope' } })).toBe(
      false,
    );
  });

  test('warns but still returns true when "~standard.version" is not 1', () => {
    const schema = {
      '~standard': { version: 2, vendor: 'future-lib', validate: () => ({ value: 1 }) },
    };

    expect(isStandardSchema(schema)).toBe(true);
    expect(console.warn).toBeCalled();
  });
});
