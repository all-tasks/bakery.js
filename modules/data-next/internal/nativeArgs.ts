// Shared, dialect-agnostic argument validation for managed native SQL. Used both by
// `ManagedSqlNative` (internal/managedNative.ts) - so a bad `sql`/`params` argument throws
// synchronously before a session lease is even acquired, instead of surfacing as a rejected
// promise from inside `withSession()` - and by each adapter's own native facade (see
// adapters/sqlite/native.ts), which layers its own dialect-specific binding checks (e.g. which
// value types are bindable) on top of these.

function assertNativeSql(sql: unknown): asserts sql is string {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new TypeError('native SQL statement must be a non-empty string');
  }
}

function assertNativeParams(params: unknown): asserts params is readonly unknown[] | undefined {
  if (params !== undefined && !Array.isArray(params)) {
    throw new TypeError('native SQL params must be an array');
  }
}

export { assertNativeParams, assertNativeSql };
