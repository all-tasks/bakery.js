import { describe, expect, test } from 'bun:test';

import { declareUsers, expectDataError, userInput } from './support.js';

function runLifecycleContract({ createData, createOpenFailureCase, name, trackData }) {
  describe(`${name} portable lifecycle contract`, () => {
    test('rejects model commands before open and after close', async () => {
      const data = createData();
      const users = declareUsers(data);
      await expectDataError(users.create(userInput('before-open')), 'not_connected');
      await data.open();
      await data.close();
      await expectDataError(users.findMany(), 'not_connected');
    });

    test('makes close idempotent', async () => {
      const data = createData();
      await data.open();
      await data.close();
      await data.close();
      await expectDataError(usersAfterClose(data).findMany(), 'not_connected');
    });

    test('returns to a retryable configured state after an open failure', async () => {
      const { data, repair } = createOpenFailureCase();
      trackData(data);
      const users = declareUsers(data);
      await expect(data.open()).rejects.toThrow();
      await repair();
      await data.open();
      await expect(users.findMany()).resolves.toEqual([]);
      await data.close();
      await expectDataError(users.findMany(), 'not_connected');
    });
  });
}

function usersAfterClose(data) {
  return declareUsers(data, `closed_${crypto.randomUUID().replaceAll('-', '')}`);
}

export { runLifecycleContract };
