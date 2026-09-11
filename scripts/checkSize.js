#!/usr/bin/env bun
// File-size budget report for bakery.js.
//
// The enforced gate is Biome (see `style/noExcessiveLinesPerFile`,
// `complexity/noExcessiveLinesPerFunction`, `complexity/noExcessiveCognitiveComplexity` in
// biome.json). This script is the *measurement* side: it prints the five-level distribution and
// tracks the frozen exemptions, which Biome itself cannot express (it only passes or fails).
//
// Line counting here is plain physical lines (trailing blank lines dropped), i.e. what `wc -l`
// reports. Biome counts a little lower for files carrying large block comments, so a file sitting
// exactly on a boundary is resolved by Biome, not by this report. See
// docs.local/D0910-file-size-budget.md for the rationale.
//
// Every mode doubles as the gate: the process exits non-zero when a file is over its hard limit
// without an exemption marker, or past the 2048-line red line. There is no separate check mode.
//
// Usage:
//   bun scripts/checkSize.js            distribution + exemption tracking (human output)
//   bun scripts/checkSize.js --json     machine-readable output (exits non-zero on failure too)
//   bun scripts/checkSize.js --ratchet  exemptions only, flagging ones ready to be removed
//   bun scripts/checkSize.js --no-cache ignore the shared cache and re-measure every file
//
// Measurements are cached in `.cache/file-cache.json`, shared with the language check; see
// scripts/lib/fileCache.js.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCache, readCached, saveCache, writeCached } from './lib/fileCache.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Five-level scale, in ascending order of severity. `max` is the inclusive upper bound. */
export const LEVELS = [
  { id: 'excellent', max: 256 },
  { id: 'acceptable', max: 512 },
  { id: 'warning', max: 1024 },
  { id: 'critical', max: 2048 },
  { id: 'disaster', max: Number.POSITIVE_INFINITY },
];

/** Hard limits: source files must stay at or below 512 lines, tests at or below 1024. */
export const LIMITS = { source: 512, test: 1024 };

/** Function-level budget Biome enforces for source files (tests are exempt from the length one). */
export const FUNCTION_LIMITS = { maxLines: 64, maxComplexity: 16 };

/** Absolute red line: nothing may ever reach this, exempt or not. */
export const HARD_MAX = 2048;

/** Bump when the measurement changes; only the size check's cached values drop. */
const SIZE_NAMESPACE = 'lines';
const SIZE_VERSION = 1;

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'coverage',
  'dist',
  '.husky',
  '.local',
  'docs.local',
  '.codebase-memory',
  '.superpowers',
]);

const EXTENSIONS = ['.ts', '.js', '.mjs', '.cjs', '.tsx', '.jsx'];

const SUPPRESSION_MARKER = 'biome-ignore lint/style/noExcessiveLinesPerFile';

function isSourceFile(name) {
  return EXTENSIONS.some((extension) => name.endsWith(extension)) && !name.endsWith('.d.ts');
}

function collectFiles(directory = ROOT, collected = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) collectFiles(path, collected);
    } else if (isSourceFile(entry.name)) {
      collected.push(path);
    }
  }
  return collected;
}

/**
 * Measures a file's content: its physical line count (trailing blank lines dropped) and whether it
 * carries a file-level `biome-ignore` marker, which means the oversize is known, frozen debt. Only
 * a real comment line counts - matching the bare substring would also flag this script, which
 * merely mentions the marker in a string constant.
 */
function measure(text) {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end -= 1;
  const explicit = lines.some((line) => line.trimStart().startsWith(`// ${SUPPRESSION_MARKER}`));
  return { lines: end, explicit };
}

/** Measures one file, reusing both numbers when it has not changed since they were stored. */
function measureFile(file, relativePath, cache) {
  const stats = statSync(file);
  const cached = readCached(cache, relativePath, SIZE_NAMESPACE, SIZE_VERSION, stats);
  if (cached !== undefined) return cached;

  const measured = measure(readFileSync(file, 'utf8'));
  writeCached(cache, relativePath, SIZE_NAMESPACE, SIZE_VERSION, stats, measured);
  return measured;
}

export function scopeOf(relativePath) {
  return relativePath.startsWith(`tests${sep}`) || relativePath.startsWith('tests/')
    ? 'test'
    : 'source';
}

export function levelOf(lineCount) {
  return LEVELS.find((level) => lineCount <= level.max);
}

export function scan({ useCache = true } = {}) {
  const cache = useCache ? loadCache(ROOT) : {};
  const entries = collectFiles().map((file) => {
    const path = relative(ROOT, file).split(sep).join('/');
    const { lines, explicit } = measureFile(file, path, cache);
    const scope = scopeOf(path);
    return {
      path,
      lines,
      scope,
      limit: LIMITS[scope],
      level: levelOf(lines).id,
      explicit,
      overLimit: lines > LIMITS[scope],
      overHardMax: lines > HARD_MAX,
    };
  });

  if (useCache) saveCache(ROOT, cache);
  return entries.sort((a, b) => b.lines - a.lines);
}

export function summarize(entries) {
  const byLevel = Object.fromEntries(LEVELS.map((level) => [level.id, { source: 0, test: 0 }]));
  for (const entry of entries) byLevel[entry.level][entry.scope] += 1;
  const overLimit = entries.filter((entry) => entry.overLimit && !entry.explicit);
  const overHardMax = entries.filter((entry) => entry.overHardMax);
  return { byLevel, overLimit, overHardMax, total: entries.length };
}

function pad(text, width) {
  return String(text).padEnd(width);
}

function padStart(text, width) {
  return String(text).padStart(width);
}

function levelRange(level, index) {
  if (index === 0) return `≤${level.max}`;
  const previous = LEVELS[index - 1].max;
  if (level.max === Number.POSITIVE_INFINITY) return `>${previous}`;
  return `${previous + 1}–${level.max}`;
}

function printDistribution(entries) {
  const { byLevel, total } = summarize(entries);
  console.log('level        range          source   test   total');
  console.log('-'.repeat(52));
  LEVELS.forEach((level, index) => {
    const counts = byLevel[level.id];
    const subtotal = counts.source + counts.test;
    console.log(
      `${pad(level.id, 12)} ${pad(levelRange(level, index), 14)} ${padStart(counts.source, 6)} ${padStart(counts.test, 6)} ${padStart(subtotal, 7)}`,
    );
  });
  console.log('-'.repeat(52));
  const sourceTotal = entries.filter((entry) => entry.scope === 'source').length;
  console.log(
    `${pad('total', 12)} ${pad('', 14)} ${padStart(sourceTotal, 6)} ${padStart(total - sourceTotal, 6)} ${padStart(total, 7)}`,
  );
}

function printOversize(entries, { ratchetOnly = false } = {}) {
  const oversize = entries.filter((entry) => entry.overLimit);
  if (!ratchetOnly) {
    const { overLimit, overHardMax } = summarize(entries);
    console.log('\nOver hard limit (source >512, tests >1024):');
    if (oversize.length === 0) {
      console.log('  (none)');
    }
    for (const entry of oversize) {
      const tag = entry.explicit ? '[exempt]' : '[BLOCKING]';
      console.log(
        `  ${pad(tag, 11)} ${pad(entry.path, 46)} ${padStart(entry.lines, 5)} (${LIMITS[entry.scope]})`,
      );
    }
    if (overLimit.length > 0 || overHardMax.length > 0) {
      console.log(
        `\n!! ${overLimit.length} file(s) over the limit without an exemption marker, ${overHardMax.length} over the ${HARD_MAX} red line`,
      );
    }
    return;
  }
  console.log('Exemption ratchet:');
  for (const entry of oversize.filter((item) => item.explicit)) {
    const remaining = entry.lines - LIMITS[entry.scope];
    const ready = entry.lines <= LIMITS[entry.scope];
    const note = ready
      ? '-> within limit now, REMOVE the biome-ignore marker'
      : `(${remaining} line(s) over)`;
    console.log(`  ${pad(entry.path, 46)} ${padStart(entry.lines, 5)} ${note}`);
  }
}

function report(entries, { ratchetOnly = false } = {}) {
  console.log(
    `bakery.js file-size budget — ${entries.length} files (target ≤512, hard ≤1024, red line ${HARD_MAX})\n`,
  );
  printDistribution(entries);
  printOversize(entries, { ratchetOnly });
}

function main(argv) {
  const entries = scan({ useCache: !argv.includes('--no-cache') });
  const summary = summarize(entries);

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ entries, summary }, null, 2));
  } else {
    report(entries, { ratchetOnly: argv.includes('--ratchet') });
  }

  if (summary.overLimit.length === 0 && summary.overHardMax.length === 0) return 0;

  console.error(
    `\nFAIL: ${summary.overLimit.length} oversize file(s) without an exemption marker, ${summary.overHardMax.length} beyond the red line`,
  );
  return 1;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
