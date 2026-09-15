import { afterEach, describe, test } from 'bun:test';

import { expectDataError } from './support.js';

// F-1 (docs.local/R0911-data-next-inc9-fix3-codex-review.md, BLOCKER 1): a backend's own native
// escape hatch (`data.native`) can write values the portable write path (`encodeValue`) would have
// rejected outright - the storage layer underneath is a strictly larger value space than the
// portable `PortableValue` contract this suite pins everywhere else. Reading such a value back
// through the Model API must fail loudly (`invalid_data`), never cast or widen it through as if it
// had been legal all along. Every backend supplies `createNonPortableValueCase` - a non-finite
// number written through the raw driver, decoded strictly on the way back out.
function runNativeValuesContract({ createNonPortableValueCase, name }) {
  describe(`${name} native value contract`, () => {
    const instances = new Set();
    afterEach(async () => {
      await Promise.allSettled([...instances].map((data) => data.close()));
      instances.clear();
    });

    test('rejects a value written through the native escape hatch that falls outside the portable value contract', async () => {
      const { data, read } = await createNonPortableValueCase();
      instances.add(data);
      await expectDataError(read(), 'invalid_data');
    });
  });
}

export { runNativeValuesContract };
