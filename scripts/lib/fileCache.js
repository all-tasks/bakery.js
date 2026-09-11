// Shared, local-only cache for checks that derive values from file contents.
//
// Entries are keyed by path and validated by (mtimeMs, size). While those match, the file has not
// changed, so *any* value derived from its content is still valid - which is what lets several
// checks share one file without knowing about each other. Each check stores its result under its
// own namespace, carrying its own version, so bumping one check's rules invalidates only that
// check's values.
//
// The file metadata lives under `file` and the per-check values under `checks`, so a namespace can
// never collide with a metadata key (an earlier flat layout let a check named `size` overwrite the
// file's own byte count, which silently made every one of its entries stale).
//
// Entry shape:
//   { "file": { "mtimeMs": 1, "size": 2 }, "checks": { "language": { "version": 1, "value": ... } } }
//
// Location: `.cache/file-cache.json` - git-ignored, never committed.
//
// Usage:
//   const entries = loadCache(ROOT);
//   const cached = readCached(entries, path, 'lines', VERSION, stats);
//   const value = cached ?? computeThen(writeCached(entries, path, 'lines', VERSION, stats, v));
//   saveCache(ROOT, entries);

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CACHE_FILE = join('.cache', 'file-cache.json');
const CACHE_FORMAT = 2;

/** Reads the cache, returning an empty one when it is missing, unreadable, or of another format. */
export function loadCache(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, CACHE_FILE), 'utf8'));
    if (parsed?.format !== CACHE_FORMAT || typeof parsed.entries !== 'object') return {};
    return parsed.entries;
  } catch {
    return {};
  }
}

/**
 * Returns the value `namespace` cached for this file, or undefined when there is none, when the
 * file changed since it was stored, or when it was stored under a different `version`.
 */
export function readCached(entries, relativePath, namespace, version, stats) {
  const file = entries[relativePath]?.file;
  if (!file || file.mtimeMs !== stats.mtimeMs || file.size !== stats.size) return undefined;

  const slot = entries[relativePath].checks?.[namespace];
  if (!slot || slot.version !== version) return undefined;
  return slot.value;
}

/** Stores one check's value, leaving the file metadata and every other namespace untouched. */
export function writeCached(entries, relativePath, namespace, version, stats, value) {
  const entry = entries[relativePath] ?? { checks: {} };
  entry.file = { mtimeMs: stats.mtimeMs, size: stats.size };
  entry.checks = entry.checks ?? {};
  entry.checks[namespace] = { version, value };
  entries[relativePath] = entry;
}

/** Persists the cache, dropping entries for files that no longer exist. */
export function saveCache(root, entries) {
  for (const relativePath of Object.keys(entries)) {
    if (!existsSync(join(root, relativePath))) delete entries[relativePath];
  }
  const path = join(root, CACHE_FILE);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ format: CACHE_FORMAT, entries }));
  } catch {
    // A cache that cannot be written is a performance problem, not a correctness one.
  }
}
