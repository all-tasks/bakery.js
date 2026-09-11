// Behavior contract for modules/data-next's public `Data` shell (INC-2): construction is zero
// I/O, open()/close() lifecycle gating, synchronous model() declaration, and a real `bun:sqlite`
// open/close smoke test.
//
// Framework: bun:test (not vitest, see vitest.config.js's `test.exclude`) - run with
//   bun test tests/modules/data-next/data.test.js

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Data, { DataError } from '../../../modules/data-next/index.js';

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

  test('postgres/mongo configs are accepted structurally (validated), but open() is unsupported', async () => {
    const data = new Data({ name: 'pg', dialect: 'postgres', url: 'postgres://localhost/db' });
    expect(data.state).toBe('configured');
    await expect(data.open()).rejects.toThrow(DataError);
    try {
      await new Data({ name: 'pg2', dialect: 'postgres', url: 'postgres://localhost/db' }).open();
    } catch (error) {
      expect(error.code).toBe('unsupported');
    }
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
    expect(data.model('post', { fields: { title: 'string' } })).toBeUndefined();
    expect(data.state).toBe('configured');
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

  test('managed native operations are honestly unsupported this increment, not silently missing', async () => {
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open();
    await expect(data.native.query('SELECT 1')).rejects.toThrow(DataError);
    await data.close();
  });
});

describe('Data - closeWith', () => {
  function fakeBakery() {
    const target = new EventTarget();
    return target;
  }

  test('registers only after open() succeeds and fires on the host\'s "close" event', async () => {
    const bakery = fakeBakery();
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open({ closeWith: bakery });
    expect(data.state).toBe('open');

    bakery.dispatchEvent(new Event('close'));
    await Promise.resolve();
    await Promise.resolve();

    expect(data.state).toBe('closed');
  });

  test('manual close() unregisters the callback (a later host "close" event is a no-op)', async () => {
    const bakery = fakeBakery();
    const data = new Data({ name: 'sql', dialect: 'sqlite', file: ':memory:' });
    await data.open({ closeWith: bakery });
    await data.close();

    expect(() => bakery.dispatchEvent(new Event('close'))).not.toThrow();
    expect(data.state).toBe('closed');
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
