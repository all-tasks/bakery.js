// MongoDB driver error -> portable DataErrorCode mapping (see modules/data-next/errors.ts's
// DataErrorCode set - this adapter introduces no new public code). Every branch keys off
// duck-typed `name`/`code` properties rather than `instanceof` against the driver's own error
// classes: those classes only exist once the optional "mongodb" package is actually installed, and
// this file must stay importable (its *types* only, never its values, come from the driver) even
// for a consumer that never installs it.

import { DataError } from '../../errors.js';

interface MongoErrorLike {
  readonly name?: unknown;
  readonly code?: unknown;
}

const NETWORK_ERROR_NAMES = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoTopologyClosedError',
  'MongoNotConnectedError',
]);

// WriteConflict (112), ExceededTimeLimit (50), LockTimeout (24), and Interrupted (11601) are all
// "nothing is wrong, retry the same operation" server responses - see modules/data-next/errors.ts's
// header on why `busy` must never be folded into a `needs_fix` code.
const BUSY_SERVER_CODES = new Set([11600, 11601, 24, 46, 50, 112, 246]);

function mongoError(error: unknown): DataError | never {
  if (error instanceof DataError) throw error;
  if (typeof error === 'object' && error !== null) {
    const { name, code } = error as MongoErrorLike;
    if (code === 11000) {
      return new DataError('unique_violation', 'MongoDB unique index violation', { cause: error });
    }
    if (typeof name === 'string' && NETWORK_ERROR_NAMES.has(name)) {
      return new DataError('not_connected', 'MongoDB connection is not available', {
        cause: error,
      });
    }
    if (name === 'MongoTimeoutError' || (typeof code === 'number' && BUSY_SERVER_CODES.has(code))) {
      return new DataError('busy', 'MongoDB operation is busy', { cause: error });
    }
  }
  return new DataError('invalid_data', 'MongoDB operation failed', { cause: error });
}

export { mongoError };
