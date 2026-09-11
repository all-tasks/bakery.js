// Behavior contract for modules/data-next/internal/lifecycle.ts's `DataLifecycle`: the state
// machine and the in-flight operation lease `withSession()` holds. Tested directly against the
// controller (unit-level correctness of the state machine itself) - the separate claim that a
// public `Data` operation actually uses this gating is covered end to end in data.test.js via the
// `internal/openers.js` fake-session seam, per the INC-2 fix-2 report.
//
// Framework: bun:test (not vitest, see vitest.config.js's `test.exclude`) - run with
//   bun test tests/modules/data-next/lifecycle.test.js

import { describe, expect, test } from 'bun:test';
import { DataError } from '../../../modules/data-next/errors.js';
import { DataLifecycle } from '../../../modules/data-next/internal/lifecycle.js';

function fakeSession(overrides = {}) {
  return {
    kind: 'sqlite',
    native: {},
    raw: {},
    bindModel: () => {
      throw new Error('not used in these tests');
    },
    close: async () => {},
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('DataLifecycle - initial state', () => {
  test('starts "configured"', () => {
    expect(new DataLifecycle().state).toBe('configured');
  });

  test('requireSession() throws DataError("not_connected") before open()', () => {
    const lifecycle = new DataLifecycle();
    expect(() => lifecycle.requireSession()).toThrow(DataError);
    try {
      lifecycle.requireSession();
    } catch (error) {
      expect(error.code).toBe('not_connected');
    }
  });

  test('withSession() throws DataError("not_connected") before open()', async () => {
    const lifecycle = new DataLifecycle();
    await expect(lifecycle.withSession(async (session) => session)).rejects.toThrow(DataError);
  });
});

describe('DataLifecycle - open()', () => {
  test('transitions configured -> open and installs the session', async () => {
    const lifecycle = new DataLifecycle();
    const session = fakeSession();
    const returned = await lifecycle.open(async () => session);
    expect(lifecycle.state).toBe('open');
    expect(returned).toBe(session);
    expect(lifecycle.requireSession()).toBe(session);
  });

  test('a rejected establish() leaves the controller "configured", not stuck "opening"', async () => {
    const lifecycle = new DataLifecycle();
    await expect(
      lifecycle.open(async () => {
        throw new Error('connection refused');
      }),
    ).rejects.toThrow('connection refused');
    expect(lifecycle.state).toBe('configured');
  });

  test('a synchronous establish() throw rolls back and permits another open()', async () => {
    const lifecycle = new DataLifecycle();
    const session = fakeSession();

    await expect(
      lifecycle.open(() => {
        throw new Error('synchronous connection failure');
      }),
    ).rejects.toThrow('synchronous connection failure');
    expect(lifecycle.state).toBe('configured');
    expect(() => lifecycle.requireSession()).toThrow(DataError);

    await expect(lifecycle.open(async () => session)).resolves.toBe(session);
    expect(lifecycle.state).toBe('open');
    expect(lifecycle.requireSession()).toBe(session);
  });

  test('calling open() again once open throws a plain Error, not DataError', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () => fakeSession());
    await expect(lifecycle.open(async () => fakeSession())).rejects.toThrow(/already open/);
    try {
      await lifecycle.open(async () => fakeSession());
    } catch (error) {
      expect(error).not.toBeInstanceOf(DataError);
    }
  });

  test('open() after close() throws - close() is terminal', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () => fakeSession());
    await lifecycle.close();
    await expect(lifecycle.open(async () => fakeSession())).rejects.toThrow(/already closed/);
  });
});

describe('DataLifecycle - close()', () => {
  test('close() before any open() resolves and moves straight to "closed"', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.close();
    expect(lifecycle.state).toBe('closed');
  });

  test('close() releases the session and is idempotent', async () => {
    const lifecycle = new DataLifecycle();
    let closeCalls = 0;
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          closeCalls += 1;
        },
      }),
    );

    await lifecycle.close();
    await lifecycle.close();

    expect(lifecycle.state).toBe('closed');
    expect(closeCalls).toBe(1);
  });

  test('a second close() call while the first is in flight joins the same attempt', async () => {
    const lifecycle = new DataLifecycle();
    let closeCalls = 0;
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          closeCalls += 1;
        },
      }),
    );

    const [first, second] = await Promise.all([lifecycle.close(), lifecycle.close()]);
    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(closeCalls).toBe(1);
  });

  test('requireSession() and withSession() throw DataError("not_connected") once closed', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () => fakeSession());
    await lifecycle.close();
    expect(() => lifecycle.requireSession()).toThrow(DataError);
    await expect(lifecycle.withSession(async (session) => session)).rejects.toThrow(DataError);
  });
});

describe('DataLifecycle - close() during opening (BLOCKER-2)', () => {
  test('close() while opening does not throw; it waits for establish() then closes', async () => {
    const lifecycle = new DataLifecycle();
    const establishGate = deferred();
    let sessionClosed = false;

    const openPromise = lifecycle.open(async () => {
      await establishGate.promise;
      return fakeSession({
        close: async () => {
          sessionClosed = true;
        },
      });
    });
    expect(lifecycle.state).toBe('opening');

    const closePromise = lifecycle.close();
    expect(sessionClosed).toBe(false);

    establishGate.resolve();
    await openPromise;
    await closePromise;

    expect(sessionClosed).toBe(true);
    expect(lifecycle.state).toBe('closed');
  });

  test('close() while opening reaches "closed" (not stuck) if establish() fails', async () => {
    const lifecycle = new DataLifecycle();
    const establishGate = deferred();

    const openPromise = lifecycle.open(async () => {
      await establishGate.promise;
      throw new Error('connection refused');
    });
    const closePromise = lifecycle.close();

    establishGate.reject(new Error('connection refused'));
    await expect(openPromise).rejects.toThrow('connection refused');
    await closePromise;

    expect(lifecycle.state).toBe('closed');
  });

  test('a second close() call while waiting out opening joins the same attempt', async () => {
    const lifecycle = new DataLifecycle();
    const establishGate = deferred();
    let closeCalls = 0;

    const openPromise = lifecycle.open(async () => {
      await establishGate.promise;
      return fakeSession({
        close: async () => {
          closeCalls += 1;
        },
      });
    });

    const [closeA, closeB] = [lifecycle.close(), lifecycle.close()];
    establishGate.resolve();
    await openPromise;
    await Promise.all([closeA, closeB]);

    expect(closeCalls).toBe(1);
    expect(lifecycle.state).toBe('closed');
  });
});

describe('DataLifecycle - close() failure still reaches a terminal state (BLOCKER-2)', () => {
  test('a rejected session.close() still ends at state "closed"', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          throw new Error('driver close failed');
        },
      }),
    );

    await expect(lifecycle.close()).rejects.toThrow('driver close failed');
    expect(lifecycle.state).toBe('closed');
  });

  test('a close() call after a failed close() is an idempotent no-op', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          throw new Error('driver close failed');
        },
      }),
    );

    await expect(lifecycle.close()).rejects.toThrow('driver close failed');
    await expect(lifecycle.close()).resolves.toBeUndefined();
    expect(lifecycle.state).toBe('closed');
  });

  test('concurrent close() calls against a failing driver share the same rejection', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          throw new Error('driver close failed');
        },
      }),
    );

    const results = await Promise.allSettled([lifecycle.close(), lifecycle.close()]);
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('rejected');
    expect(lifecycle.state).toBe('closed');
  });
});

describe('DataLifecycle - withSession() gates and drains (BLOCKER-1 controller-level unit test)', () => {
  test('close() rejects new withSession() calls immediately but waits for the held one', async () => {
    const lifecycle = new DataLifecycle();
    let sessionClosed = false;
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          sessionClosed = true;
        },
      }),
    );

    const operationGate = deferred();
    const operationPromise = lifecycle.withSession(async () => {
      await operationGate.promise;
      return 'done';
    });

    const closePromise = lifecycle.close();
    expect(lifecycle.state).toBe('closing');
    await expect(lifecycle.withSession(async (session) => session)).rejects.toThrow(DataError);
    expect(sessionClosed).toBe(false);

    operationGate.resolve();
    expect(await operationPromise).toBe('done');
    await closePromise;

    expect(sessionClosed).toBe(true);
    expect(lifecycle.state).toBe('closed');
  });

  test('a throwing operation still releases its lease, so close() can complete', async () => {
    const lifecycle = new DataLifecycle();
    let sessionClosed = false;
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          sessionClosed = true;
        },
      }),
    );

    await expect(
      lifecycle.withSession(async () => {
        throw new Error('operation boom');
      }),
    ).rejects.toThrow('operation boom');

    await lifecycle.close();
    expect(sessionClosed).toBe(true);
    expect(lifecycle.state).toBe('closed');
  });
});
