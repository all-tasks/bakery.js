// "postgres/mongo are pure declarations" - moved out of tests/modules/data/suite.js's per-dialect
// compliance suite (D-01). It was previously run inside `runDialectSuite()`, once per dialect,
// even though it always registers its own fresh 'pg'/'mg' names and asserts a fact that has
// nothing to do with which dialect the enclosing suite run is currently exercising - looping it
// per-dialect just ran the exact same assertion three times. Worse, it permanently asserts
// postgres/mongo as `unsupported`, which stops being true the moment their Phase 2 `Dialect`
// implementations land (see modules/data/README.md's roadmap) - at that point this file, not
// suite.js, is what needs to change.
//
// Framework: bun:test (not vitest) - run with
//   bun test tests/modules/data/declaration.test.js

import { describe, expect, test } from 'bun:test';
import Data from '#modules/data';

describe('module "data" - postgres/mongo are declaration-only in Phase 1', () => {
  test('register()/connect(): postgres and mongo are pure declarations - connect()/use throws unsupported, no driver is imported', async () => {
    const data = new Data();
    expect(() =>
      data.register('pg', { dialect: 'postgres', url: 'postgres://example.invalid' }),
    ).not.toThrow();
    expect(() =>
      data.register('mg', {
        dialect: 'mongo',
        url: 'mongodb://example.invalid',
        database: 'd',
      }),
    ).not.toThrow();

    await expect(data.connect('pg')).rejects.toMatchObject({ code: 'unsupported' });
    await expect(data.connect('mg')).rejects.toMatchObject({ code: 'unsupported' });
    await expect(data.db('pg').raw.sql('select 1')).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});
