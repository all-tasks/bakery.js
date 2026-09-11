// DataError handling boundary (P1-2). Two distinct responsibilities live here, deliberately in a
// separate module so core authorization code never has to decide HTTP semantics itself:
//
//  1. `withBoundedRetry` - a *bounded* retry policy for the two channel-one codes that are safe to
//     retry (an optimistic-lock revision mismatch and a unique-index collision caused by a
//     concurrent insert). Every other code propagates untouched, and an exhausted retry budget
//     rethrows the last DataError **with its code intact** rather than collapsing into a generic
//     `Error` - the previous behavior lost the code and made `busy` indistinguishable from a
//     revision conflict.
//  2. `toHttpError` - the reusable HTTP mapping boundary for Phase 3b. It gives every known
//     DataError code a deterministic status, keeps `busy` (another writer holds the database lock)
//     as a retryable 503 rather than a 409 conflict, and maps anything unrecognized to an
//     information-free 500.

import { HttpError } from '#lib/errors';
import type { DataErrorCode } from '#modules/data';
import { DataError } from '#modules/data';

/** Deterministic status per channel-one code. `busy` is 503 (retry later), never 409: a lock
 *  contention says nothing about the caller's revision being stale. */
const STATUS_BY_CODE: Readonly<Record<DataErrorCode, number>> = {
  unique_violation: 409,
  conflict: 409,
  not_found: 404,
  invalid_data: 422,
  not_connected: 503,
  unsupported: 501,
  schema_drift: 500,
  busy: 503,
};

const RETRYABLE_CODES: ReadonlySet<string> = new Set(['unique_violation', 'conflict']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRetryableDataError(error: unknown): error is DataError {
  return error instanceof DataError && RETRYABLE_CODES.has(error.code);
}

/**
 * Runs `fn`, retrying only retryable DataErrors, at most `attempts` times. The rethrown error is
 * the original DataError instance, so `error.code` survives exhaustion.
 */
export async function withBoundedRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  delayMs = 0,
): Promise<T> {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new TypeError('attempts must be a positive integer');
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isRetryableDataError(error)) throw error;
      lastError = error;
      if (delayMs > 0) await sleep(delayMs);
    }
  }
  throw lastError;
}

/** Maps any thrown value onto an HttpError without leaking store internals for unknown failures. */
export function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof DataError) {
    const status = STATUS_BY_CODE[error.code];
    return new HttpError(status, `permission store error (${error.code})`, {
      expose: status < 500,
    });
  }
  return new HttpError(500, 'permission store failure', { expose: false });
}

export { STATUS_BY_CODE };
