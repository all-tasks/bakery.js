// Constructor option validation for the Permission facade (P1-6 split). Kept as a free function so
// the facade file stays close to the size target and the validation contract can be read on its own.

import Data from '#modules/data';

import type { PermissionOptions } from './types.js';
import { assertIntegerInRange, assertNonEmptyString, assertPlainObject } from './validate.js';

export function assertPermissionOptions(options: unknown): asserts options is PermissionOptions {
  if (!options || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const candidate = options as Partial<PermissionOptions>;
  if (!(candidate.data instanceof Data)) {
    throw new TypeError('options.data must be a Data instance');
  }
  if (candidate.now !== undefined && typeof candidate.now !== 'function') {
    throw new TypeError('options.now must be a function');
  }
  if (candidate.cacheTtl !== undefined) {
    assertIntegerInRange(candidate.cacheTtl, 'options.cacheTtl', 1000, 5000);
  }
  if (candidate.maxResolvedEntries !== undefined) {
    if (!Number.isInteger(candidate.maxResolvedEntries) || candidate.maxResolvedEntries < 1) {
      throw new TypeError('options.maxResolvedEntries must be a positive integer');
    }
  }
  if (candidate.catalogWarnWindowMs !== undefined) {
    if (!Number.isInteger(candidate.catalogWarnWindowMs) || candidate.catalogWarnWindowMs < 0) {
      throw new TypeError('options.catalogWarnWindowMs must be a non-negative integer');
    }
  }
  if (candidate.database !== undefined)
    assertNonEmptyString(candidate.database, 'options.database');
  if (candidate.actor !== undefined) {
    assertPlainObject(candidate.actor, 'options.actor');
    assertNonEmptyString(candidate.actor.kind, 'options.actor.kind');
    assertNonEmptyString(candidate.actor.id, 'options.actor.id');
  }
}
