import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

describe('module "router" - globMerge integration (real Bun)', () => {
  test('loads visible modules and a literal path without hidden files', () => {
    const script = join(process.cwd(), 'tests/modules/router/globmerge-real.ts');
    const output = execFileSync('bun', [script], { cwd: process.cwd(), encoding: 'utf8' });
    const result = JSON.parse(output.trim().split('\n').pop());

    expect(result.globbed).toEqual(['GET:/nested', 'GET:/visible']);
    expect(result.literal).toEqual(['GET:/visible']);
  });
});
