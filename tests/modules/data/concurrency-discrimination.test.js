import { afterEach, expect, test } from 'bun:test';

import {
  collectConcurrentCommitEvidence,
  expectSingleWinner,
} from './contract/concurrency-context.js';
import { expectRetryableOpenFailure } from './contract/lifecycle.js';
import { advanceClock } from './contract/support.js';
import { createStore } from './sqlite-store.fixture.js';

const store = createStore('discrimination');

class IgnoredRevisionData {
  #data;

  constructor(data) {
    this.#data = data;
  }

  model(...arguments_) {
    const model = this.#data.model(...arguments_);
    return {
      create: (...args) => model.create(...args),
      findById: (...args) => model.findById(...args),
      updateById: (id, patch) => model.updateById(id, patch),
    };
  }

  open() {
    return this.#data.open();
  }

  close() {
    return this.#data.close();
  }
}

class UsableAfterFailedOpen {
  #data = store.createData();
  #failed = false;

  model(...arguments_) {
    return this.#data.model(...arguments_);
  }

  async open() {
    if (this.#failed) return;
    this.#failed = true;
    await this.#data.open();
    throw new Error('open reported failure after becoming usable');
  }

  close() {
    return this.#data.close();
  }
}

afterEach(() => {
  store.cleanup();
});

async function assertConcurrentCommit(createData) {
  const evidence = await collectConcurrentCommitEvidence({ createData });
  expectSingleWinner(evidence);
}

test('real sqlite gives one winner and one conflict across distinct Data handles', async () => {
  await assertConcurrentCommit(store.createData);
});

test('rejects a runner that returns the same Data handle twice', async () => {
  let shared;
  const createData = ({ key } = {}) => {
    shared ??= store.createData({ key });
    return shared;
  };

  await expect(assertConcurrentCommit(createData)).rejects.toThrow('Expected: not');
});

test('rejects an implementation that ignores expected revision', async () => {
  const createData = (options) => new IgnoredRevisionData(store.createData(options));
  await expect(assertConcurrentCommit(createData)).rejects.toThrow('Expected length: 1');
});

test('rejects a session left usable after open reports failure', async () => {
  await expect(
    expectRetryableOpenFailure({
      createOpenFailureCase: () => ({ data: new UsableAfterFailedOpen(), repair: async () => {} }),
      trackData: () => {},
    }),
  ).rejects.toThrow('expected DataError "not_connected", resolved with []');
});

test('fails within a deadline when the wall clock does not advance', async () => {
  const originalNow = Date.now;
  Date.now = () => 1;
  try {
    await expect(advanceClock()).rejects.toThrow('wall clock did not advance');
  } finally {
    Date.now = originalNow;
  }
}, 1_000);
