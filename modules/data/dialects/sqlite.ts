// sqlite Dialect - the only dialect implemented in Phase 1. Wraps bun:sqlite's synchronous driver
// behind the async `Dialect` interface. `bun:sqlite` is loaded with a dynamic import so this
// module stays loadable outside Bun (e.g. under vitest's Node worker pool) as long as the sqlite
// dialect is never actually connected there.

// biome-ignore lint/style/noExcessiveLinesPerFile: frozen legacy debt, see docs.local size budget
import { DataError } from '../errors.js';
import { IDENTIFIER_PATTERN } from '../fields.js';
import type {
  Dialect,
  DialectRow,
  FieldMeta,
  ModelDef,
  OrderByEntry,
  PatchByIdResult,
  PatchResult,
  RawHandle,
  ResolvedQuery,
  SqliteConfig,
  WhereClause,
  WhereCondition,
} from '../types.js';
import { AUTO_FIELD_NAMES } from '../types.js';

const AUTO_FIELD_SET: ReadonlySet<string> = new Set(AUTO_FIELD_NAMES);

// Structural subset of bun:sqlite's `Database`/`Statement` - lets this file type-check without a
// hard, top-level `import type { Database } from 'bun:sqlite'` (bun-types is a devDependency
// only, and this keeps the surface this file actually uses explicit and small).
interface SqliteChanges {
  readonly changes: number;
}
interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): SqliteChanges;
}
interface SqliteDatabase {
  query(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
  readonly inTransaction: boolean;
}
interface SqliteDriverModule {
  Database: new (file: string) => SqliteDatabase;
}

interface SqliteConstraintError {
  readonly code?: string;
}

// Only UNIQUE/PRIMARY KEY extended codes normalize to `unique_violation`. Every other
// SQLITE_CONSTRAINT_* (NOT NULL, CHECK, FOREIGN KEY, TRIGGER) is not something this module has a
// registered code for - channel 1's own validation should make them unreachable through normal
// use, so rather than mislabel them, the original error is rethrown unchanged (still an `Error`,
// still carries the real sqlite message/code).
function isUniqueOrPrimaryKeyViolation(error: unknown): error is Error & SqliteConstraintError {
  const code = (error as SqliteConstraintError | undefined)?.code;
  return (
    error instanceof Error &&
    (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY')
  );
}

// SQLITE_BUSY (another connection holds a conflicting lock) and SQLITE_LOCKED (a table lock held
// by a pending statement, possibly on the same connection) both mean "try again later", never
// "your data is invalid" - the module's public contract normalizes every runtime failure to
// `DataError` (see modules/data/README.md's error table), so these must not escape as a bare
// driver error. Matched by code *prefix* (not exact) since bun:sqlite also reports extended forms
// (e.g. SQLITE_BUSY_SNAPSHOT, or the shared-cache extended code for SQLITE_LOCKED).
function isBusyOrLockedError(error: unknown): error is Error & SqliteConstraintError {
  const code = (error as SqliteConstraintError | undefined)?.code;
  return (
    error instanceof Error &&
    typeof code === 'string' &&
    (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))
  );
}

// sqlite has no error code for "a json_each()/json_extract() argument isn't valid JSON" - it just
// throws a plain `Error` with this message (verified against bun:sqlite). Reachable through the
// `has` where-filter whenever a row's array column was corrupted through the channel-2 raw escape
// hatch.
function isMalformedJsonError(error: unknown): error is Error {
  return error instanceof Error && /malformed json/i.test(error.message);
}

function columnType(meta: FieldMeta): string {
  if (meta.isArray || meta.base === 'json') return 'TEXT';
  if (meta.base === 'string') return 'TEXT';
  if (meta.base === 'boolean') return 'INTEGER';
  return 'REAL';
}

/** Quotes a SQL identifier (table/column name), rejecting anything that isn't already a plain
 *  `[A-Za-z_][A-Za-z0-9_]*` name. Every identifier reaching this module was already validated at
 *  declaration time (fields.ts/Scope.ts's `IDENTIFIER_PATTERN` checks), so this re-check should
 *  never fail in practice - it exists as defense in depth against a future call site that forgets
 *  to validate up front (a field name could otherwise inject arbitrary DDL into a bare
 *  `"${field}"` template string). */
function quoteIdent(name: string): string {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new Error(`refusing to build SQL around unsafe identifier "${name}"`);
  }
  return `"${name}"`;
}

function toStorageValue(meta: FieldMeta, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (meta.isArray || meta.base === 'json') return JSON.stringify(value);
  if (meta.base === 'boolean') return value ? 1 : 0;
  return value;
}

/** `context` is a human-readable "scope.model.field" label used only for DataError messages.
 *  Every branch here throws `DataError('invalid_data')` rather than silently coercing, because a
 *  value reaching this function that doesn't match its declared type can only mean the row was
 *  written or altered through the channel-2 raw escape hatch, bypassing channel 1's own
 *  create()/update() validation entirely (a raw-written boolean value like `2`/`-1`/`0.5`/`'oops'`
 *  would otherwise silently decode to `false`, and a raw-written `Infinity`/`NaN` would pass
 *  straight through as a "valid" number). */
function fromStorageValue(meta: FieldMeta, value: unknown, context: string): unknown {
  if (value === null) return null;
  if (meta.isArray || meta.base === 'json') {
    try {
      return JSON.parse(value as string);
    } catch (cause) {
      // A corrupted/foreign JSON payload can only get into a column through the channel-2 raw
      // escape hatch (channel 1 always writes back what it itself validated and stringified).
      // Wrapped so callers only ever see a registered DataError code.
      throw new DataError('invalid_data', `${context}: stored value is not valid JSON`, { cause });
    }
  }
  if (meta.base === 'boolean') {
    if (value === 1 || value === true) return true;
    if (value === 0 || value === false) return false;
    throw new DataError(
      'invalid_data',
      `${context}: stored boolean value ${JSON.stringify(value)} is not 0/1/true/false`,
    );
  }
  if (meta.base === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new DataError(
        'invalid_data',
        `${context}: stored number value ${JSON.stringify(value)} is not a finite number`,
      );
    }
    return value;
  }
  return value;
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** Translates one resolved where clause into a SQL fragment + bound params. */
function compileWhere(model: ModelDef, where: WhereClause): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  Object.entries(where).forEach(([field, condition]: [string, WhereCondition]) => {
    const meta = model.fields.get(field);
    if (!meta) {
      // Unreachable via the public API (query.ts already validates against the whitelist), kept
      // as a defensive invariant check rather than a silent SQL-injection surface.
      throw new Error(`unknown field "${field}" reached the sqlite dialect`);
    }
    const column = quoteIdent(field);

    if (condition.kind === 'eq') {
      if (condition.value === null) {
        clauses.push(`${column} IS NULL`);
      } else {
        clauses.push(`${column} = ?`);
        params.push(toStorageValue(meta, condition.value));
      }
      return;
    }

    if (condition.kind === 'in') {
      const placeholders = condition.values.map(() => '?').join(', ');
      clauses.push(`${column} IN (${placeholders})`);
      condition.values.forEach((value) => {
        params.push(toStorageValue(meta, value));
      });
      return;
    }

    if (condition.kind === 'has') {
      clauses.push(`EXISTS (SELECT 1 FROM json_each(${column}) WHERE json_each.value = ?)`);
      params.push(condition.value);
      return;
    }

    // startsWith
    clauses.push(`${column} LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLike(condition.value)}%`);
  });

  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function compileOrderBy(orderBy: readonly OrderByEntry[]): string {
  if (orderBy.length === 0) return '';
  return `ORDER BY ${orderBy.map((entry) => `${quoteIdent(entry.field)} ${entry.direction.toUpperCase()}`).join(', ')}`;
}

function rowFromStorage(model: ModelDef, raw: Record<string, unknown>): DialectRow {
  // `Object.create(null)` rather than `{}`: a field literally named `__proto__` is a syntactically
  // valid identifier (IDENTIFIER_PATTERN has no reason to reject it), and `row['__proto__'] =
  // value` on an ordinary object literal doesn't create an own property at all - it reassigns the
  // object's *prototype*, silently dropping the field and corrupting the row for every consumer
  // that touches it afterward. A null-prototype object has no such special-cased setter, so
  // bracket assignment always behaves like a normal property.
  const row: DialectRow = Object.create(null);
  model.fields.forEach((meta, field) => {
    row[field] = fromStorageValue(meta, raw[field], `${model.scope}.${model.name}.${field}`);
  });
  return row;
}

/** Builds the column list + bound values for an INSERT, shared by `insert()` and `insertMany()`
 *  (the latter must not go through the public, transaction-guarded `insert()` - see
 *  `assertNoActiveTransaction`). Returns the storage-shaped values alongside the SQL so the caller
 *  can decide how to run it. */
function compileInsert(model: ModelDef, row: DialectRow) {
  const fields = [...model.fields.keys()];
  const storageRow: Record<string, unknown> = Object.create(null); // see rowFromStorage's comment
  fields.forEach((field) => {
    const meta = model.fields.get(field);
    storageRow[field] = meta ? toStorageValue(meta, row[field]) : null;
  });
  const columns = fields.map((field) => quoteIdent(field)).join(', ');
  const placeholders = fields.map(() => '?').join(', ');
  const sql = `INSERT INTO ${quoteIdent(model.table)} (${columns}) VALUES (${placeholders})`;
  const values = fields.map((field) => storageRow[field]);
  return { sql, values, storageRow };
}

/** Builds the `SET` clause + bound values for an UPDATE, shared by `patch()` and `patchById()`. */
function compileSet(model: ModelDef, patch: DialectRow) {
  const patchFields = Object.keys(patch);
  const setClauses = patchFields.map((field) => `${quoteIdent(field)} = ?`);
  setClauses.push(`${quoteIdent('revision')} = ${quoteIdent('revision')} + 1`);
  const setParams = patchFields.map((field) => {
    const meta = model.fields.get(field);
    return meta ? toStorageValue(meta, patch[field]) : null;
  });
  return { setSql: setClauses.join(', '), setParams };
}

/** The human-readable subject a normalized `DataError` message is phrased around. */
function modelSubject(model: ModelDef): string {
  return `model "${model.scope}.${model.name}"`;
}

/** The single busy/locked normalizer every dialect exit point funnels through, so channel 1 and
 *  channel 2 answer lock contention identically: `DataError('busy')` with the driver error kept as
 *  `cause`. A no-op for anything that isn't busy/locked - callers decide what to do next. */
function throwIfBusyOrLocked(error: unknown, subject: string): void {
  if (isBusyOrLockedError(error)) {
    throw new DataError(
      'busy',
      `${subject}: database is busy/locked by another connection or transaction`,
      { cause: error },
    );
  }
}

/** Normalizes busy/locked and rethrows everything else untouched - for the exit points that have
 *  no other failure mode to map (channel-2 raw statements, `transaction()`'s COMMIT). */
function wrapBusyError(error: unknown, subject: string): never {
  throwIfBusyOrLocked(error, subject);
  throw error;
}

function wrapConstraintError(model: ModelDef, error: unknown): never {
  throwIfBusyOrLocked(error, modelSubject(model));
  if (isUniqueOrPrimaryKeyViolation(error)) {
    throw new DataError('unique_violation', `${modelSubject(model)}: unique constraint violated`, {
      cause: error,
    });
  }
  throw error;
}

/** Wraps a malformed-JSON failure from a `has`-filter query (json_each on a corrupted column).
 *  Any other error is rethrown untouched. */
function wrapQueryError(model: ModelDef, error: unknown): never {
  throwIfBusyOrLocked(error, modelSubject(model));
  if (isMalformedJsonError(error)) {
    throw new DataError(
      'invalid_data',
      `${modelSubject(model)}: a stored array/json column is not valid JSON`,
      { cause: error },
    );
  }
  throw error;
}

/** The two primitives every channel-2 (raw/tx) statement goes through. They exist at module level,
 *  outside `createSqliteDialect`, purely so the normalization sits on the one path shared by
 *  `raw.sql`/`raw.run` and the `tx` handle a `transaction()` callback receives - before this, a
 *  statement failing with SQLITE_BUSY inside either escaped as a bare driver error while the very
 *  same failure reached channel 1's callers as `DataError('busy')`. */
function execRaw(
  connection: SqliteDatabase,
  sql: string,
  params: readonly unknown[],
): SqliteChanges {
  try {
    return connection.query(sql).run(...params);
  } catch (error) {
    return wrapBusyError(error, 'raw statement');
  }
}

function queryRaw(connection: SqliteDatabase, sql: string, params: readonly unknown[]): unknown[] {
  try {
    return connection.query(sql).all(...params);
  } catch (error) {
    return wrapBusyError(error, 'raw statement');
  }
}

/** Issues `ROLLBACK` only when the driver still reports an open transaction. Guards every rollback
 *  attempt against sqlite's "cannot rollback - no transaction is active" error, which would
 *  otherwise replace whatever real error triggered the catch it runs in - e.g. a row-decode
 *  failure discovered after a COMMIT already went through would have its `DataError('invalid_data')`
 *  clobbered by a doomed ROLLBACK's unrelated `SQLiteError`. `connection.inTransaction` reflects
 *  the driver's real, current state (bun:sqlite), not a value this module has to track by hand. */
function safeRollback(connection: SqliteDatabase): void {
  if (!connection.inTransaction) return;
  try {
    connection.exec('ROLLBACK');
  } catch (rollbackError) {
    // Every `safeRollback` call site is inside a `catch`, unwinding an error that is already on its
    // way to the caller. Rethrowing from here would *replace* that error with this one - exactly
    // the masking N-01/N-03 were about - so a failed ROLLBACK is reported as a non-fatal warning
    // (AGENTS.md's third error tier) and the original failure keeps propagating intact. The
    // transaction is left to the connection's own unwinding (sqlite rolls back an open transaction
    // when the connection closes), and the next entry point still sees a normalized `DataError`.
    console.warn(
      'sqlite: ROLLBACK failed while unwinding an earlier error (the original error is preserved):',
      rollbackError,
    );
  }
}

/** `CREATE TABLE IF NOT EXISTS` for a model, including its spec-mandated auto columns.
 *
 *  id/revision/createdAt/updatedAt get a fixed column type regardless of what `columnType()` would
 *  otherwise infer for a generic 'number' field (REAL, to support fractional user data) - these
 *  three are always integers (epoch ms / a counter). */
function createTableIfMissing(connection: SqliteDatabase, model: ModelDef): void {
  const columns = [
    `${quoteIdent('id')} TEXT PRIMARY KEY`,
    `${quoteIdent('revision')} INTEGER NOT NULL`,
    `${quoteIdent('createdAt')} INTEGER NOT NULL`,
    `${quoteIdent('updatedAt')} INTEGER NOT NULL`,
  ];
  model.fields.forEach((meta, field) => {
    if (AUTO_FIELD_SET.has(field)) return;
    const notNull = meta.nullable ? '' : ' NOT NULL';
    columns.push(`${quoteIdent(field)} ${columnType(meta)}${notNull}`);
  });

  try {
    connection.exec(
      `CREATE TABLE IF NOT EXISTS ${quoteIdent(model.table)} (${columns.join(', ')})`,
    );
  } catch (error) {
    wrapConstraintError(model, error);
  }
}

function readColumnNames(connection: SqliteDatabase, model: ModelDef): Set<string> {
  try {
    const columns = connection.query(`PRAGMA table_info(${quoteIdent(model.table)})`).all() as {
      name: string;
    }[];
    return new Set(columns.map((column) => column.name));
  } catch (error) {
    return wrapQueryError(model, error);
  }
}

/** Declares the model's indexes. The wrapping is not defensive bookkeeping: `CREATE UNIQUE INDEX`
 *  over a table that *already* holds duplicate values fails with SQLITE_CONSTRAINT_UNIQUE, which is
 *  the same "a unique constraint was violated" fact `insert()` reports - reachable whenever a
 *  unique index is declared over pre-existing (raw-written, migrated, or drifted) data, so it has
 *  to reach the caller as `DataError('unique_violation')` with its `cause`, not as a bare driver
 *  error leaking out of a model's very first use. */
function createIndexes(connection: SqliteDatabase, model: ModelDef): void {
  model.indexes.forEach((index, position) => {
    const unique = index.unique ? 'UNIQUE ' : '';
    const indexName = `idx_${model.table}_${position}_${index.fields.join('_')}`;
    const fields = index.fields.map((field) => quoteIdent(field)).join(', ');
    try {
      connection.exec(
        `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdent(indexName)} ON ${quoteIdent(model.table)} (${fields})`,
      );
    } catch (error) {
      wrapConstraintError(model, error);
    }
  });
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: frozen legacy debt, see docs.local size budget
async function createSqliteDialect(config: SqliteConfig): Promise<Dialect> {
  const driver = (await import('bun:sqlite')) as unknown as SqliteDriverModule;
  const file = config.file ?? ':memory:';

  let db: SqliteDatabase | undefined;
  // A token identifies the one transaction currently allowed to touch the connection: every entry
  // point (raw.sql/run/select/insert/patch/remove/count/exists, ensureModel, close) checks it, and
  // the `tx` handle passed into a transaction() callback captures its own token so it stops
  // working the instant its own transaction settles - even if a different transaction is active by
  // then, or the handle was leaked to a variable that outlives its callback.
  let activeTx: symbol | undefined;

  function requireDb(): SqliteDatabase {
    if (!db) {
      throw new DataError('not_connected', 'sqlite database is not connected');
    }
    return db;
  }

  function assertNoActiveTransaction(): void {
    if (activeTx !== undefined) {
      throw new Error(
        'a transaction is in progress on this connection - use the tx handle passed to ' +
          'transaction(), not the outer db/model handle',
      );
    }
  }

  function assertSql(sql: unknown): asserts sql is string {
    if (typeof sql !== 'string' || !sql) {
      throw new TypeError('sql must be a non-empty string');
    }
  }

  function assertParams(params: unknown): asserts params is readonly unknown[] {
    if (params !== undefined && !Array.isArray(params)) {
      throw new TypeError('params must be an array');
    }
  }

  function insertRowDirect(model: ModelDef, row: DialectRow): DialectRow {
    const connection = requireDb();
    const { sql, values, storageRow } = compileInsert(model, row);
    try {
      connection.query(sql).run(...values);
    } catch (error) {
      wrapConstraintError(model, error);
    }
    // Round-tripped through fromStorageValue (not the caller's original object reference) so a
    // json/array field's returned value always matches what a later read would produce - a plain
    // object literal must come back deep-equal after JSON round-tripping rather than being the
    // exact same object identity (fields.ts's resolveJsonValue already rejects values like
    // `NaN`/`undefined` that would round-trip lossily, before this point).
    return rowFromStorage(model, storageRow);
  }

  function runDirect(sql: string, params: readonly unknown[]): { affected: number } {
    return { affected: execRaw(requireDb(), sql, params).changes };
  }

  function sqlDirect<T>(sql: string, params: readonly unknown[]): T[] {
    return queryRaw(requireDb(), sql, params) as T[];
  }

  // Public (non-tx) raw handle. Argument validation must throw *synchronously*, so these are
  // plain functions (not `async`) that validate up front and only then hand off to the actual
  // (already-synchronous) driver call, wrapped in `Promise.resolve` to keep matching the
  // `Promise`-returning `RawHandle` contract.
  const raw: RawHandle = {
    sql<T = unknown>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      assertSql(sql);
      assertParams(params);
      assertNoActiveTransaction();
      return Promise.resolve(sqlDirect<T>(sql, params));
    },
    run(sql: string, params: readonly unknown[] = []): Promise<{ affected: number }> {
      assertSql(sql);
      assertParams(params);
      assertNoActiveTransaction();
      return Promise.resolve(runDirect(sql, params));
    },
  };

  function transaction<T>(fn: (tx: RawHandle) => Promise<T>): Promise<T> {
    if (typeof fn !== 'function') {
      throw new TypeError('transaction callback must be a function');
    }
    assertNoActiveTransaction();
    return runTransaction(fn);
  }

  async function runTransaction<T>(fn: (tx: RawHandle) => Promise<T>): Promise<T> {
    const connection = requireDb();
    // BEGIN runs before the token is installed and before entering the try/finally below: if
    // BEGIN itself throws, no transaction was actually opened, so there must be nothing left for
    // `close()`/a later `transaction()` call to find still "active" - installing the token first
    // would mean a failed BEGIN left `activeTx` permanently set (the guarding try/finally that
    // clears it never reached), locking the connection forever. A failed BEGIN is also where a
    // busy/locked failure is most likely to first surface, so it gets the same normalization as
    // every other entry point.
    try {
      connection.exec('BEGIN');
    } catch (error) {
      wrapBusyError(error, 'transaction()');
    }
    const token = Symbol('transaction');
    activeTx = token;

    function assertOwnToken(): void {
      if (activeTx !== token) {
        throw new Error(
          'this transaction has already committed or rolled back - its tx handle can no ' +
            'longer be used',
        );
      }
    }

    // This handle IS the sanctioned way to touch the connection while a transaction is open -
    // its checks are against *this transaction's own token*, not the generic "is anything active"
    // guard, so a handle leaked out of its callback becomes permanently useless the moment this
    // transaction settles (commit or rollback), even if a different transaction starts afterward.
    const txRaw: RawHandle = {
      sql<T2 = unknown>(sql: string, params: readonly unknown[] = []): Promise<T2[]> {
        assertSql(sql);
        assertParams(params);
        assertOwnToken();
        return Promise.resolve(sqlDirect<T2>(sql, params));
      },
      run(sql: string, params: readonly unknown[] = []): Promise<{ affected: number }> {
        assertSql(sql);
        assertParams(params);
        assertOwnToken();
        return Promise.resolve(runDirect(sql, params));
      },
    };

    try {
      const result = await fn(txRaw);
      connection.exec('COMMIT');
      return result;
    } catch (error) {
      // `safeRollback` (not an unconditional ROLLBACK): the callback ran arbitrary raw SQL through
      // `txRaw`, which could itself have already ended this transaction (a manual COMMIT/ROLLBACK)
      // before throwing - `connection.inTransaction` reflects whether there is actually anything
      // left to roll back, so the original error always reaches the caller intact.
      safeRollback(connection);
      // Normalization for the one statement the callback cannot wrap itself: the `COMMIT` above.
      // A callback-thrown error is rethrown untouched (a busy failure raised by a `txRaw`
      // statement has already been normalized on its way out of `execRaw`/`queryRaw`).
      return wrapBusyError(error, 'transaction()');
    } finally {
      activeTx = undefined;
    }
  }

  return {
    raw,
    transaction,

    async connect(): Promise<void> {
      if (db) return;
      db = new driver.Database(file);
    },

    async ensureModel(model: ModelDef): Promise<void> {
      // Without this guard, a *different* model's very first use during a paused transaction
      // would run an unguarded `CREATE TABLE`, which then gets swept into that transaction
      // (committed or rolled back along with it) instead of being rejected.
      assertNoActiveTransaction();
      const connection = requireDb();

      createTableIfMissing(connection, model);

      // Drift check BEFORE index creation: sqlite happily creates a
      // "constant expression" index (`PRAGMA index_info` shows `cid=-2, name=null`) when asked to
      // index a column that doesn't exist on an old/drifted table. That bogus index then survives
      // forever under `CREATE INDEX IF NOT EXISTS`, even after the missing column is added later -
      // the declared unique/lookup index silently never actually applies to the real column.
      // Checking for missing columns first and throwing means a drifted table can never reach the
      // index-creation loop below in the first place.
      const existingColumns = readColumnNames(connection, model);
      const expectedColumns = new Set(model.fields.keys());

      const missing = [...expectedColumns].filter((field) => !existingColumns.has(field));
      if (missing.length) {
        throw new DataError(
          'schema_drift',
          `model "${model.scope}.${model.name}" storage is missing column(s): ${missing.join(', ')}`,
        );
      }

      const extra = [...existingColumns].filter((field) => !expectedColumns.has(field));
      if (extra.length) {
        console.warn(
          `model "${model.scope}.${model.name}" storage has extra column(s) not declared: ${extra.join(', ')}`,
        );
      }

      createIndexes(connection, model);
    },

    async select(model: ModelDef, query: ResolvedQuery): Promise<DialectRow[]> {
      assertNoActiveTransaction();
      const connection = requireDb();
      const { sql: whereSql, params } = compileWhere(model, query.where);
      const orderSql = compileOrderBy(query.orderBy);
      const sql = `SELECT * FROM ${quoteIdent(model.table)} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`;
      let rows: Record<string, unknown>[];
      try {
        rows = connection.query(sql).all(...params, query.limit, query.offset) as Record<
          string,
          unknown
        >[];
      } catch (error) {
        return wrapQueryError(model, error);
      }
      return rows.map((row) => rowFromStorage(model, row));
    },

    async count(model: ModelDef, where: WhereClause): Promise<number> {
      assertNoActiveTransaction();
      const connection = requireDb();
      const { sql: whereSql, params } = compileWhere(model, where);
      const sql = `SELECT COUNT(*) AS total FROM ${quoteIdent(model.table)} ${whereSql}`;
      try {
        const [{ total }] = connection.query(sql).all(...params) as { total: number }[];
        return total;
      } catch (error) {
        return wrapQueryError(model, error);
      }
    },

    async exists(model: ModelDef, where: WhereClause): Promise<boolean> {
      assertNoActiveTransaction();
      const connection = requireDb();
      const { sql: whereSql, params } = compileWhere(model, where);
      const sql = `SELECT 1 FROM ${quoteIdent(model.table)} ${whereSql} LIMIT 1`;
      try {
        const rows = connection.query(sql).all(...params);
        return rows.length > 0;
      } catch (error) {
        return wrapQueryError(model, error);
      }
    },

    async insert(model: ModelDef, row: DialectRow): Promise<DialectRow> {
      assertNoActiveTransaction();
      return insertRowDirect(model, row);
    },

    async insertMany(model: ModelDef, rows: readonly DialectRow[]): Promise<DialectRow[]> {
      // Its own top-level entry point rather than `transaction()` + repeated `insert()` calls:
      // both of those are transaction-guarded, and calling one from inside the other would trip
      // `assertNoActiveTransaction()` on the very connection this operation itself is meant to
      // hold (see the `Dialect` interface's `insertMany` doc in types.ts).
      assertNoActiveTransaction();
      const connection = requireDb();
      // BEGIN before the token is installed (see runTransaction's comment above): a failed BEGIN
      // must leave nothing "active" behind, and gets the same busy/locked normalization.
      try {
        connection.exec('BEGIN');
      } catch (error) {
        wrapConstraintError(model, error);
      }
      const token = Symbol('insertMany');
      activeTx = token;
      try {
        const inserted = rows.map((row) => insertRowDirect(model, row));
        connection.exec('COMMIT');
        return inserted;
      } catch (error) {
        safeRollback(connection);
        // Same wrapper as every other exit: a per-row failure arrives already normalized (see
        // `insertRowDirect`), and this additionally covers the `COMMIT` above. Constraint classes
        // this module has no code for (CHECK/TRIGGER/FOREIGN KEY) still pass through untouched.
        return wrapConstraintError(model, error);
      } finally {
        activeTx = undefined;
      }
    },

    async patch(model: ModelDef, where: WhereClause, patch: DialectRow): Promise<PatchResult> {
      assertNoActiveTransaction();
      const connection = requireDb();
      const { setSql, setParams } = compileSet(model, patch);
      const { sql: whereSql, params: whereParams } = compileWhere(model, where);
      // Single atomic `UPDATE ... RETURNING *` - assembling the full row via `RETURNING id` plus a
      // second `findById()` read would race a concurrent write to the same row between the two
      // statements (two interleaved unguarded updates could both observe/return the *other*
      // call's final values). Returning the full row from the same statement that performed the
      // write closes that gap.
      const sql = `UPDATE ${quoteIdent(model.table)} SET ${setSql} ${whereSql} RETURNING *`;

      try {
        const rows = connection.query(sql).all(...setParams, ...whereParams) as Record<
          string,
          unknown
        >[];
        if (rows.length === 1) {
          return { affected: 1, row: rowFromStorage(model, rows[0]) };
        }
        // affected > 1 (bulk update) intentionally does not return a row - README/task brief
        // §3.7 defines `row` as the single-row convenience, not "one of the affected rows".
        return { affected: rows.length };
      } catch (error) {
        return wrapConstraintError(model, error);
      }
    },

    async patchById(
      model: ModelDef,
      id: string,
      revision: number | undefined,
      patch: DialectRow,
    ): Promise<PatchByIdResult> {
      // The guarded UPDATE and the follow-up existence check (only run when the UPDATE affects 0
      // rows and a revision was supplied) must be indivisible from every other connection's point
      // of view, not just within this one synchronous call: two autocommit statements block
      // interleaving from other work on *this* connection, but not a write from a second
      // connection/process landing between them - which could still delete-and-reinsert the same
      // row in the gap and turn a real conflict into a false not_found, or vice versa.
      // `BEGIN IMMEDIATE` takes the write lock for the whole operation, so no other connection can
      // write anywhere in the database until it commits or rolls back.
      assertNoActiveTransaction();
      const connection = requireDb();
      const { setSql, setParams } = compileSet(model, patch);
      const where: WhereClause =
        revision !== undefined
          ? { id: { kind: 'eq', value: id }, revision: { kind: 'eq', value: revision } }
          : { id: { kind: 'eq', value: id } };
      const { sql: whereSql, params: whereParams } = compileWhere(model, where);
      const sql = `UPDATE ${quoteIdent(model.table)} SET ${setSql} ${whereSql} RETURNING *`;

      // BEGIN before the token is installed (same discipline as runTransaction/insertMany above):
      // a failed BEGIN must leave nothing "active" behind, and gets the same busy/locked
      // normalization as every other entry point.
      try {
        connection.exec('BEGIN IMMEDIATE');
      } catch (error) {
        wrapConstraintError(model, error);
      }
      const token = Symbol('patchById');
      activeTx = token;
      try {
        const rows = connection.query(sql).all(...setParams, ...whereParams) as Record<
          string,
          unknown
        >[];
        if (rows.length === 1) {
          // Decode BEFORE COMMIT: a stored value that no longer matches its declared type (only
          // reachable through the channel-2 raw escape hatch) must fail the whole write, not just
          // the read-back it returns. Decoding after COMMIT would mean a decode failure is
          // reported to the caller as an error *after* the row was already durably written -
          // "you failed" and "it's saved" contradicting each other - and would also leave the
          // transaction already closed by the time the catch below tries to roll it back.
          const row = rowFromStorage(model, rows[0]);
          connection.exec('COMMIT');
          return { status: 'updated', row };
        }

        let result: PatchByIdResult;
        if (revision !== undefined) {
          const existsSql = `SELECT 1 FROM ${quoteIdent(model.table)} WHERE ${quoteIdent('id')} = ? LIMIT 1`;
          const existsRows = connection.query(existsSql).all(id);
          result = existsRows.length > 0 ? { status: 'conflict' } : { status: 'not_found' };
        } else {
          result = { status: 'not_found' };
        }
        connection.exec('COMMIT');
        return result;
      } catch (error) {
        // `safeRollback`, not an unconditional ROLLBACK: with decoding now happening before
        // COMMIT, every error caught here should still find the transaction open, but the check
        // stays the same defensive, state-aware mechanism used by runTransaction/insertMany rather
        // than relying on that invariant never being violated by a future change.
        safeRollback(connection);
        return wrapConstraintError(model, error);
      } finally {
        activeTx = undefined;
      }
    },

    async remove(model: ModelDef, where: WhereClause): Promise<number> {
      assertNoActiveTransaction();
      const connection = requireDb();
      const { sql: whereSql, params } = compileWhere(model, where);
      try {
        const changes = connection
          .query(`DELETE FROM ${quoteIdent(model.table)} ${whereSql}`)
          .run(...params);
        return changes.changes;
      } catch (error) {
        return wrapQueryError(model, error);
      }
    },

    async close(): Promise<void> {
      // Closing mid-transaction would either hang (sqlite refuses to close with an open
      // transaction on some builds) or silently discard it - fail fast instead.
      assertNoActiveTransaction();
      if (!db) return;
      db.close();
      db = undefined;
    },
  };
}

export { createSqliteDialect };
