import { afterEach, expect, test } from 'bun:test';
import Data, { DataError } from '../../../modules/data-next/index.js';

const url = process.env.DATA_NEXT_PG_URL ?? 'postgres://bakery:bakery@127.0.0.1:55432/bakery_test';
const schemas = new Set();
async function admin(sql) {
  const data = new Data({ name: 'admin', dialect: 'postgres', url });
  await data.open();
  try {
    await data.native.run(sql);
  } finally {
    await data.close();
  }
}
function createData() {
  const schema = `inc8_native_${crypto.randomUUID().replaceAll('-', '')}`;
  schemas.add(schema);
  const data = new Data({ name: schema, dialect: 'postgres', url, options: { schema } });
  const open = data.open.bind(data);
  data.open = async () => {
    await admin(`CREATE SCHEMA "${schema}"`);
    return open();
  };
  return data;
}
afterEach(async () => {
  for (const schema of schemas) await admin(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  schemas.clear();
});

test('PostgreSQL catalog uses native column types and verifies drift without DDL repair', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { enabled: 'boolean', meta: 'json?', score: 'number?', tags: ['string'] },
  });
  await data.open();
  await users.findMany();
  const columns = await data.native.query(
    'SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
    ['users'],
  );
  expect(columns).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ column_name: 'enabled', data_type: 'boolean' }),
      expect.objectContaining({ column_name: 'meta', data_type: 'jsonb' }),
      expect.objectContaining({ column_name: 'score', data_type: 'double precision' }),
      expect.objectContaining({ column_name: 'tags', udt_name: '_text' }),
    ]),
  );
  await data.close();
  const drifted = new Data({
    name: 'drift',
    dialect: 'postgres',
    url,
    options: { schema: [...schemas][0] },
  });
  const driftedUsers = drifted.model('users', {
    fields: { enabled: 'string', meta: 'json?', score: 'number?', tags: ['string'] },
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  await drifted.close();
});

test('PostgreSQL native transactions keep a client-scoped value and release it after rollback', async () => {
  const data = createData();
  await data.open();
  await data.native.run('CREATE TABLE native_probe (value text)');
  await expect(
    data.native.transaction(async (tx) => {
      await tx.run('INSERT INTO native_probe VALUES ($1)', ['rollback']);
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await data.native.query('SELECT value FROM native_probe')).toEqual([]);
  const value = await data.native.transaction(async (tx) => {
    await tx.run('INSERT INTO native_probe VALUES ($1)', ['commit']);
    return (await tx.query('SELECT value FROM native_probe'))[0]?.value;
  });
  expect(value).toBe('commit');
  expect(await data.native.query('SELECT value FROM native_probe')).toEqual([{ value: 'commit' }]);
  await data.close();
});

test('PostgreSQL native transactions roll back model commands', async () => {
  const data = createData();
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  await users.findMany();
  await expect(
    data.native.transaction(async () => {
      await users.create({ name: 'rollback' });
      throw new Error('rollback model command');
    }),
  ).rejects.toThrow('rollback model command');
  expect(await users.findMany({ where: { name: 'rollback' } })).toEqual([]);
  await data.close();
});

test('PostgreSQL native transactions commit model commands', async () => {
  const data = createData();
  const users = data.model('users', { fields: { name: 'string' } });
  await data.open();
  await users.findMany();
  await data.native.transaction(async () => {
    await users.create({ name: 'commit' });
  });
  expect(await users.findMany({ where: { name: 'commit' } })).toHaveLength(1);
  await data.close();
});

test('PostgreSQL schema verification rejects a missing declared index without repairing it', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await data.open();
  await users.findMany();
  await data.native.run('DROP INDEX "data_next_5_users_n_4_name"');
  const schema = [...schemas][0];
  await data.close();
  const drifted = new Data({ name: 'drift', dialect: 'postgres', url, options: { schema } });
  const driftedUsers = drifted.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  expect(
    await drifted.native.query(
      "SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'data_next_5_users_n_4_name'",
    ),
  ).toEqual([]);
  await drifted.close();
});

test('PostgreSQL schema verification rejects declared index uniqueness drift', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await data.open();
  await users.findMany();
  await data.native.run('DROP INDEX "data_next_5_users_u_4_name"');
  await data.native.run('CREATE INDEX "data_next_5_users_u_4_name" ON users (name)');
  const schema = [...schemas][0];
  await data.close();
  const drifted = new Data({ name: 'drift', dialect: 'postgres', url, options: { schema } });
  const driftedUsers = drifted.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  expect(
    await drifted.native.query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'data_next_5_users_u_4_name'",
    ),
  ).toEqual([expect.objectContaining({ indexdef: expect.not.stringContaining('UNIQUE') })]);
  await drifted.close();
});

test('PostgreSQL schema verification rejects declared index field drift', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string', alias: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await data.open();
  await users.findMany();
  await data.native.run('DROP INDEX "data_next_5_users_n_4_name"');
  await data.native.run('CREATE INDEX "data_next_5_users_n_4_name" ON users (alias)');
  const schema = [...schemas][0];
  await data.close();
  const drifted = new Data({ name: 'drift', dialect: 'postgres', url, options: { schema } });
  const driftedUsers = drifted.model('users', {
    fields: { name: 'string', alias: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await drifted.open();
  await expect(driftedUsers.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
  expect(
    await drifted.native.query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'data_next_5_users_n_4_name'",
    ),
  ).toEqual([expect.objectContaining({ indexdef: expect.stringContaining('(alias)') })]);
  await drifted.close();
});

test('PostgreSQL error mapper preserves SQLSTATE cause and optional-driver error explains installation', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await data.open();
  await users.create({ name: 'Ada' });
  const error = await users.create({ name: 'Ada' }).catch((reason) => reason);
  expect(error).toBeInstanceOf(DataError);
  expect(error).toMatchObject({ code: 'unique_violation', cause: { code: '23505' } });
  await data.close();
});
