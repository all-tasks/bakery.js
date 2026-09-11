// Single-point lifecycle controller for a Data instance: state machine (configured -> opening ->
// open -> closing -> closed) and the in-flight operation lease count `close()` drains before
// releasing the backend session. `Data.ts` never tracks state itself - every guard (native/raw
// access, a future Model's first use) goes through this controller, so there is exactly one place
// that can disagree with itself about whether a session exists.
//
// `close()` is terminal: once closed, a Data instance cannot be reopened. There is no session
// generation to track because there is never a second session to isolate a stale cache from.
//
// `close()` is always available, including while `opening` (an in-flight `open()` call): it waits
// for `establish()` to settle, then either drains-and-closes the session that just opened, or - if
// `establish()` failed - completes the terminal close directly (there was nothing to close). A
// failing `session.close()` still reaches `state === 'closed'`: cleanup runs in a `finally` so the
// state machine always reaches a terminal state, even though the failure itself still propagates to
// whichever `close()` call triggered it. Concurrent `close()` callers share that first attempt's
// promise; once settled, every later `close()` is an idempotent no-op regardless of how the first
// attempt ended.

import { DataError } from '../errors.js';
import type { BackendSession } from './ports.js';

type LifecycleState = 'configured' | 'opening' | 'open' | 'closing' | 'closed';

function notConnected(state: LifecycleState): DataError {
  return new DataError('not_connected', `Data is ${state}; call open() and await it first`);
}

class DataLifecycle<Session extends BackendSession = BackendSession> {
  #state: LifecycleState = 'configured';
  #session: Session | undefined;
  #leaseCount = 0;
  #drainWaiters: Array<() => void> = [];
  #openAttempt: Promise<Session> | undefined;
  #closePromise: Promise<void> | undefined;

  get state(): LifecycleState {
    return this.#state;
  }

  /** Establishes the session via `establish()`, installing it only once `establish()` resolves -
   *  a rejected `establish()` leaves the controller `configured` (never opened) so the caller can
   *  fix the problem and retry `open()`, unless a `close()` was requested while opening (see
   *  `#closeAfterOpening()`), in which case that close wins and the controller ends up `closed`
   *  instead. Not idempotent and not reentrant: calling `open()` again from any other state is a
   *  sequencing bug in the caller, so it throws a plain `Error` rather than `DataError`
   *  (`DataError` is reserved for operations that need a connection - see `requireSession()`/
   *  `withSession()` below - not for misuse of the control surface itself). */
  async open(establish: () => Promise<Session>): Promise<Session> {
    if (this.#state !== 'configured') {
      throw new Error(`cannot open(): Data is already ${this.#state}`);
    }

    this.#state = 'opening';
    let session: Session;
    try {
      const attempt = establish();
      this.#openAttempt = attempt;
      session = await attempt;
    } catch (error) {
      this.#state = 'configured';
      throw error;
    } finally {
      this.#openAttempt = undefined;
    }

    this.#session = session;
    this.#state = 'open';
    return session;
  }

  /** Idempotent and always available, including mid-`open()`. A second call while `closing` (or
   *  while waiting out an in-flight `open()`) joins the same attempt; a call once `closed` (or
   *  before any `open()`, i.e. still `configured`) resolves immediately. Rejects new leases first,
   *  then waits for in-flight ones to release before closing the session. */
  close(): Promise<void> {
    if (this.#state === 'closed') {
      return Promise.resolve();
    }
    if (this.#closePromise) {
      return this.#closePromise;
    }
    if (this.#state === 'configured') {
      this.#state = 'closed';
      return Promise.resolve();
    }
    if (this.#state === 'opening') {
      this.#closePromise = this.#closeAfterOpening();
      return this.#closePromise;
    }

    this.#state = 'closing';
    this.#closePromise = this.#drainAndClose();
    return this.#closePromise;
  }

  /** Synchronous session lookup for guards that do not hold a lease across an `await` (e.g. the
   *  `raw` getter). Throws `DataError('not_connected')` in every non-`open` state. */
  requireSession(): Session {
    if (this.#state !== 'open' || !this.#session) {
      throw notConnected(this.#state);
    }
    return this.#session;
  }

  /** Runs `fn` against the live session with an in-flight lease held for `fn`'s entire duration
   *  (so a `close()` started midway waits for it, and a mid-operation throw still releases the
   *  lease via `finally`). Throws `DataError('not_connected')` outside `open` before `fn` ever
   *  runs - the gate is re-checked on every call, so a handle obtained while `open` and reused
   *  after `close()` starts is rejected just the same as a fresh access would be. */
  async withSession<T>(fn: (session: Session) => Promise<T>): Promise<T> {
    const release = this.#acquireLease();
    try {
      return await fn(this.requireSession());
    } finally {
      release();
    }
  }

  /** Waits out an in-flight `open()` before deciding how to close: if it succeeded, the session it
   *  just installed is drained and closed normally; if it failed, there is nothing to close and the
   *  controller goes straight to `closed` (overriding `open()`'s own `configured` rollback, since a
   *  close was explicitly requested). */
  async #closeAfterOpening(): Promise<void> {
    try {
      await this.#openAttempt;
    } catch {
      this.#state = 'closed';
      return;
    }
    this.#state = 'closing';
    await this.#drainAndClose();
  }

  #acquireLease(): () => void {
    if (this.#state !== 'open') {
      throw notConnected(this.#state);
    }
    this.#leaseCount += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.#leaseCount -= 1;
      if (this.#leaseCount === 0) {
        for (const waiter of this.#drainWaiters.splice(0)) {
          waiter();
        }
      }
    };
  }

  /** Drains in-flight leases, then closes the session. Cleanup (clearing `#session` and the
   *  drain-waiter list, and reaching `state === 'closed'`) happens in `finally` so a rejected
   *  `session.close()` still leaves the controller in a terminal state - the rejection itself still
   *  propagates to whichever `close()` call is awaiting this attempt. */
  async #drainAndClose(): Promise<void> {
    if (this.#leaseCount > 0) {
      await new Promise<void>((resolve) => {
        this.#drainWaiters.push(resolve);
      });
    }

    const session = this.#session;
    this.#session = undefined;
    try {
      if (session) {
        await session.close();
      }
    } finally {
      this.#drainWaiters = [];
      this.#state = 'closed';
    }
  }
}

export type { LifecycleState };
export { DataLifecycle };
