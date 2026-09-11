#!/usr/bin/env bun
// Language policy check. Two rules, with deliberately different scopes:
//
//   1. CONTENT - everything committed to this repository is US English, except everything under
//      `docs.local/` and files whose name carries an explicit marker segment (`README.zh-CN.md`).
//      CJK text (Chinese/Japanese/Korean, including full-width and ideographic punctuation)
//      anywhere else is a violation. CJK used as *data* rather than prose - a test asserting
//      Unicode handling, for instance - must be written with escapes (`'\u4e2d'`), which is also
//      the usual convention.
//      Scope: versioned files. Git-ignored paths (`.local/`, `.cache/`) are never read, because
//      they reach no commit, no CI run, and no release.
//
//   2. FILENAMES - every file and directory name is plain ASCII, wherever it lives, `.local/`
//      included. A name is an identifier: it gets pasted into commands, links and shell globs, so
//      it stays English even where the content is allowed to be Chinese.
//      Scope: the whole working tree, minus generated and vendored directories.
//
// A cache keyed on (path, mtime, size) lives at `.cache/language-check.json` - local only, never
// committed (`.cache/` is ignored). Unchanged files are reported from the cache without being
// read again. Pass `--no-cache` to force a full re-read. The filename walk is cheap enough to
// run every time and is not cached.
//
// Usage:
//   bun scripts/checkLanguage.js              check, using the local cache
//   bun scripts/checkLanguage.js --no-cache   ignore the cache and re-read every file
//   bun scripts/checkLanguage.js --json       machine-readable result

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCache, readCached, saveCache, writeCached } from './lib/fileCache.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Bump when the CJK pattern or the allow-list changes; only this check's cached values drop. */
const CONTENT_NAMESPACE = 'language';
const CONTENT_VERSION = 1;

const MAX_FILE_BYTES = 1_000_000;
const MAX_REPORTS_PER_FILE = 3;

/** Directories whose contents are allowed to be non-English. */
export const ALLOWED_PREFIXES = ['docs.local/'];

/** Filename segment that marks a file as exempt, e.g. `README.zh-CN.md`. */
export const ALLOWED_MARKER = '.zh-CN.';

/**
 * CJK ranges: radicals, symbols and punctuation, kana, ideographs (incl. extensions and
 * compatibility forms), half/full-width forms, and Hangul syllables.
 */
export const CJK_PATTERN =
  /[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\uac00-\ud7af]/;

/** Large binary or generated files: never hand-edited, so never worth scanning. */
const SKIPPED_FILES = new Set(['bun.lockb', 'tsconfig.tsbuildinfo']);

/** Directories the filename walk never enters: generated, vendored, or tool state. */
const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  'coverage',
  'dist',
  '.cache',
  '.codebase-memory',
  '.superpowers',
]);

/** A name must be printable ASCII: no CJK, no full-width forms, no control characters. */
export const FILENAME_PATTERN = /^[\x20-\x7e]+$/;

export function isAllowed(relativePath) {
  if (ALLOWED_PREFIXES.some((prefix) => relativePath.startsWith(prefix))) return true;
  return relativePath.includes(ALLOWED_MARKER);
}

/** Returns every offending line, capped so one noisy file cannot flood the report. */
export function findViolations(text) {
  const hits = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!CJK_PATTERN.test(line)) continue;
    hits.push({ line: index + 1, text: line.trim().slice(0, 100) });
    if (hits.length >= MAX_REPORTS_PER_FILE) break;
  }
  return hits;
}

/** Tracked plus untracked-but-not-ignored files, so `.gitignore` stays the single source of truth. */
function listFiles() {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.status !== 0 || result.error) {
    throw new Error(`git ls-files failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout.split('\0').filter(Boolean).sort();
}

/**
 * Every path in the working tree, git-ignored ones included, so the filename rule also covers
 * `.local/`. Generated and vendored directories are never entered.
 */
function listWorkspacePaths() {
  const found = [];
  const pending = [''];
  while (pending.length > 0) {
    const dir = pending.pop() ?? '';
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const relativePath = dir ? `${dir}/${entry.name}` : entry.name;
      found.push(relativePath);
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) pending.push(relativePath);
    }
  }
  return found.sort();
}

/** Paths whose basename breaks the ASCII rule. */
export function findFilenameViolations(paths) {
  return paths.filter((path) => !FILENAME_PATTERN.test(path.slice(path.lastIndexOf('/') + 1)));
}

/** Reads a file as text, or returns null when it is binary or unreadable. */
function readText(path) {
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    return null;
  }
  if (buffer.includes(0)) return null;
  return buffer.toString('utf8');
}

/**
 * Inspects one file, reusing the cached verdict when the file has not changed since it was stored.
 * Returns null for anything that should be skipped outright.
 */
function inspectFile(relativePath, cache) {
  const absolute = join(ROOT, relativePath);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null;

  const cached = readCached(cache, relativePath, CONTENT_NAMESPACE, CONTENT_VERSION, stats);
  if (cached !== undefined) return { violations: cached, cached: true };

  const text = readText(absolute);
  if (text === null) return null;

  const violations = findViolations(text);
  writeCached(cache, relativePath, CONTENT_NAMESPACE, CONTENT_VERSION, stats, violations);
  return { violations, cached: false };
}

export function check({ useCache = true } = {}) {
  const files = listFiles();
  const cache = useCache ? loadCache(ROOT) : {};
  const violations = [];
  let read = 0;
  let hits = 0;

  for (const relativePath of files) {
    if (isAllowed(relativePath) || SKIPPED_FILES.has(relativePath)) continue;

    const result = inspectFile(relativePath, cache);
    if (result === null) continue;

    if (result.violations.length > 0) {
      violations.push({ path: relativePath, violations: result.violations });
    }
    if (result.cached) hits += 1;
    else read += 1;
  }

  if (useCache) saveCache(ROOT, cache);

  return {
    scanned: files.length,
    read,
    cached: hits,
    violations,
    filenameViolations: findFilenameViolations(listWorkspacePaths()),
  };
}

function reportFilenames(paths) {
  for (const path of paths) {
    console.log(`\n  ${path}\n    filename is not ASCII - rename it to English`);
  }
}

function reportContent(violations) {
  for (const violation of violations) {
    console.log(`\n  ${violation.path}`);
    for (const hit of violation.violations) {
      console.log(`    ${hit.line}: ${hit.text}`);
    }
  }
}

function report(result) {
  const count = result.violations.length + result.filenameViolations.length;
  console.log(
    `language policy — ${result.scanned} files, ${result.read} read, ${result.cached} cached, ${count} violating`,
  );
  reportFilenames(result.filenameViolations);
  reportContent(result.violations);
  if (count > 0) {
    console.log(
      '\nContent may be renamed to *.zh-CN.* or moved under docs.local/; filenames are always English.',
    );
  }
}

function main(argv) {
  const useCache = !argv.includes('--no-cache');
  const result = check({ useCache });

  if (argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    report(result);
  }
  return result.violations.length + result.filenameViolations.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
