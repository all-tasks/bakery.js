// Drives the shared compliance suite (suite.js) against every dialect. sqlite always runs against
// a fresh `:memory:` database per test (see suite.js's `setup()`). postgres/mongo have no Dialect
// implementation yet (Phase 2, see modules/data/README.md's roadmap), so they are gated with a
// hardcoded `skip: true` rather than an env-var check (codex review round 1, D-02: an env-based
// gate would silently *enable* these suites - and fail outright - the moment a CI environment
// happens to export PG_URL/MONGO_URL for an unrelated reason, since neither Dialect exists to
// satisfy them yet). Flip each `skip` to an env/capability check once its Dialect lands in Phase 2
// - `runDialectSuite` itself needs no changes to pick them up for real.
//
// `sqliteNativeFixtures` (codex review round 2, D-01) supplies the dialect-native SQL that the
// shared suite's "native fixtures" test group needs (channel 2 itself, PRAGMA-style introspection,
// deliberately drifting/corrupting a table, a CHECK constraint) - kept here, next to the dialect
// registration, rather than inlined in suite.js, precisely so a Phase 2 postgres/mongo run can
// supply its own native-syntax implementation of this same shape without touching a single
// assertion in suite.js's dialect-agnostic test groups.
//
// Every fixture takes a `RawHandle` (an object with `.sql(sql, params)`/`.run(sql, params)`) -
// either `data.db(name).raw` (outside a transaction) or the `tx` a transaction callback receives
// (inside one) - so the same fixture function works in both places.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Data from '#modules/data';
import { runDialectSuite } from './suite.js';

const BASE_FIELDS_COLUMNS =
  "name TEXT NOT NULL DEFAULT '', nickname TEXT, age REAL NOT NULL DEFAULT 0, " +
  "active INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '[]', meta TEXT NOT NULL DEFAULT '{}'";

const AUTO_COLUMNS =
  'id TEXT PRIMARY KEY, revision INTEGER NOT NULL, createdAt INTEGER NOT NULL, ' +
  'updatedAt INTEGER NOT NULL';

const sqliteNativeFixtures = {
  async createKeyValueContainer(raw) {
    await raw.run('CREATE TABLE IF NOT EXISTS fixture_kv (id TEXT PRIMARY KEY)');
  },
  async insertKeyValueRow(raw, id) {
    await raw.run('INSERT INTO fixture_kv (id) VALUES (?)', [id]);
  },
  async readKeyValueIds(raw) {
    const rows = await raw.sql('SELECT id FROM fixture_kv ORDER BY id ASC');
    return rows.map((row) => row.id);
  },

  // Opens / closes a transaction *behind the module's back* - the shared suite's C-03 test needs a
  // transaction the dialect's own `activeTx` token has no idea about, and how one is started is
  // pure dialect syntax.
  async beginRawTransaction(raw) {
    await raw.run('BEGIN');
  },
  async rollbackRawTransaction(raw) {
    await raw.run('ROLLBACK');
  },

  // Reads named columns of one row straight through channel 2, without channel 1's decoding, plus
  // the inverse of however this dialect stores a json/array value. Together they let the shared
  // suite assert the dialect-agnostic property ("channel 2 returns storage as-is, undecoded")
  // without knowing that sqlite's storage form happens to be TEXT holding JSON.
  async readRawColumns(raw, tableName, id, columns) {
    const selected = columns.map((column) => `"${column}"`).join(', ');
    const [row] = await raw.sql(`SELECT ${selected} FROM "${tableName}" WHERE id = ?`, [id]);
    return row;
  },
  decodeRawJson(storedValue) {
    return JSON.parse(storedValue);
  },

  async corruptColumn(raw, tableName, id, column, rawValue) {
    await raw.run(`UPDATE "${tableName}" SET "${column}" = ? WHERE id = ?`, [rawValue, id]);
  },

  async countRowsInTable(raw, tableName) {
    const rows = await raw.sql(`SELECT * FROM "${tableName}"`);
    return rows.length;
  },

  async createContainerWithNativeConstraint(raw, tableName) {
    // A CHECK constraint channel 1's own field validation has no knowledge of - only reachable
    // through a raw-declared table, simulating a constraint create() cannot prevent up front.
    await raw.run(
      `CREATE TABLE "${tableName}" (${AUTO_COLUMNS}, name TEXT NOT NULL, nickname TEXT, ` +
        'age REAL NOT NULL CHECK (age > 0), active INTEGER NOT NULL, tags TEXT NOT NULL, ' +
        'meta TEXT NOT NULL)',
    );
  },

  async createBareContainer(raw, tableName) {
    await raw.run(`CREATE TABLE "${tableName}" (${AUTO_COLUMNS})`);
  },

  async repairContainer(raw, tableName) {
    await raw.run(`ALTER TABLE "${tableName}" ADD COLUMN name TEXT NOT NULL DEFAULT ''`);
    await raw.run(`ALTER TABLE "${tableName}" ADD COLUMN nickname TEXT`);
    await raw.run(`ALTER TABLE "${tableName}" ADD COLUMN age REAL NOT NULL DEFAULT 0`);
    await raw.run(`ALTER TABLE "${tableName}" ADD COLUMN active INTEGER NOT NULL DEFAULT 0`);
    await raw.run(`ALTER TABLE "${tableName}" ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`);
    await raw.run(`ALTER TABLE "${tableName}" ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'`);
  },

  async createContainerWithExtraColumn(raw, tableName) {
    await raw.run(
      `CREATE TABLE "${tableName}" (${AUTO_COLUMNS}, ${BASE_FIELDS_COLUMNS}, legacyField TEXT)`,
    );
  },

  // A genuinely separate connection to the *same durable storage* - `:memory:` (what `makeConfig`
  // above returns) cannot express this for sqlite, since every `:memory:` connection is its own
  // independent, empty database. Only needed by the one D-02 test that requires two real
  // connections; every other fixture above works against whatever single connection the suite's
  // own `makeConfig()` already opened.
  openSharedStorage() {
    const dir = mkdtempSync(join(tmpdir(), 'bakery-data-suite-'));
    const file = join(dir, 'tmpdb.sqlite');
    return {
      configA: { dialect: 'sqlite', file },
      configB: { dialect: 'sqlite', file },
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  },
};

runDialectSuite('sqlite', () => ({ dialect: 'sqlite', file: ':memory:' }), {
  nativeFixtures: sqliteNativeFixtures,
});

// sqlite-specific storage-config semantics (D-01): does not belong in suite.js's dialect-agnostic
// compliance suite (a `dialectName !== 'sqlite'` branch there would be the one dialect-coupled
// conditional in an otherwise-unconditional test group) - kept here, next to sqlite's own dialect
// registration.
describe('module "data" - sqlite-specific storage mapping', () => {
  // Moved out of suite.js (codex review round 4, D-01): asserting the literal column types
  // TEXT/INTEGER/REAL is a statement about sqlite's type system, not about the module's
  // cross-dialect contract, so it would start failing the moment a Phase 2 dialect supplied its own
  // `nativeFixtures` - precisely what the fixture split is supposed to prevent.
  test('auto fields and declared fields use their spec-mandated sqlite column types', async () => {
    const data = new Data();
    data.register({ dialect: 'sqlite', file: ':memory:' });
    try {
      const model = data.scope('demo', { database: 'main' }).model('item', {
        fields: { name: 'string', nickname: 'string?', age: 'number', active: 'boolean' },
      });
      await model.create({ name: 'a', age: 1, active: true });

      const columns = await data.db('main').raw.sql('PRAGMA table_info("demo_item")');
      const types = Object.fromEntries(columns.map((column) => [column.name, column.type]));

      // The three auto fields are always integers (epoch ms / a counter) regardless of what a
      // generic declared 'number' field maps to.
      expect(types.id).toBe('TEXT');
      expect(types.revision).toBe('INTEGER');
      expect(types.createdAt).toBe('INTEGER');
      expect(types.updatedAt).toBe('INTEGER');
      expect(types.name).toBe('TEXT');
      expect(types.age).toBe('REAL'); // generic declared 'number' field, fractions included
      expect(types.active).toBe('INTEGER'); // boolean -> 0/1
    } finally {
      await data.close();
    }
  });

  test('a json/array column is stored as TEXT holding its JSON encoding', async () => {
    const data = new Data();
    data.register({ dialect: 'sqlite', file: ':memory:' });
    try {
      const model = data
        .scope('demo', { database: 'main' })
        .model('item', { fields: { tags: ['string'], meta: 'json' } });
      const created = await model.create({ tags: ['x'], meta: { nested: true } });

      const [row] = await data
        .db('main')
        .raw.sql('SELECT meta, tags FROM demo_item WHERE id = ?', [created.id]);
      // The sqlite half of suite.js's dialect-agnostic "channel 2 returns storage undecoded" test.
      expect(typeof row.meta).toBe('string');
      expect(typeof row.tags).toBe('string');
      expect(JSON.parse(row.meta)).toEqual({ nested: true });
      expect(JSON.parse(row.tags)).toEqual(['x']);
    } finally {
      await data.close();
    }
  });
});

describe('module "data" - sqlite-specific config semantics', () => {
  test("register(): sqlite file defaults to ':memory:' when omitted, and options passes through untouched", async () => {
    const data = new Data();
    // No `file` at all - must default to ':memory:', not throw or require it.
    data.register({ dialect: 'sqlite', options: { readonly: false } });
    try {
      const scope = data.scope('s', { database: 'main' });
      const model = scope.model('item', { fields: { name: 'string' } });
      await model.create({ name: 'a' });
      expect(await model.count()).toBe(1);
    } finally {
      await data.close();
    }
  });
});

runDialectSuite('postgres', () => ({ dialect: 'postgres', url: 'postgres://unimplemented' }), {
  skip: true,
  skipReason: 'postgres Dialect is not implemented until Phase 2',
});

runDialectSuite(
  'mongo',
  () => ({ dialect: 'mongo', url: 'mongodb://unimplemented', database: 'bakery_test' }),
  {
    skip: true,
    skipReason: 'mongo Dialect is not implemented until Phase 2',
  },
);
