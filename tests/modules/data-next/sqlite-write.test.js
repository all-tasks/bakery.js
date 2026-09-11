import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteError } from '../../../modules/data-next/adapters/sqlite/errors.js';
import { openSqliteSession } from '../../../modules/data-next/adapters/sqlite/open.js';
import { SqliteTransactionOwner } from '../../../modules/data-next/adapters/sqlite/transaction.js';
import { declareModel } from '../../../modules/data-next/internal/declaration.js';

const directories = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-'));
  directories.push(directory);
  return join(directory, 'data.sqlite');
}

function definition() {
  return declareModel('post', {
    fields: { title: 'string', active: 'boolean', tags: ['string'], score: 'number?' },
    indexes: [{ fields: ['title'], unique: true }],
  });
}

function row(id, title = 'First') {
  return {
    id,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    title,
    active: true,
    tags: ['a'],
    score: null,
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('sqlite ModelStore write slice', () => {
  test('inserts a complete decoded row that can be read by id', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    expect(await store.insert(row('one'))).toEqual(row('one'));
    expect(await store.find({ where: { id: 'one' } })).toEqual([row('one')]);
    await session.close();
  });

  test('updates atomically and advances exact integer revisions', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    await store.insert(row('one'));
    let outcome;
    for (let revision = 2; revision <= 4; revision++) {
      outcome = await store.updateById({
        id: 'one',
        changes: { title: `Title ${revision}` },
        updatedAt: revision,
      });
      expect(outcome).toMatchObject({ kind: 'updated', row: { revision, updatedAt: revision } });
      expect(Number.isSafeInteger(outcome.row.revision)).toBe(true);
    }
    expect(await store.find({ where: { id: 'one' } })).toEqual([outcome.row]);
    await session.close();
  });

  test('distinguishes optimistic conflicts from unversioned missing rows', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    await store.insert(row('one'));
    expect(
      await store.updateById({ id: 'one', changes: {}, expectedRevision: 0, updatedAt: 2 }),
    ).toEqual({ kind: 'conflict' });
    expect(await store.updateById({ id: 'missing', changes: {}, updatedAt: 2 })).toEqual({
      kind: 'not_found',
    });
    await session.close();
  });

  test('treats a stale update after deletion as a conflict', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    await store.insert(row('one'));
    await store.removeById('one');
    expect(
      await store.updateById({ id: 'one', changes: {}, expectedRevision: 1, updatedAt: 2 }),
    ).toEqual({ kind: 'conflict' });
    await session.close();
  });

  test('removes matching rows and reports absent rows', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    await store.insert(row('one'));
    expect(await store.removeById('one')).toBe(true);
    expect(await store.removeById('one')).toBe(false);
    await session.close();
  });

  test('maps unique violations with their SQLite cause and leaves the row count unchanged', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    await store.insert(row('one'));
    await expect(store.insert(row('two'))).rejects.toMatchObject({
      code: 'unique_violation',
      cause: expect.any(Error),
    });
    expect(await store.count({})).toBe(1);
    await session.close();
  });

  test('maps real locks to busy without mislabeling invalid SQL as busy', async () => {
    const file = fixture();
    const first = await openSqliteSession({ name: 'first', dialect: 'sqlite', file });
    const second = await openSqliteSession({ name: 'second', dialect: 'sqlite', file });
    const firstStore = first.bindModel(definition());
    const secondStore = second.bindModel(definition());
    await firstStore.prepare();
    first.raw.run('BEGIN EXCLUSIVE');
    try {
      await expect(secondStore.insert(row('locked'))).rejects.toMatchObject({
        code: 'busy',
        cause: expect.any(Error),
      });
    } finally {
      first.raw.run('ROLLBACK');
    }
    try {
      second.raw.run('not valid sql');
      throw new Error('expected SQLite syntax failure');
    } catch (error) {
      expect(sqliteError(error)).toMatchObject({ code: 'invalid_data', cause: error });
    }
    await first.close();
    await second.close();
  });

  test('serializes two connections racing an optimistic update', async () => {
    const file = fixture();
    const first = await openSqliteSession({ name: 'first', dialect: 'sqlite', file });
    const second = await openSqliteSession({ name: 'second', dialect: 'sqlite', file });
    const firstStore = first.bindModel(definition());
    const secondStore = second.bindModel(definition());
    await firstStore.prepare();
    await firstStore.insert(row('one'));
    const outcomes = await Promise.all([
      firstStore.updateById({
        id: 'one',
        changes: { title: 'First write' },
        expectedRevision: 1,
        updatedAt: 2,
      }),
      secondStore.updateById({
        id: 'one',
        changes: { title: 'Second write' },
        expectedRevision: 1,
        updatedAt: 3,
      }),
    ]);
    expect(outcomes.filter((outcome) => outcome.kind === 'updated')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.kind === 'conflict')).toHaveLength(1);
    expect((await firstStore.find({ where: { id: 'one' } }))[0].revision).toBe(2);
    await first.close();
    await second.close();
  });

  test('rolls back failures and rejects nested transactions through one owner', async () => {
    const session = await openSqliteSession({ name: 'test', dialect: 'sqlite', file: fixture() });
    const store = session.bindModel(definition());
    await store.prepare();
    const owner = new SqliteTransactionOwner(session.raw);
    expect(() =>
      owner.run(() => {
        session.raw.run(
          'INSERT INTO "post" ("id", "revision", "createdAt", "updatedAt", "title", "active", "tags") VALUES (\'half\', 1, 1, 1, \'Half\', 1, \'[]\')',
        );
        throw new Error('fail halfway');
      }),
    ).toThrow('fail halfway');
    expect(await store.count({})).toBe(0);
    expect(() => owner.run(() => owner.run(() => undefined))).toThrow(/nested SQLite transactions/);
    await session.close();
  });
});
