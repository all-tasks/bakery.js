import { afterEach, describe, test } from 'bun:test';

import { expectDataError } from './support.js';

// F-2 (docs.local/R0911-data-next-inc9-fix3-codex-review.md, BLOCKER 2, coordinator ruling
// direction): a *declared, non-nullable* unique index is created as a full index with no partial
// predicate. If the live index is later quietly substituted for one that is otherwise identical
// (same fields, same uniqueness) but carries a partial predicate, that is schema drift - a partial
// index enforces uniqueness over a strict subset of rows, which is not what was declared. Every
// backend supplies `createIndexSubstituteDriftCase`.
function runIndexSubstitutionContract({ createIndexSubstituteDriftCase, name }) {
  describe(`${name} index substitution contract`, () => {
    const instances = new Set();
    afterEach(async () => {
      await Promise.allSettled([...instances].map((data) => data.close()));
      instances.clear();
    });

    test('rejects a full unique index quietly substituted with an equivalent partial index', async () => {
      const { data, declareModel } = await createIndexSubstituteDriftCase();
      instances.add(data);
      const model = declareModel(data);
      await data.open();
      await expectDataError(model.findMany(), 'schema_drift');
    });
  });
}

export { runIndexSubstitutionContract };
