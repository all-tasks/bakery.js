import { describe, expect, test } from 'bun:test';

import { close, declareUsers, expectDataError, userInput } from './support.js';

function runLifecycleContract({ createData, capabilities, name }) {
  describe(`${name} portable lifecycle contract`, () => {
    test('rejects model commands before open and after close', async () => {
      const data = createData();
      const users = declareUsers(data);
      await expectDataError(users.create(userInput('before-open')), 'not_connected');
      await data.open();
      await close(data);
      await expectDataError(users.findMany(), 'not_connected');
    });

    test('makes close idempotent', async () => {
      const data = createData();
      await data.open();
      await close(data);
      await close(data);
      expect(data.state).toBe('closed');
    });

    test('returns to a retryable configured state after an open failure', async () => {
      if (!capabilities.openFailureRetry) {
        console.info(`[${name}] skipped open-failure retry: backend factory did not provide it`);
        return;
      }
      const { data, repair } = capabilities.openFailureRetry();
      await expect(data.open()).rejects.toThrow();
      expect(data.state).toBe('configured');
      await repair();
      await data.open();
      expect(data.state).toBe('open');
      await close(data);
    });
  });
}

export { runLifecycleContract };
