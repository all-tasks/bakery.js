import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteError } from '../../../modules/data-next/adapters/sqlite/errors.js';
import { openSqliteSession } from '../../../modules/data-next/adapters/sqlite/open.js';
import { DataError } from '../../../modules/data-next/errors.js';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';
import { resolveQuery, resolveWhere } from '../../../modules/data-next/internal/query.js';

const directories = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-'));
  directories.push(directory);
  return join(directory, 'data.sqlite');
}

function definition() {
  return declareModel('post', {
    fields: {
      title: 'string',
      active: 'boolean',
      tags: ['string'],
      meta: 'json?',
      score: 'number?',
    },
    indexes: [{ fields: ['title'], unique: true }],
  });
}

function createCompatibleTable(
  database,
  { id = 'TEXT PRIMARY KEY NOT NULL', title = 'TEXT NOT NULL' } = {},
) {
  database.run(`CREATE TABLE "post" (
    "id" ${id}, "revision" REAL NOT NULL, "createdAt" REAL NOT NULL,
    "updatedAt" REAL NOT NULL, "title" ${title}, "active" INTEGER NOT NULL,
    "tags" TEXT NOT NULL, "meta" TEXT, "score" REAL
  )`);
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('sqlite ModelStore read slice', () => {
  test('ensures a schema and reads decoded rows with filters and ordering', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    expect((await store.prepare()).ok).toBe(true);
    expect((await store.prepare()).warnings).toEqual([]);
    const database = session.raw;
    database
      .prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('a', 1, 1, 2, 'Alpha', 1, '["one","two"]', '{"ok":true}', 4);
    database
      .prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('b', 1, 3, 4, 'Al%pha', 0, '[]', null, null);
    const rows = await store.find(
      resolveQuery(definition(), {
        where: { title: { startsWith: 'Al%' }, active: { in: [false, null] } },
        orderBy: { title: 'desc' },
        limit: 1,
        offset: 0,
      }),
    );
    expect(rows).toEqual([
      {
        id: 'b',
        revision: 1,
        createdAt: 3,
        updatedAt: 4,
        title: 'Al%pha',
        active: false,
        tags: [],
        meta: null,
        score: null,
      },
    ]);
    expect(await store.count(resolveWhere(definition(), { tags: { has: 'one' } }))).toBe(1);
    expect(await store.exists(resolveWhere(definition(), { id: 'missing' }))).toBe(false);
    await session.close();
  });

  test('blocks incompatible schemas and reports corrupt storage values', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    session.raw
      .prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('bad', 1, 1, 2, 'Bad', 2, 'not-json', '{}', null);
    await expect(store.find({})).rejects.toMatchObject({ code: 'invalid_data' });
    await session.close();
  });

  test('rejects malformed queries during resolution, before the store (or its adapter) ever sees them', () => {
    // `ModelStore.find`/`count`/`exists` only accept an already-resolved AST (see
    // internal/ports.ts) - resolution happens exactly once, in `Model`, above every adapter (see
    // BLOCKER-1 in docs.local/R0911-data-next-inc6-codex-review.md). So a malformed query never
    // reaches this store at all: it is rejected synchronously by the resolver itself.
    const def = definition();
    const invalidWheres = [
      { active: 'not-a-boolean' },
      { score: Number.NaN },
      { score: '1' },
      { toString: null },
    ];
    for (const where of invalidWheres) {
      expect(() => resolveWhere(def, where)).toThrow(DataError);
      try {
        resolveWhere(def, where);
      } catch (error) {
        expect(error).toMatchObject({ code: 'invalid_data', cause: expect.any(TypeError) });
      }
    }
    expect(() => resolveQuery(def, { orderBy: { valueOf: 'asc' } })).toThrow(DataError);
  });

  test('treats empty in arrays as no matches', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    session.raw
      .prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('one', 1, 1, 1, 'One', 1, '[]', null, null);
    expect(await store.find(resolveQuery(definition(), { where: { title: { in: [] } } }))).toEqual(
      [],
    );
    await session.close();
  });

  test('preserves underscore and backslash literals in startsWith filters', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    session.raw
      .prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('literal', 1, 1, 1, 'a_\\b', 1, '[]', null, null);
    session.raw
      .prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('wildcard', 1, 1, 1, 'axb', 1, '[]', null, null);
    expect(await store.count(resolveWhere(definition(), { title: { startsWith: 'a_\\' } }))).toBe(
      1,
    );
    await session.close();
  });

  test('blocks missing columns, incompatible types, and missing indexes', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    session.raw.run('CREATE TABLE "post" ("id" TEXT PRIMARY KEY, "revision" INTEGER NOT NULL)');
    await expect(session.bindModel(definition()).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    await session.close();
  });

  test('blocks a declared column whose SQLite type is incompatible', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    session.raw.run(`CREATE TABLE "post" (
      "id" TEXT PRIMARY KEY, "revision" REAL NOT NULL, "createdAt" REAL NOT NULL,
      "updatedAt" REAL NOT NULL, "title" INTEGER NOT NULL, "active" INTEGER NOT NULL,
      "tags" TEXT NOT NULL, "meta" TEXT, "score" REAL
    )`);
    await expect(session.bindModel(definition()).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    await session.close();
  });

  test('warns about extra physical columns without blocking use', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    session.raw.run('ALTER TABLE "post" ADD COLUMN "legacy" TEXT');
    expect((await store.prepare()).warnings).toContain('extra column "legacy"');
    await session.close();
  });

  test('maps a SQLite unique constraint to unique_violation', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    const insert = session.raw.prepare('INSERT INTO "post" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('first', 1, 1, 1, 'same', 1, '[]', null, null);
    try {
      insert.run('second', 1, 1, 1, 'same', 1, '[]', null, null);
      throw new Error('expected unique constraint failure');
    } catch (error) {
      expect(sqliteError(error)).toMatchObject({ code: 'unique_violation', cause: error });
    }
    await session.close();
  });

  test('maps a real second-connection lock to busy', async () => {
    const file = fixture();
    const first = await openSqliteSession({ name: 'first', dialect: 'sqlite', file });
    const second = await openSqliteSession({ name: 'second', dialect: 'sqlite', file });
    await first.bindModel(definition()).prepare();
    first.raw.run('BEGIN EXCLUSIVE');
    try {
      await expect(second.bindModel(definition()).prepare()).rejects.toMatchObject({
        code: 'busy',
        cause: expect.any(Error),
      });
    } finally {
      first.raw.run('ROLLBACK');
      await first.close();
      await second.close();
    }
  });

  test('managed native query() executes real SQL (full behavior in sqlite-native.test.js)', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    expect(await session.native.query('SELECT 1 AS value')).toEqual([{ value: 1 }]);
    await session.close();
  });

  test('creates a system id column that rejects null', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    await session.bindModel(definition()).prepare();
    expect(() => session.raw.run('INSERT INTO "post" ("id") VALUES (NULL)')).toThrow();
    await session.close();
  });

  test('blocks a complete prebuilt table with no primary key', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    createCompatibleTable(session.raw, { id: 'TEXT NOT NULL' });
    await expect(session.bindModel(definition()).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    await session.close();
  });

  test('blocks nullable declarations stored as not null', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    createCompatibleTable(session.raw, { title: 'TEXT NOT NULL' });
    const nullable = declareModel('post', { fields: { title: 'string?' } });
    await expect(session.bindModel(nullable).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    await session.close();
  });

  test('blocks non-null declarations stored as nullable', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    createCompatibleTable(session.raw, { title: 'TEXT' });
    await expect(session.bindModel(definition()).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    await session.close();
  });

  test('blocks partial unique indexes but accepts a custom complete index name', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    createCompatibleTable(session.raw);
    session.raw.run(
      'CREATE UNIQUE INDEX "title_unique" ON "post" ("title") WHERE "title" <> \'skip\'',
    );
    await expect(session.bindModel(definition()).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    session.raw.run('DROP INDEX "title_unique"');
    session.raw.run('CREATE UNIQUE INDEX "title_unique" ON "post" ("title")');
    expect(await session.bindModel(definition()).prepare()).toEqual({ ok: true, warnings: [] });
    await session.close();
  });

  test('blocks a unique index with non-default collation', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    createCompatibleTable(session.raw);
    session.raw.run('CREATE UNIQUE INDEX "title_unique" ON "post" ("title" COLLATE NOCASE)');
    await expect(session.bindModel(definition()).prepare()).rejects.toMatchObject({
      code: 'schema_drift',
    });
    await session.close();
  });

  test('creates unambiguous index names for formerly colliding field sequences', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const collision = declareModel('post', {
      fields: { a_b: 'string', c: 'string', a: 'string', b_c: 'string' },
      indexes: [{ fields: ['a_b', 'c'] }, { fields: ['a', 'b_c'] }],
    });
    await expect(session.bindModel(collision).prepare()).resolves.toMatchObject({ ok: true });
    const indexes = session.raw
      .query('PRAGMA index_list("post")')
      .all()
      .filter((index) => index.origin !== 'pk');
    expect(indexes).toHaveLength(2);
    expect(new Set(indexes.map((index) => index.name)).size).toBe(2);
    await session.close();
  });

  test('rolls back a failed first schema creation so a retry is complete', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const duplicate = declareModel('post', {
      fields: { title: 'string' },
      indexes: [{ fields: ['title'] }, { fields: ['title'] }],
    });
    await expect(session.bindModel(duplicate).prepare()).rejects.toMatchObject({
      code: 'invalid_data',
    });
    expect(
      session.raw
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'post'")
        .get(),
    ).toBeNull();
    await expect(session.bindModel(definition()).prepare()).resolves.toEqual({
      ok: true,
      warnings: [],
    });
    await session.close();
  });
});
