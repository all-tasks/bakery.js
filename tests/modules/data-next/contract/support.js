import { expect } from 'bun:test';

import { DataError } from '../../../../modules/data-next/index.js';

const userFields = {
  active: 'boolean',
  meta: 'json?',
  name: 'string',
  score: 'number?',
  tags: ['string'],
};

const userIndexes = [{ fields: ['name'], unique: true }];

function declareUsers(data, name = 'user') {
  return data.model(name, { fields: userFields, indexes: userIndexes });
}

function userInput(name, overrides = {}) {
  return { active: true, meta: null, name, score: null, tags: [], ...overrides };
}

/** Asserts the rejection is a real `DataError` carrying `code`, and returns it so a caller can keep
 *  asserting on the same error. Identity matters as much as the code: `DataError` is exported from
 *  the public barrel and is what an application's `instanceof` handler keys on, so a backend that
 *  rejects with a plain `Error` wearing a `code` property is not portable - and a `code`-only
 *  assertion cannot tell the two apart. */
async function expectDataError(promise, code) {
  const error = await promise.then(
    (value) => {
      throw new Error(`expected DataError "${code}", resolved with ${JSON.stringify(value)}`);
    },
    (reason) => reason,
  );
  expect(error).toBeInstanceOf(DataError);
  expect(error).toMatchObject({ code });
  return error;
}

/** Asserts a system timestamp is a generated epoch-millisecond reading (the documented portable
 *  shape - see modules/data-next/README.md). `undefined`, `null`, `0`, an ISO string and a
 *  hard-coded constant all fail here; comparing `updatedAt` to `createdAt` alone does not, because
 *  a backend that generates neither passes it with both `undefined`. */
function expectTimestamp(value) {
  expect(typeof value).toBe('number');
  expect(Number.isSafeInteger(value)).toBe(true);
  expect(value).toBeGreaterThan(Date.now() - 60_000);
  expect(value).toBeLessThanOrEqual(Date.now());
}

/** Waits for a real wall-clock edge, so a later write's `updatedAt` can be asserted to move
 *  strictly forward. `Date.now()` has millisecond resolution, so a create and an update issued
 *  inside one millisecond legitimately share a timestamp. This waits for the clock itself to tick
 *  rather than for a fixed budget: a backend that never restamps `updatedAt` fails however long it
 *  waits, and a slow machine only makes the loop exit sooner. */
async function advanceClock() {
  const start = Date.now();
  while (Date.now() === start) await new Promise((resolve) => setTimeout(resolve, 1));
}

export { advanceClock, declareUsers, expectDataError, expectTimestamp, userInput };
