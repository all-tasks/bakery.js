// Normalized runtime error for modules/data-next. Declaration-time argument mistakes stay
// TypeError, thrown synchronously (see internal/declaration.ts); only failures that can only be
// observed against a real backend, or a genuine business-rule violation, become a DataError.
// Deliberately does not import `#lib/errors` (HttpError) - mapping a DataError to an HTTP
// response is a consumer concern, same as modules/data's v1 errors.ts.

type DataErrorCode =
  // Retry later - nothing is wrong with the request or the stored data. A concurrent operation
  // holds a conflicting lock on the same backend (sqlite SQLITE_BUSY/SQLITE_LOCKED, a Postgres
  // lock timeout, a Mongo write conflict). The same operation, unchanged, may simply be retried.
  // See docs.local/D0911-data-architecture-final-assessment.md: modules/permission's retry policy
  // once treated this the same as a stale-data conflict and left it out of its retryable set,
  // which silently turned "try again" into "give up" - this code must never be folded into the
  // "needs a fix" group below.
  | 'busy'
  // Needs a fix - the request, the model declaration, or the stored data itself must change
  // before a retry can succeed.
  | 'not_connected'
  | 'invalid_data'
  | 'not_found'
  | 'conflict'
  | 'unique_violation'
  | 'schema_drift'
  | 'unsupported';

/** Exhaustive per-code classification, keyed by a `Record<DataErrorCode, ...>` so adding a new
 *  `DataErrorCode` without updating this map is a compile error rather than a silent gap - see
 *  modules/permission/errors.ts's `RETRYABLE_CODES`, which is a *different*, narrower retry policy
 *  (bounded retry for optimistic-lock/unique-index races) and must not be confused with this one. */
const DATA_ERROR_CODE_CLASSIFICATION: Readonly<Record<DataErrorCode, 'retry' | 'needs_fix'>> =
  Object.freeze({
    busy: 'retry',
    not_connected: 'needs_fix',
    invalid_data: 'needs_fix',
    not_found: 'needs_fix',
    conflict: 'needs_fix',
    unique_violation: 'needs_fix',
    schema_drift: 'needs_fix',
    unsupported: 'needs_fix',
  });

/** Classifies a code as `'retry'` (the same operation may simply be retried unchanged - nothing is
 *  wrong with the request or the stored data) or `'needs_fix'` (the request, the declaration, or
 *  the stored data must change before a retry can succeed). */
function classifyDataErrorCode(code: DataErrorCode): 'retry' | 'needs_fix' {
  return DATA_ERROR_CODE_CLASSIFICATION[code];
}

function isDataErrorCode(value: string): value is DataErrorCode {
  return value in DATA_ERROR_CODE_CLASSIFICATION;
}

/** Derived from `DATA_ERROR_CODE_CLASSIFICATION`, never hand-maintained, so it can never again
 *  omit `busy` the way modules/permission's `RETRYABLE_CODES` once did. */
const RETRYABLE_DATA_ERROR_CODES: ReadonlySet<DataErrorCode> = new Set(
  Object.keys(DATA_ERROR_CODE_CLASSIFICATION)
    .filter(isDataErrorCode)
    .filter((code) => DATA_ERROR_CODE_CLASSIFICATION[code] === 'retry'),
);

interface DataErrorOptions {
  cause?: unknown;
}

class DataError extends Error {
  // Public readonly property via a non-writable, non-configurable descriptor (see AGENTS.md /
  // CLAUDE.md's Object.defineProperties convention) rather than a plain `this.code = code` field -
  // a plain class field assignment is only `readonly` at the type level, so nothing would stop
  // `error.code = 'other'` from succeeding at runtime.
  readonly code!: DataErrorCode;

  constructor(code: DataErrorCode, message: string, options: DataErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);

    this.name = 'DataError';
    Object.defineProperty(this, 'code', {
      value: code,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }
}

export default DataError;

export type { DataErrorCode, DataErrorOptions };
export { classifyDataErrorCode, DataError, RETRYABLE_DATA_ERROR_CODES };
