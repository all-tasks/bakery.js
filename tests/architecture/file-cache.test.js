// Shared check-cache contract (see scripts/lib/fileCache.js).
//
// The language check and the size report read every source file, so they share one local cache
// keyed on (path, mtimeMs, size). This test pins the properties that make that safe, and is also
// the regression test for a real bug: with a flat entry layout, the size report's namespace name
// collided with the file's own byte count, overwrote it, and made every one of its entries look
// stale - a silent, permanent cache miss rather than a visible failure.
//
// This file runs under `bun test` (see the `test:all` script in package.json), not Vitest.

import { describe, expect, test } from 'bun:test';
import { readCached, writeCached } from '../../scripts/lib/fileCache.js';

const STATS = { mtimeMs: 1000, size: 250 };

describe('architecture - shared check cache', () => {
  test('two checks share one entry without overwriting each other', () => {
    const entries = {};
    writeCached(entries, 'a.ts', 'language', 1, STATS, []);
    writeCached(entries, 'a.ts', 'lines', 1, STATS, { lines: 40 });

    expect(readCached(entries, 'a.ts', 'language', 1, STATS)).toEqual([]);
    expect(readCached(entries, 'a.ts', 'lines', 1, STATS)).toEqual({ lines: 40 });
  });

  test('a namespace can never collide with the file metadata', () => {
    const entries = {};
    writeCached(entries, 'a.ts', 'size', 1, STATS, 42);

    expect(entries['a.ts'].file).toEqual(STATS);
    expect(readCached(entries, 'a.ts', 'size', 1, STATS)).toBe(42);
  });

  test('bumping one version only invalidates that check', () => {
    const entries = {};
    writeCached(entries, 'a.ts', 'language', 1, STATS, ['hit']);
    writeCached(entries, 'a.ts', 'lines', 1, STATS, 7);

    expect(readCached(entries, 'a.ts', 'language', 2, STATS)).toBeUndefined();
    expect(readCached(entries, 'a.ts', 'lines', 1, STATS)).toBe(7);
  });

  test('a changed file invalidates every namespace at once', () => {
    const entries = {};
    writeCached(entries, 'a.ts', 'language', 1, STATS, ['hit']);

    expect(
      readCached(entries, 'a.ts', 'language', 1, { mtimeMs: 2000, size: 250 }),
    ).toBeUndefined();
    expect(
      readCached(entries, 'a.ts', 'language', 1, { mtimeMs: 1000, size: 999 }),
    ).toBeUndefined();
  });

  test('an unknown namespace reads as missing rather than throwing', () => {
    const entries = {};
    writeCached(entries, 'a.ts', 'language', 1, STATS, []);

    expect(readCached(entries, 'a.ts', 'lines', 1, STATS)).toBeUndefined();
    expect(readCached(entries, 'missing.ts', 'language', 1, STATS)).toBeUndefined();
  });
});
