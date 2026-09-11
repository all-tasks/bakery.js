// Normalized runtime error for modules/data. Argument mistakes stay TypeError (thrown
// synchronously, see fields.ts/query.ts); only failures that can only be detected against a real
// database surface as DataError. Deliberately does not import `#lib/errors` (HttpError) - mapping
// a DataError to an HTTP response is a consumer concern (see modules/data/README.md).

type DataErrorCode =
  | 'unique_violation'
  | 'conflict'
  | 'not_found'
  | 'not_connected'
  | 'unsupported'
  | 'schema_drift'
  // Stored data that no longer matches its model's declared shape - corrupted JSON written
  // through the channel-2 escape hatch, or a row read back that fails the boundary decoder's
  // runtime shape check.
  | 'invalid_data'
  // Another connection or transaction holds a conflicting lock on the same database (sqlite:
  // SQLITE_BUSY/SQLITE_LOCKED). Distinct from `conflict`, which is an optimistic-lock revision
  // mismatch - a consumer must be able to tell "try again later" apart from "your data is stale".
  | 'busy';

interface DataErrorOptions {
  cause?: unknown;
}

class DataError extends Error {
  // Public readonly property via a non-writable, non-configurable descriptor (AGENTS.md
  // Object.defineProperties convention, matching modules/router/Router.ts's `readonly prefix!`)
  // rather than a plain `this.code = code` assignment - a plain class field assignment is only
  // `readonly` at the type level; nothing stops `error.code = 'other'` from succeeding at runtime.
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
export { DataError };
