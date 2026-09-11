// Behavior contract for modules/data-next/internal/lifecycle.ts's `DataLifecycle`: the state
// machine, in-flight operation leases, and `closeWith` registration/deregistration timing. Tested
// directly against the controller (not through `Data`) since INC-2's `Data` has no operation that
// itself holds a lease long enough to observe draining - see the module's INC-2 report.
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

  test('acquireLease() throws DataError("not_connected") before open()', () => {
    const lifecycle = new DataLifecycle();
    expect(() => lifecycle.acquireLease()).toThrow(DataError);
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

  test('requireSession() and acquireLease() throw DataError("not_connected") once closed', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () => fakeSession());
    await lifecycle.close();
    expect(() => lifecycle.requireSession()).toThrow(DataError);
    expect(() => lifecycle.acquireLease()).toThrow(DataError);
  });
});

describe('DataLifecycle - in-flight leases gate close()', () => {
  test('close() rejects new leases immediately but waits for the held one to release', async () => {
    const lifecycle = new DataLifecycle();
    let sessionClosed = false;
    await lifecycle.open(async () =>
      fakeSession({
        close: async () => {
          sessionClosed = true;
        },
      }),
    );

    const release = lifecycle.acquireLease();

    const closePromise = lifecycle.close();
    expect(lifecycle.state).toBe('closing');
    expect(() => lifecycle.acquireLease()).toThrow(DataError);
    expect(sessionClosed).toBe(false);

    release();
    await closePromise;

    expect(sessionClosed).toBe(true);
    expect(lifecycle.state).toBe('closed');
  });

  test('releasing an already-released lease is a safe no-op', async () => {
    const lifecycle = new DataLifecycle();
    await lifecycle.open(async () => fakeSession());
    const release = lifecycle.acquireLease();
    release();
    expect(() => release()).not.toThrow();
    await lifecycle.close();
  });
});

describe('DataLifecycle - closeWith', () => {
  function fakeHost() {
    const listeners = new Set();
    return {
      addEventListener: (type, listener) => {
        expect(type).toBe('close');
        listeners.add(listener);
      },
      removeEventListener: (type, listener) => {
        expect(type).toBe('close');
        listeners.delete(listener);
      },
      dispatchClose: () => {
        for (const listener of listeners) {
          listener();
        }
      },
      get size() {
        return listeners.size;
      },
    };
  }

  test('registers only after a successful open(), not before', async () => {
    const lifecycle = new DataLifecycle();
    const host = fakeHost();
    expect(host.size).toBe(0);
    await lifecycle.open(async () => fakeSession(), host);
    expect(host.size).toBe(1);
  });

  test('a rejected open() never registers a listener', async () => {
    const lifecycle = new DataLifecycle();
    const host = fakeHost();
    await expect(
      lifecycle.open(async () => {
        throw new Error('boom');
      }, host),
    ).rejects.toThrow('boom');
    expect(host.size).toBe(0);
  });

  test('manual close() unregisters the listener', async () => {
    const lifecycle = new DataLifecycle();
    const host = fakeHost();
    await lifecycle.open(async () => fakeSession(), host);
    await lifecycle.close();
    expect(host.size).toBe(0);
  });

  test('the host firing "close" triggers Data\'s own close()', async () => {
    const lifecycle = new DataLifecycle();
    const host = fakeHost();
    let sessionClosed = false;
    await lifecycle.open(
      async () =>
        fakeSession({
          close: async () => {
            sessionClosed = true;
          },
        }),
      host,
    );

    host.dispatchClose();
    // The listener fires close() without anything awaiting it (see lifecycle.ts's header) - give
    // the microtask queue a turn to let that in-flight close() settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionClosed).toBe(true);
    expect(lifecycle.state).toBe('closed');
  });
});
