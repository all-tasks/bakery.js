// Language policy contract (see docs.local/D0910-language-policy.md).
//
// `scripts/checkLanguage.js` is the gate; it fails `pre-commit` and CI on either rule:
// non-English *content* outside `docs.local/` and `*.zh-CN.*`, or a non-ASCII *filename* anywhere
// (ignored directories included). This test pins what a silent change could break - which paths
// are exempt, what counts as non-English, and what counts as a legal name - and asserts the
// repository is currently clean, so a stray character cannot ride along unnoticed.
//
// This file runs under `bun test` (see the `test:all` script in package.json), not Vitest.

import { describe, expect, test } from 'bun:test';
import {
  CJK_PATTERN,
  check,
  FILENAME_PATTERN,
  findFilenameViolations,
  findViolations,
  isAllowed,
} from '../../scripts/checkLanguage.js';

// Written as escapes on purpose: a literal here would violate the policy this file enforces.
const CHINESE = '\u4e2d\u6587';
const FULL_WIDTH_COLON = '\uff1a';

describe('architecture - language policy', () => {
  test('only docs.local/ and *.zh-CN.* are exempt', () => {
    expect(isAllowed('docs.local/anything.md')).toBe(true);
    expect(isAllowed('docs/design/README.zh-CN.md')).toBe(true);
    expect(isAllowed('README.zh-CN.md')).toBe(true);

    expect(isAllowed('AGENTS.md')).toBe(false);
    expect(isAllowed('modules/store/README.md')).toBe(false);
    expect(isAllowed('docs/design/README.md')).toBe(false);
    expect(isAllowed('scripts/checkLanguage.js')).toBe(false);
  });

  test('the pattern catches CJK but not ASCII escapes', () => {
    expect(CJK_PATTERN.test(CHINESE)).toBe(true);
    expect(CJK_PATTERN.test(`label${FULL_WIDTH_COLON} value`)).toBe(true);

    expect(CJK_PATTERN.test('plain us english')).toBe(false);
    expect(CJK_PATTERN.test("const s = '\\u4e2d\\u6587';")).toBe(false);
  });

  test('violations carry a line number and the offending text', () => {
    const hits = findViolations(`line one\nline two\n${CHINESE} here\n`);
    expect(hits).toEqual([{ line: 3, text: `${CHINESE} here` }]);
  });

  test('the filename rule accepts printable ASCII only', () => {
    expect(FILENAME_PATTERN.test('README.md')).toBe(true);
    expect(FILENAME_PATTERN.test('README.zh-CN.md')).toBe(true);
    expect(FILENAME_PATTERN.test('file name.md')).toBe(true);

    expect(FILENAME_PATTERN.test(`${CHINESE}.md`)).toBe(false);
    expect(FILENAME_PATTERN.test(`${FULL_WIDTH_COLON}.md`)).toBe(false);
    expect(FILENAME_PATTERN.test('tab\tname.md')).toBe(false);
  });

  test('filename violations are reported per path', () => {
    expect(findFilenameViolations(['a/b.md', `a/${CHINESE}.md`])).toEqual([`a/${CHINESE}.md`]);
  });

  test('the repository is clean: no non-English content, no non-ASCII filename', () => {
    const result = check({ useCache: true });
    expect(result.violations).toEqual([]);
    expect(result.filenameViolations).toEqual([]);
  });
});
