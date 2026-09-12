// Behavior contract for modules/data-next's public `Data` shell (INC-2): construction is zero
// I/O, open()/close() lifecycle gating, synchronous model() declaration, a real `bun:sqlite`
// open/close smoke test, and the public native facade's lease gating (BLOCKER-1 fix-2). The
// gating tests use `internal/openers.js`'s `setOpenerForTesting()` to substitute a fake
// `BackendSession` for the `sqlite` dialect - the only seam a fake is allowed at - so every
// assertion below still goes through the real, public `Data.open()/close()/native` surface.
//
// Framework: bun:test (not vitest, see vitest.config.js's `test.exclude`) - run with
//   bun test tests/modules/data-next/data.test.js

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Data, { DataError } from '../../../modules/data-next/index.js';
import { setOpenerForTesting } from '../../../modules/data-next/internal/openers.js';

describe('Data - construction is zero I/O', () => {
  test('constructing with a valid sqlite config does not open anything', () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    expect(data.state).toBe('configured');
  });

  test('rejects a missing/invalid "name"', () => {
    expect(() => new Data({ dialect: 'sqlite' })).toThrow(TypeError);
    expect(() => new Data({ name: '', dialect: 'sqlite' })).toThrow(TypeError);
  });

  test('rejects an unknown "dialect"', () => {
    expect(() => new Data({ name: 'sql', dialect: 'oracle' })).toThrow(TypeError);
  });

  test('rejects a non-object configuration', () => {
    expect(() => new Data(null)).toThrow(TypeError);
    expect(() => new Data('sqlite')).toThrow(TypeError);
  });

  test('unsupported dialect open() failures roll back and remain retryable', async () => {
    const configs = [
      { name: 'pg', dialect: 'postgres', url: 'postgres://localhost/db' },
      { name: 'documents', dialect: 'mongo', url: 'mongodb://localhost', database: 'app' },
    ];

    for (const config of configs) {
      const data = new Data(config);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(data.open()).rejects.toMatchObject({ code: 'unsupported' });
        expect(data.state).toBe('configured');
        expect(() => data.native).toThrow(DataError);
      }
    }
  });

  test('a failed open() leaves no session installed - a retry with a working opener succeeds', async () => {
    const restore = setOpenerForTesting('sqlite', async () => {
      throw new Error('connection refused');
    });
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await expect(data.open()).rejects.toThrow('connection refused');
    expect(data.state).toBe('configured');
    expect(() => data.native).toThrow(DataError);
    restore();

    await data.open();
    expect(data.state).toBe('open');
    await data.close();
  });
});

describe('Data - open() before use', () => {
  test('native access before open() throws DataError("not_connected")', () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    expect(() => data.native).toThrow(DataError);
    try {
      data.native;
    } catch (error) {
      expect(error.code).toBe('not_connected');
    }
  });

  test('raw access before open() throws DataError("not_connected")', () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    expect(() => data.raw).toThrow(DataError);
  });
});

describe('Data - model() declaration', () => {
  test('is synchronous and callable before open()', () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    const post = data.model('post', { fields: { title: 'string' } });
    expect(post).toEqual(
      expect.objectContaining({
        create: expect.any(Function),
        findById: expect.any(Function),
        findOne: expect.any(Function),
        findMany: expect.any(Function),
        updateById: expect.any(Function),
        deleteById: expect.any(Function),
      }),
    );
    expect(data.state).toBe('configured');
  });

  test('a Model command before open() rejects with not_connected', async () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    const post = data.model('post', { fields: { title: 'string' } });
    await expect(post.create({ title: 'not connected' })).rejects.toMatchObject({
      code: 'not_connected',
    });
  });

  test('declaring the same model name twice throws synchronously, even if identical', () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    data.model('post', { fields: { title: 'string' } });
    expect(() => data.model('post', { fields: { title: 'string' } })).toThrow(TypeError);
  });

  test('an invalid declaration throws synchronously via declareModel()', () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    expect(() => data.model('bad', { fields: { id: 'string' } })).toThrow(TypeError);
  });
});

describe('Data - open()/close() lifecycle', () => {
  test('open() makes native/raw available; close() gates them again', async () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    expect(data.state).toBe('open');
    expect(data.raw).toBeDefined();
    expect(typeof data.native.query).toBe('function');

    await data.close();
    expect(data.state).toBe('closed');
    expect(() => data.raw).toThrow(DataError);
  });

  test('close() is idempotent', async () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    await data.close();
    await data.close();
    expect(data.state).toBe('closed');
  });

  test('open() called twice throws (not idempotent, close() is terminal)', async () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    await expect(data.open()).rejects.toThrow(/already open/);
  });

  test('managed native query() executes real SQL (full behavior in sqlite-native.test.js)', async () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    expect(await data.native.query('SELECT 1 AS value')).toEqual([{ value: 1 }]);
    await data.close();
  });
});

describe('Data - native facade lease gating (BLOCKER-1, end to end on the public facade)', () => {
  let restoreOpener;

  afterEach(() => {
    if (restoreOpener) {
      restoreOpener();
      restoreOpener = undefined;
    }
  });

  function fakeSqlSession(overrides = {}) {
    return {
      kind: 'sqlite',
      native: {
        query: async () => [],
        run: async () => {},
        transaction: async (fn) => fn({ query: async () => [], run: async () => {} }),
        ...overrides.native,
      },
      raw: {},
      bindModel: () => {
        throw new Error('not used in these tests');
      },
      close: overrides.close ?? (async () => {}),
    };
  }

  test('a synchronous opener throw rolls back, gates the facade, and permits retry', async () => {
    let attempts = 0;
    restoreOpener = setOpenerForTesting('sqlite', () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('synchronous connection failure');
      }
      return Promise.resolve(fakeSqlSession());
    });
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });

    await expect(data.open()).rejects.toThrow('synchronous connection failure');
    expect(data.state).toBe('configured');
    expect(() => data.native).toThrow(DataError);

    await data.open();
    expect(data.state).toBe('open');
    await data.close();
  });

  test('a native handle cached before close() is rejected once closing starts', async () => {
    restoreOpener = setOpenerForTesting('sqlite', async () => fakeSqlSession());
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();

    const native = data.native;
    const closePromise = data.close();

    await expect(native.query('SELECT 1')).rejects.toMatchObject({ code: 'not_connected' });
    await closePromise;
  });

  test('a native handle cached before close() is rejected after closed', async () => {
    restoreOpener = setOpenerForTesting('sqlite', async () => fakeSqlSession());
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();

    const native = data.native;
    await data.close();

    await expect(native.query('SELECT 1')).rejects.toMatchObject({ code: 'not_connected' });
  });

  test('close() waits for an in-flight native operation to finish before closing the session', async () => {
    let releaseOperation;
    const operationGate = new Promise((resolve) => {
      releaseOperation = resolve;
    });
    let sessionClosed = false;
    restoreOpener = setOpenerForTesting('sqlite', async () =>
      fakeSqlSession({
        native: {
          query: async () => {
            await operationGate;
            return [];
          },
        },
        close: async () => {
          sessionClosed = true;
        },
      }),
    );

    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();

    const operationPromise = data.native.query('SELECT 1');
    const closePromise = data.close();
    expect(data.state).toBe('closing');
    expect(sessionClosed).toBe(false);

    releaseOperation();
    await operationPromise;
    await closePromise;

    expect(sessionClosed).toBe(true);
    expect(data.state).toBe('closed');
  });

  test('an operation that throws mid-flight still releases its lease, so close() completes', async () => {
    let sessionClosed = false;
    restoreOpener = setOpenerForTesting('sqlite', async () =>
      fakeSqlSession({
        native: {
          query: async () => {
            throw new Error('driver boom');
          },
        },
        close: async () => {
          sessionClosed = true;
        },
      }),
    );

    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();

    await expect(data.native.query('SELECT 1')).rejects.toThrow('driver boom');
    await data.close();

    expect(sessionClosed).toBe(true);
    expect(data.state).toBe('closed');
  });

  test('transaction() holds its lease for the entire callback, not just the call that starts it', async () => {
    let releaseCallback;
    const callbackGate = new Promise((resolve) => {
      releaseCallback = resolve;
    });
    let sessionClosed = false;
    restoreOpener = setOpenerForTesting('sqlite', async () =>
      fakeSqlSession({
        native: {
          transaction: async (fn) => {
            await callbackGate;
            return fn({ query: async () => [], run: async () => {} });
          },
        },
        close: async () => {
          sessionClosed = true;
        },
      }),
    );

    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();

    const txPromise = data.native.transaction(async (tx) => tx.query('SELECT 1'));
    const closePromise = data.close();
    expect(data.state).toBe('closing');
    expect(sessionClosed).toBe(false);

    releaseCallback();
    await txPromise;
    await closePromise;

    expect(sessionClosed).toBe(true);
  });
});

describe('Data - real sqlite file smoke test', () => {
  let dir;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  test('opens a real file-backed database and closes it cleanly', async () => {
    dir = mkdtempSync(join(tmpdir(), 'bakery-data-next-'));
    const file = join(dir, 'smoke.sqlite');
    const data = new Data({ name: 'sql', dialect: 'sqlite', file });

    await data.open();
    expect(data.state).toBe('open');
    expect(data.raw).toBeDefined();

    await data.close();
    expect(data.state).toBe('closed');
  });
});
