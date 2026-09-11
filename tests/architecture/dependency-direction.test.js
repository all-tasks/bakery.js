// Dependency-direction assertions (P1-4, review §7.3). These are cheap, dependency-free structural
// checks that catch the class of regression a type-checker cannot see: a module reaching into
// another module's private files, or `lib/` depending on `modules/`.
//
// Two rules are enforced, plus one channel-discipline rule for permission:
//   1. `lib/**` must not import `#modules/**` - core must stay independent of the module layer.
//   2. `modules/<a>/**` must not deep-import `modules/<b>/<file>` - only `#modules/<b>`, which
//      resolves to that module's published barrel (`package.json` `imports` maps `#modules/*` to
//      `./modules/*/index.ts`).
//   3. `modules/permission/**` must not use data's escape hatches (`db()`, raw handles,
//      transactions) - permission is restricted to channel one.
//
// Pre-existing violations live in ALLOWLIST with the reason they are tolerated, so a new violation
// fails while a known, frozen-zone one does not.

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

const ALLOWLIST = new Map([
  [
    'lib/types.ts',
    new Set(['#modules/router']), // frozen zone: type-only `Route` reference, pre-dates this rule
  ],
]);

function collectSourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...collectSourceFiles(path));
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
  return files;
}

function moduleSpecifiers(source) {
  return [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
}

function allowedFor(file) {
  return ALLOWLIST.get(file) ?? new Set();
}

describe('architecture - dependency direction', () => {
  test('lib never imports the module layer', () => {
    const violations = [];
    for (const file of collectSourceFiles('lib')) {
      for (const specifier of moduleSpecifiers(readFileSync(join(ROOT, file), 'utf8'))) {
        if (!specifier.startsWith('#modules')) continue;
        if (allowedFor(file).has(specifier)) continue;
        violations.push(`${file} -> ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('a module only reaches another module through its published barrel', () => {
    const violations = [];
    for (const file of collectSourceFiles('modules')) {
      for (const specifier of moduleSpecifiers(readFileSync(join(ROOT, file), 'utf8'))) {
        // `#modules/<name>/<file>` is a deep import; `#modules/<name>` is the barrel.
        if (!/^#modules\/[^/'"]+\/.+/.test(specifier)) continue;
        if (allowedFor(file).has(specifier)) continue;
        violations.push(`${file} -> ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('permission stays on data channel one', () => {
    const violations = [];
    for (const file of collectSourceFiles('modules/permission')) {
      const source = readFileSync(join(ROOT, file), 'utf8');
      for (const match of source.matchAll(/\b(?:db|raw|transaction)\s*\(/g)) {
        violations.push(`${relative(ROOT, join(ROOT, file))}: ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
