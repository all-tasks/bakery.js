import { afterEach, expect, test } from 'bun:test';
import { renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { decodeRow } from '../../../modules/data/adapters/postgres/codec.js';
import { PostgresTransactionScope } from '../../../modules/data/adapters/postgres/transaction.js';
import Data, { DataError } from '../../../modules/data/index.js';

const url = process.env.DATA_PG_URL ?? 'postgres://bakery:bakery@127.0.0.1:55432/bakery_test';

// External database tests are opt-in: CI sets DATA_PG_URL; a local run without it skips
// the suite instead of failing to reach a server.
const hasPostgreSQL = Boolean(process.env.DATA_PG_URL);
const testPostgres = hasPostgreSQL ? test : test.skip;
const schemas = new Set();
const RACE_WORKER = new URL('./postgres-adapter-race.worker.js', import.meta.url);
const RACE_TIMEOUT = 20_000;
async function admin(sql) {
  const data = new Data({ name: 'admin', dialect: 'postgres', url });
  await data.open();
  try {
    await data.native.run(sql);
  } finally {
    await data.close();
  }
}
async function declaredIndexName(data, storage) {
  const indexes = await data.native.query(
    'SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 AND indexname <> $2',
    [storage, `${storage}_pkey`],
  );
  expect(indexes).toHaveLength(1);
  return indexes[0].indexname;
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
  if (!hasPostgreSQL) return;
  for (const schema of schemas) await admin(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  schemas.clear();
});

function waitForWorkers(workers) {
  return Promise.all(
    workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('a PostgreSQL race worker timed out')),
            RACE_TIMEOUT,
          );
          worker.once('message', (message) => {
            clearTimeout(timer);
            resolve(message);
          });
          worker.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        }),
    ),
  );
}

function withAppName(base, name) {
  return `${base}${base.includes('?') ? '&' : '?'}application_name=${name}`;
}

// Polls `pg_stat_activity` for the given connection until it observes that backend stuck on a
// row lock (`wait_event_type = 'Lock'`), or gives up after `timeoutMs`. This is the physical
// overlap evidence: a backend cannot show up here unless its UPDATE has actually been dispatched
// to PostgreSQL and is genuinely blocked behind another transaction's uncommitted write.
async function waitForLockWait(native, applicationName, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const rows = await native.query(
      'SELECT wait_event_type FROM pg_stat_activity WHERE application_name = $1',
      [applicationName],
    );
    const blocked = rows.find((row) => row.wait_event_type === 'Lock');
    if (blocked) return blocked;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

// Same probe as `waitForLockWait`, but run continuously across the exact window in which
// `settle` resolves, instead of stopping at the first miss. Used by the negative control, where
// the claim is "this backend is never seen waiting on a lock" - a single poll could get lucky by
// sampling too early or too late, so this keeps sampling for the entire real execution window.
async function observeLockWaitUntilSettled(native, applicationName, settle) {
  let sawLock = false;
  let done = false;
  settle.finally(() => {
    done = true;
  });
  while (!done) {
    const rows = await native.query(
      'SELECT wait_event_type FROM pg_stat_activity WHERE application_name = $1',
      [applicationName],
    );
    if (rows.some((row) => row.wait_event_type === 'Lock')) {
      sawLock = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return sawLock;
}

async function seedRaceRow() {
  const schema = `inc8_native_${crypto.randomUUID().replaceAll('-', '')}`;
  schemas.add(schema);
  await admin(`CREATE SCHEMA "${schema}"`);
  const seed = new Data({ name: 'seed', dialect: 'postgres', url, options: { schema } });
  const users = seed.model('users', { fields: { name: 'string' } });
  await seed.open();
  const row = await users.create({ name: 'seed' });
  await seed.close();
  return { schema, row };
}

testPostgres(
  'PostgreSQL settles a real two-connection optimistic write race with an observed lock-wait overlap',
  async () => {
    const { schema, row } = await seedRaceRow();
    const gate = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
    const alpha = new Worker(RACE_WORKER, {
      workerData: {
        role: 'alpha',
        gate,
        name: 'alpha',
        rowId: row.id,
        schema,
        url: withAppName(url, 'race_alpha_overlap'),
      },
    });
    const beta = new Worker(RACE_WORKER, {
      workerData: {
        role: 'beta',
        mode: 'overlap',
        gate,
        name: 'beta',
        rowId: row.id,
        schema,
        url: withAppName(url, 'race_beta_overlap'),
      },
    });
    const outcomes = waitForWorkers([alpha, beta]);

    const observer = new Data({ name: 'observer', dialect: 'postgres', url });
    await observer.open();
    let results;
    try {
      const lockEvidence = await waitForLockWait(
        observer.native,
        'race_beta_overlap',
        RACE_TIMEOUT,
      );
      // The hard evidence: beta's UPDATE has actually been sent to PostgreSQL and is physically
      // blocked on the row lock alpha is still holding inside its uncommitted transaction.
      expect(lockEvidence).toEqual({ wait_event_type: 'Lock' });

      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
      results = await outcomes;
    } finally {
      await observer.close();
    }
    expect(results.map((result) => result.kind).sort()).toEqual(['conflict', 'updated']);
    const winner = results.find((result) => result.kind === 'updated');
    expect(winner.row).toMatchObject({ id: row.id, name: winner.name, revision: 2 });

    const verify = new Data({ name: 'verify', dialect: 'postgres', url, options: { schema } });
    const verifiedUsers = verify.model('users', { fields: { name: 'string' } });
    await verify.open();
    expect(await verifiedUsers.findById(row.id)).toEqual(winner.row);
    await verify.close();
  },
  RACE_TIMEOUT,
);

testPostgres(
  'PostgreSQL strict-serial updates never trip the lock-wait probe, proving it discriminates real overlap',
  async () => {
    const { schema, row } = await seedRaceRow();
    const gate = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
    const alpha = new Worker(RACE_WORKER, {
      workerData: {
        role: 'alpha',
        gate,
        name: 'alpha',
        rowId: row.id,
        schema,
        url: withAppName(url, 'race_alpha_serial'),
      },
    });
    const beta = new Worker(RACE_WORKER, {
      workerData: {
        role: 'beta',
        mode: 'serial',
        gate,
        name: 'beta',
        rowId: row.id,
        schema,
        url: withAppName(url, 'race_beta_serial'),
      },
    });
    const outcomes = waitForWorkers([alpha, beta]);
    // Beta only starts once alpha's transaction has fully committed (see the worker's `serial`
    // mode), so there is nothing stopping alpha from being released immediately.
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);

    const observer = new Data({ name: 'observer', dialect: 'postgres', url });
    await observer.open();
    let sawLock;
    let results;
    try {
      sawLock = await observeLockWaitUntilSettled(observer.native, 'race_beta_serial', outcomes);
      results = await outcomes;
    } finally {
      await observer.close();
    }
    // This is the negative-control proof required alongside F-1: applying the exact same
    // lock-wait probe to a strictly serial pair of updates (beta only starts after alpha has
    // fully committed) never observes a lock wait. If it did, the probe above would be unable to
    // tell a real race from sequential execution - exactly the gap this fix closes.
    expect(sawLock).toBe(false);
    expect(results.map((result) => result.kind).sort()).toEqual(['conflict', 'updated']);
  },
  RACE_TIMEOUT,
);

testPostgres(
  'PostgreSQL catalog uses native column types and verifies drift without DDL repair',
  async () => {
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
  },
);

testPostgres(
  'PostgreSQL native transactions keep a client-scoped value and release it after rollback',
  async () => {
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
    expect(await data.native.query('SELECT value FROM native_probe')).toEqual([
      { value: 'commit' },
    ]);
    await data.close();
  },
);

testPostgres('PostgreSQL native transactions roll back model commands', async () => {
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

testPostgres('PostgreSQL native transactions commit model commands', async () => {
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

testPostgres(
  'PostgreSQL schema verification rejects a missing declared index without repairing it',
  async () => {
    const data = createData();
    const users = data.model('users', {
      fields: { name: 'string' },
      indexes: [{ fields: ['name'] }],
    });
    await data.open();
    await users.findMany();
    const indexName = await declaredIndexName(data, 'users');
    await data.native.run(`DROP INDEX "${indexName}"`);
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
        'SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1',
        [indexName],
      ),
    ).toEqual([]);
    await drifted.close();
  },
);

testPostgres('PostgreSQL schema verification rejects declared index uniqueness drift', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  await data.open();
  await users.findMany();
  const indexName = await declaredIndexName(data, 'users');
  await data.native.run(`DROP INDEX "${indexName}"`);
  await data.native.run(`CREATE INDEX "${indexName}" ON users (name)`);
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
      'SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1',
      [indexName],
    ),
  ).toEqual([expect.objectContaining({ indexdef: expect.not.stringContaining('UNIQUE') })]);
  await drifted.close();
});

testPostgres('PostgreSQL schema verification rejects declared index field drift', async () => {
  const data = createData();
  const users = data.model('users', {
    fields: { name: 'string', alias: 'string' },
    indexes: [{ fields: ['name'] }],
  });
  await data.open();
  await users.findMany();
  const indexName = await declaredIndexName(data, 'users');
  await data.native.run(`DROP INDEX "${indexName}"`);
  await data.native.run(`CREATE INDEX "${indexName}" ON users (alias)`);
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
      'SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1',
      [indexName],
    ),
  ).toEqual([expect.objectContaining({ indexdef: expect.stringContaining('(alias)') })]);
  await drifted.close();
});

testPostgres('PostgreSQL error mapper preserves the SQLSTATE cause', async () => {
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

testPostgres(
  'PostgreSQL reopens a long composite-index declaration and retains drift detection',
  async () => {
    const data = createData();
    const definition = {
      fields: { createdAtBucket: 'string', organizationId: 'string' },
      indexes: [{ fields: ['organizationId', 'createdAtBucket'], unique: true }],
      storage: 'notificationSubscription',
    };
    const model = data.model('subscriptions', definition);
    await data.open();
    await model.findMany();
    const indexName = await declaredIndexName(data, definition.storage);
    expect(Buffer.byteLength(indexName)).toBeLessThanOrEqual(63);
    const schema = [...schemas][0];
    await data.close();

    const reopened = new Data({ name: 'reopened', dialect: 'postgres', url, options: { schema } });
    const reopenedModel = reopened.model('subscriptions', definition);
    await reopened.open();
    expect(await reopenedModel.findMany()).toEqual([]);
    await reopened.native.run(`DROP INDEX "${indexName}"`);
    await reopened.close();
    const drifted = new Data({ name: 'drifted', dialect: 'postgres', url, options: { schema } });
    const driftedModel = drifted.model('subscriptions', definition);
    await drifted.open();
    await expect(driftedModel.findMany()).rejects.toMatchObject({ code: 'schema_drift' });
    await drifted.close();
  },
);

testPostgres('PostgreSQL rejects schema options that are not bare identifiers', async () => {
  const data = new Data({
    name: 'unsafe-schema',
    dialect: 'postgres',
    url,
    options: { schema: 'public -c statement_timeout=1ms' },
  });
  await expect(data.open()).rejects.toMatchObject({
    code: 'invalid_data',
    message: 'PostgreSQL schema option must be a bare identifier',
  });
  await data.close();
});

testPostgres('PostgreSQL decode rejects a stored null for a non-nullable field', () => {
  expect(() =>
    decodeRow(
      { name: { base: 'string', isArray: false, name: 'name', nullable: false } },
      { name: null },
    ),
  ).toThrow(DataError);
});

testPostgres('PostgreSQL retains the operation error when rollback also fails', async () => {
  const operationError = new Error('operation failed');
  const rollbackError = Object.assign(new Error('rollback failed'), { code: 'XX000' });
  const client = {
    async query(sql) {
      if (sql === 'ROLLBACK') throw rollbackError;
      if (sql === 'BEGIN') return { rows: [] };
      throw operationError;
    },
    release() {},
  };
  const scope = new PostgresTransactionScope({
    connect: async () => client,
    end: async () => {},
    query: client.query,
  });
  const error = await scope
    .transaction(async (activeClient) => {
      await activeClient.query('operation');
    })
    .catch((reason) => reason);
  expect(error).toBeInstanceOf(DataError);
  expect(error.cause).toBeInstanceOf(AggregateError);
  expect(error.cause.errors).toEqual([operationError, rollbackError]);
});

testPostgres(
  'PostgreSQL missing-driver failure is a DataError with the installation command',
  async () => {
    const packagePath = fileURLToPath(new URL('../../../node_modules/pg', import.meta.url));
    const hiddenPath = `${packagePath}-data-missing-${crypto.randomUUID()}`;
    try {
      renameSync(packagePath, hiddenPath);
      const entry = new URL('../../../modules/data/adapters/postgres/open.ts', import.meta.url)
        .href;
      const script = `import { openPostgresSession } from ${JSON.stringify(entry)};
try { await openPostgresSession({ name: 'missing', dialect: 'postgres', url: 'postgres://ignored' }); }
catch (error) { console.log(JSON.stringify({ code: error.code, name: error.constructor.name, message: error.message, cause: error.cause?.constructor?.name })); }`;
      const child = Bun.spawn({
        cmd: [process.execPath, '--eval', script],
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const output = await new Response(child.stdout).text();
      const errorOutput = await new Response(child.stderr).text();
      expect({ exitCode: await child.exited, errorOutput, output }).toMatchObject({ exitCode: 0 });
      expect(JSON.parse(output)).toMatchObject({
        code: 'unsupported',
        name: 'DataError',
        message: expect.stringContaining('bun add pg'),
        cause: expect.any(String),
      });
    } finally {
      renameSync(hiddenPath, packagePath);
    }
  },
);
