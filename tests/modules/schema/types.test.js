import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { isStandardJSONSchema, isStandardSchema } from '../../../modules/schema/types.ts';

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

describe('module "schema" - function "isStandardJSONSchema"', () => {
  test('returns true for a real Zod v4 schema (implements the protocol)', () => {
    expect(isStandardJSONSchema(z.object({ id: z.uuid() }))).toBe(true);
    expect(isStandardJSONSchema(z.string())).toBe(true);
  });

  test('returns true for a minimal hand-written converter', () => {
    const schema = {
      '~standard': {
        version: 1,
        vendor: 'fake',
        validate: (value) => ({ value }),
        jsonSchema: { input: () => ({}), output: () => ({}) },
      },
    };

    expect(isStandardJSONSchema(schema)).toBe(true);
  });

  test('returns false for a Standard Schema that only implements validation', () => {
    expect(isStandardJSONSchema(syncSuccessSchema())).toBe(false);
    expect(isStandardJSONSchema(typeBoxLikeSchema())).toBe(false);
  });

  test('returns false when jsonSchema is missing, malformed, or incomplete', () => {
    const base = {
      '~standard': { version: 1, vendor: 'fake', validate: (value) => ({ value }) },
    };

    expect(isStandardJSONSchema(base)).toBe(false);
    expect(
      isStandardJSONSchema({
        '~standard': { ...base['~standard'], jsonSchema: null },
      }),
    ).toBe(false);
    expect(
      isStandardJSONSchema({
        '~standard': { ...base['~standard'], jsonSchema: { input: 'nope', output: () => ({}) } },
      }),
    ).toBe(false);
    expect(
      isStandardJSONSchema({
        '~standard': { ...base['~standard'], jsonSchema: { input: () => ({}), output: undefined } },
      }),
    ).toBe(false);
  });

  test('returns false for non-objects', () => {
    expect(isStandardJSONSchema(undefined)).toBe(false);
    expect(isStandardJSONSchema(null)).toBe(false);
    expect(isStandardJSONSchema([])).toBe(false);
    expect(isStandardJSONSchema('schema')).toBe(false);
  });
});
