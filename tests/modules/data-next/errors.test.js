// Behavior contract for modules/data-next/errors.ts's `DataError` and its retry classification.
//
// Framework: bun:test (not vitest, see vitest.config.js's `test.exclude`) - run with
//   bun test tests/modules/data-next/errors.test.js

import { describe, expect, test } from 'bun:test';
import {
  classifyDataErrorCode,
  DataError,
  RETRYABLE_DATA_ERROR_CODES,
} from '../../../modules/data-next/errors.js';

const ALL_CODES = [
  'busy',
  'not_connected',
  'invalid_data',
  'not_found',
  'conflict',
  'unique_violation',
  'schema_drift',
  'unsupported',
];

describe('DataError - identity', () => {
  test('is an instanceof both DataError and Error', () => {
    const error = new DataError('busy', 'try again later');
    expect(error).toBeInstanceOf(DataError);
    expect(error).toBeInstanceOf(Error);
  });

  test('name is "DataError" and message is preserved', () => {
    const error = new DataError('not_found', 'missing row');
    expect(error.name).toBe('DataError');
    expect(error.message).toBe('missing row');
  });

  test.each(ALL_CODES)('accepts and exposes code "%s"', (code) => {
    const error = new DataError(code, 'message');
    expect(error.code).toBe(code);
  });
});

describe('DataError - code is not writable', () => {
  test('reassigning code throws under module (strict-mode) semantics', () => {
    const error = new DataError('not_found', 'missing row');
    expect(() => {
      error.code = 'busy';
    }).toThrow(TypeError);
    expect(error.code).toBe('not_found');
  });

  test('code is enumerable but not configurable', () => {
    const error = new DataError('conflict', 'row changed');
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    expect(descriptor.writable).toBe(false);
    expect(descriptor.configurable).toBe(false);
    expect(descriptor.enumerable).toBe(true);
  });
});

describe('DataError - cause', () => {
  test('cause is passed through when provided', () => {
    const cause = new Error('root cause');
    const error = new DataError('invalid_data', 'bad payload', { cause });
    expect(error.cause).toBe(cause);
  });

  test('cause is left unset when not provided', () => {
    const error = new DataError('conflict', 'row changed');
    expect(error.cause).toBeUndefined();
  });
});

describe('classifyDataErrorCode', () => {
  test('classifies "busy" as retryable', () => {
    expect(classifyDataErrorCode('busy')).toBe('retry');
  });

  test.each(ALL_CODES.filter((code) => code !== 'busy'))(
    'classifies "%s" as needing a fix, not a retry',
    (code) => {
      expect(classifyDataErrorCode(code)).toBe('needs_fix');
    },
  );
});

describe('RETRYABLE_DATA_ERROR_CODES', () => {
  test('contains exactly "busy"', () => {
    expect([...RETRYABLE_DATA_ERROR_CODES]).toEqual(['busy']);
  });

  test('agrees with classifyDataErrorCode for every known code', () => {
    for (const code of ALL_CODES) {
      expect(RETRYABLE_DATA_ERROR_CODES.has(code)).toBe(classifyDataErrorCode(code) === 'retry');
    }
  });
});
