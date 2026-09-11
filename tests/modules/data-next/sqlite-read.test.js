import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteError } from '../../../modules/data-next/adapters/sqlite/errors.js';
import { openSqliteSession } from '../../../modules/data-next/adapters/sqlite/open.js';
import { DataError } from '../../../modules/data-next/errors.js';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';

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
    const rows = await store.find({
      where: { title: { startsWith: 'Al%' }, active: { in: [false, null] } },
      orderBy: { title: 'desc' },
      limit: 1,
      offset: 0,
    });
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
    expect(await store.count({ tags: { has: 'one' } })).toBe(1);
    expect(await store.exists({ id: { eq: 'missing' } })).toBe(false);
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

  test('keeps write methods honestly unsupported', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await expect(store.insert({})).rejects.toBeInstanceOf(DataError);
    await expect(store.insert({})).rejects.toMatchObject({ code: 'unsupported' });
    await session.close();
  });
});
