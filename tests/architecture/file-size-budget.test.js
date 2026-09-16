// File-size budget contract (see docs.local/D0910-file-size-budget.md).
//
// Biome already fails a build when a file or function outgrows its budget, but Biome can only
// pass or fail - it cannot express "this oversize file is known, frozen debt" or "this threshold
// must not be quietly relaxed". Those two things are asserted here, so that:
//
//   1. nothing ever reaches the 2048-line red line (no exemption can excuse it);
//   2. the set of oversize files is exactly the frozen set - a new oversize file fails, and so
//      does a stale entry once a file has been split back under its limit (the ratchet only
//      turns one way);
//   3. each frozen file actually carries the `biome-ignore` marker that silences Biome;
//   4. biome.json still enforces the documented thresholds, including the test-directory
//      override, so weakening the gate requires editing this test too.
//
// This file runs under `bun test` (see the `test:all` script in package.json), not Vitest.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FUNCTION_LIMITS, HARD_MAX, LIMITS, scan } from '../../scripts/checkSize.js';

const ROOT = join(import.meta.dir, '..', '..');
const entries = scan();

/**
 * Files whose oversize is accepted, frozen at their current size. Shrink a file below its limit
 * and remove its entry here (and its `biome-ignore` marker) in the same change.
 *
 * The set is empty today: the two entries it used to carry (`modules/data/dialects/sqlite.ts` and
 * `tests/modules/data/suite.js`) belonged to the retired data implementation and left the tree
 * with it. A non-empty entry here is debt, not a licence - add one only for a file that genuinely
 * predates the budget.
 */
const FROZEN = new Set([]);

describe('architecture - file size budget', () => {
  test('nothing reaches the 2048-line red line', () => {
    const overRedLine = entries
      .filter((entry) => entry.lines > HARD_MAX)
      .map((entry) => `${entry.path} (${entry.lines} lines)`);
    expect(overRedLine).toEqual([]);
  });

  test('the oversize set is exactly the frozen set', () => {
    const oversize = entries
      .filter((entry) => entry.lines > entry.limit)
      .map((entry) => entry.path)
      .sort();
    expect(oversize).toEqual([...FROZEN].sort());
  });

  test('neither the frozen files nor their markers may be stale', () => {
    const withoutMarker = entries
      .filter((entry) => entry.lines > entry.limit && !entry.explicit)
      .map((entry) => `${entry.path} is over ${entry.limit} lines without a biome-ignore marker`);
    expect(withoutMarker).toEqual([]);

    const staleMarker = entries
      .filter((entry) => entry.explicit && entry.lines <= entry.limit)
      .map((entry) => `${entry.path} fits within ${entry.limit} lines but still carries a marker`);
    expect(staleMarker).toEqual([]);
  });

  test('biome.json enforces the documented thresholds', () => {
    const { linter, overrides } = JSON.parse(readFileSync(join(ROOT, 'biome.json'), 'utf8'));
    const rules = linter.rules;

    expect(rules.style.noExcessiveLinesPerFile.options.maxLines).toBe(LIMITS.source);
    expect(rules.complexity.noExcessiveLinesPerFunction.options.maxLines).toBe(
      FUNCTION_LIMITS.maxLines,
    );
    expect(rules.complexity.noExcessiveCognitiveComplexity.options.maxAllowedComplexity).toBe(
      FUNCTION_LIMITS.maxComplexity,
    );

    const testOverride = overrides.find((override) => override.includes.includes('tests/**'));
    expect(testOverride).toBeDefined();
    expect(testOverride.linter.rules.style.noExcessiveLinesPerFile.options.maxLines).toBe(
      LIMITS.test,
    );
  });
});
