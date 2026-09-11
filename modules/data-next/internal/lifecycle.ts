// Single-point lifecycle controller for a Data instance: state machine (configured -> opening ->
// open -> closing -> closed), the in-flight operation lease count `close()` drains before
// releasing the backend session, and `closeWith` registration/deregistration timing. `Data.ts`
// never tracks state itself - every guard (native/raw access, a future Model's first use) goes
// through this controller, so there is exactly one place that can disagree with itself about
// whether a session exists.
//
// `close()` is terminal: once closed, a Data instance cannot be reopened. There is no session
// generation to track (see docs.local/V0911-data-next-inc2-implementation.md's decisions section
// for why) because there is never a second session to isolate a stale cache from.

import { DataError } from '../errors.js';
import type { BackendSession } from './ports.js';

type LifecycleState = 'configured' | 'opening' | 'open' | 'closing' | 'closed';

/** Minimal duck-typed shape `open({ closeWith })` accepts. `Bakery` (lib/Bakery.ts) already
 *  extends `EventTarget`, so `addEventListener`/`removeEventListener` works against a real Bakery
 *  instance today with no changes to that module - even though nothing in Bakery dispatches a
 *  `'close'` event yet. Registering here is forward-compatible bookkeeping: when Bakery grows a
 *  real shutdown sequence that dispatches `'close'` and awaits outstanding work, this listener
 *  starts participating with no change on the Data side. Until then, the listener fires `close()`
 *  without anything awaiting it - see the report's decisions section. */
interface CloseWithHost {
  addEventListener(type: 'close', listener: () => void): void;
  removeEventListener(type: 'close', listener: () => void): void;
}

function notConnected(state: LifecycleState): DataError {
  return new DataError('not_connected', `Data is ${state}; call open() and await it first`);
}

class DataLifecycle<Session extends BackendSession = BackendSession> {
  #state: LifecycleState = 'configured';
  #session: Session | undefined;
  #leaseCount = 0;
  #drainWaiters: Array<() => void> = [];
  #closePromise: Promise<void> | undefined;
  #closeWithHost: CloseWithHost | undefined;
  #closeWithListener: (() => void) | undefined;

  get state(): LifecycleState {
    return this.#state;
  }

  /** Establishes the session via `establish()`, installing it only once `establish()` resolves -
   *  a rejected `establish()` leaves the controller `configured` (never opened) so the caller can
   *  fix the problem and retry `open()`. Not idempotent and not reentrant: calling `open()` again
   *  from any other state is a sequencing bug in the caller, so it throws a plain `Error` rather
   *  than `DataError` (`DataError` is reserved for operations that need a connection - see
   *  `requireSession()`/`acquireLease()` below - not for misuse of the control surface itself). */
  async open(establish: () => Promise<Session>, closeWith?: CloseWithHost): Promise<Session> {
    if (this.#state !== 'configured') {
      throw new Error(`cannot open(): Data is already ${this.#state}`);
    }

    this.#state = 'opening';
    let session: Session;
    try {
      session = await establish();
    } catch (error) {
      this.#state = 'configured';
      throw error;
    }

    this.#session = session;
    this.#state = 'open';
    if (closeWith) {
      this.#registerCloseWith(closeWith);
    }
    return session;
  }

  /** Idempotent: a second call while `closing` joins the same in-flight attempt, and a call once
   *  `closed` (or before any `open()`, i.e. still `configured`) resolves immediately. Rejects new
   *  leases first, then waits for in-flight ones to release before closing the session. */
  close(): Promise<void> {
    if (this.#state === 'closed') {
      return Promise.resolve();
    }
    if (this.#state === 'closing') {
      return this.#closePromise as Promise<void>;
    }
    if (this.#state === 'configured') {
      this.#state = 'closed';
      return Promise.resolve();
    }
    if (this.#state === 'opening') {
      throw new Error('cannot close(): Data is still opening; await open() first');
    }

    this.#state = 'closing';
    this.#closePromise = this.#drainAndClose();
    return this.#closePromise;
  }

  /** Synchronous session lookup for guards that do not hold a lease across an `await` (e.g. a
   *  `native`/`raw` getter). Throws `DataError('not_connected')` in every non-`open` state. */
  requireSession(): Session {
    if (this.#state !== 'open' || !this.#session) {
      throw notConnected(this.#state);
    }
    return this.#session;
  }

  /** Reserves one in-flight operation so `close()` waits for it. Returns a release callback that
   *  is safe to call more than once. Throws `DataError('not_connected')` outside `open`. */
  acquireLease(): () => void {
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

  async #drainAndClose(): Promise<void> {
    if (this.#leaseCount > 0) {
      await new Promise<void>((resolve) => {
        this.#drainWaiters.push(resolve);
      });
    }

    this.#unregisterCloseWith();
    const session = this.#session;
    this.#session = undefined;
    if (session) {
      await session.close();
    }
    this.#state = 'closed';
  }

  #registerCloseWith(host: CloseWithHost): void {
    const listener = (): void => {
      void this.close();
    };
    host.addEventListener('close', listener);
    this.#closeWithHost = host;
    this.#closeWithListener = listener;
  }

  #unregisterCloseWith(): void {
    if (this.#closeWithHost && this.#closeWithListener) {
      this.#closeWithHost.removeEventListener('close', this.#closeWithListener);
    }
    this.#closeWithHost = undefined;
    this.#closeWithListener = undefined;
  }
}

export type { CloseWithHost, LifecycleState };
export { DataLifecycle };
