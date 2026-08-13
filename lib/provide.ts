import type { Context, ProvideHandle } from './types.js';

// Keep this in sync with any Context field that is assigned lazily after createContext()
// returns (i.e. not yet an own property of context at provide()-call time) - the
// `Object.hasOwn(context, name)` duplicate-name check below won't catch those, since they
// don't exist on context yet when provide() runs.
const RESERVED_NAMES = new Set([
  'req',
  'request',
  'response',
  'steps',
  'route',
  'throw',
  'next',
  'provide',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * createProvidedState - Owns a namespace's mutable state behind a cached, shallow-frozen read
 *                        view, splitting read and write capability apart. This is the core
 *                        primitive behind `context.provide()`: the read side (`getView`) is safe
 *                        to hand to anyone, while the write side (`update`/`replace`/`seal`) is
 *                        meant to be kept by a single owner. <br><br>
 *
 *                        __Trust model__: this is a fail-fast guardrail against accidental
 *                        mutation by same-realm code (e.g. a later step reassigning a namespace it
 *                        should only read), not a security boundary against malicious code -
 *                        anything holding the write handle, or running with access to module
 *                        internals, can still mutate state. The view is shallow-frozen only:
 *                        nested objects/arrays inside the state are NOT frozen and remain mutable.
 *                        <br><br>
 *
 *                        __Snapshot staleness__: `getView()` returns a snapshot, not a live
 *                        binding. Holding a reference to it across an `await context.next()` call
 *                        and reading it afterward may observe a stale value if the namespace was
 *                        updated in between - re-read the view (or `context[name]`) after `next()`
 *                        rather than reusing a pre-`next()` reference.
 *
 * @param {T} initial - Initial state; shallow-copied on entry so the caller's object is untouched.
 * @param {string} [label] - Optional name used to identify this namespace in sealed-state error
 *                            messages (e.g. `namespace "user" is sealed...`). Falls back to the
 *                            unlabeled message when omitted.
 *
 * @returns {{ getView: () => Readonly<T>, update: (patch: Partial<T>) => void, replace: (next: T) => void, seal: () => void }}
 *          `getView` returns the current cached frozen view (recomputed only after a write).
 *          `update` shallow-merges a patch into the state. `replace` swaps the state entirely.
 *          `seal` irreversibly disables `update`/`replace` (idempotent - calling it again is a
 *          no-op); reads keep working after sealing.
 */

function createProvidedState<T extends object>(initial: T, label?: string) {
  let state: T = { ...initial };
  let sealed = false;
  let writing = false;
  let cachedView: Readonly<T> | undefined;

  function getView(): Readonly<T> {
    if (cachedView === undefined) {
      cachedView = Object.freeze({ ...state });
    }
    return cachedView;
  }

  function update(patch: Partial<T>): void {
    if (!isPlainObject(patch)) {
      throw new TypeError('patch must be an object');
    }
    if (sealed) {
      throw new Error(
        label !== undefined
          ? `namespace "${label}" is sealed and can no longer be updated`
          : 'namespace is sealed and can no longer be updated',
      );
    }
    if (writing) {
      throw new Error(
        'cannot update namespace while an update for the same namespace is in progress',
      );
    }

    writing = true;
    try {
      state = { ...state, ...patch };
      cachedView = undefined;
    } finally {
      writing = false;
    }
  }

  function replace(next: T): void {
    if (!isPlainObject(next)) {
      throw new TypeError('next must be an object');
    }
    if (sealed) {
      throw new Error(
        label !== undefined
          ? `namespace "${label}" is sealed and can no longer be replaced`
          : 'namespace is sealed and can no longer be replaced',
      );
    }
    if (writing) {
      throw new Error(
        'cannot update namespace while an update for the same namespace is in progress',
      );
    }

    writing = true;
    try {
      state = { ...next };
      cachedView = undefined;
    } finally {
      writing = false;
    }
  }

  function seal(): void {
    sealed = true;
  }

  return { getView, update, replace, seal };
}

/**
 * provide - Mounts a read-only namespace on `context`, returning a write handle held only by
 *           whoever calls `provide`. Later steps see `context[name]` as a shallow-frozen,
 *           always-current view of the namespace's state and cannot write to it directly - no
 *           setter is defined, so `context[name] = x` throws a TypeError under strict mode (ESM is
 *           always strict). The only way to mutate the namespace is through the returned handle
 *           (`update`/`replace`/`seal`), which is deliberately unreachable from `context` itself -
 *           there is no `getHandle` API, so a step without a reference to the handle has no write
 *           path at all. This generalizes the hand-rolled `#meta`/`updateMeta` pattern in
 *           `modules/router/Route.ts` into a framework primitive. <br><br>
 *
 *           __Trust model__: see `createProvidedState` - this is a fail-fast guardrail against
 *           accidental mutation by same-realm code, not a security boundary against malicious
 *           code. Nested objects inside the provided value are not deep-frozen. <br><br>
 *
 *           __Snapshot staleness__: `context[name]` returns a snapshot, not a live binding.
 *           Holding a reference across an `await context.next()` call and reading it afterward
 *           may observe a stale value if the namespace was updated in between - read
 *           `context[name]` again after `next()` rather than reusing a pre-`next()` reference.
 *           <br><br>
 *
 *           __Typing__: `Context` intentionally has no index signature for provided namespaces.
 *           Declare a namespace's shape via TypeScript module augmentation: internal modules
 *           augment `'#lib/types'` (only resolvable inside this package), while consumers of the
 *           published package augment the package's entry module instead.
 *
 * @param {Context} context - The context to mount the namespace on.
 * @param {string} name - Namespace key. Must be a non-empty string, must not be a reserved
 *                         context key (`req`, `request`, `response`, `steps`, `route`, `throw`,
 *                         `next`, `provide`), and must not already be an own property of
 *                         `context`.
 * @param {T} initial - Initial state for the namespace. Must be a plain object.
 *
 * @returns {ProvideHandle<T>} Frozen `{ update, replace, seal }` write handle.
 */

function provide<T extends object>(context: Context, name: string, initial: T): ProvideHandle<T> {
  if (typeof name !== 'string' || !name) {
    throw new TypeError('name must be a non-empty string');
  }
  if (RESERVED_NAMES.has(name) || name in Object.prototype) {
    throw new TypeError(`name "${name}" is reserved`);
  }
  if (!isPlainObject(initial)) {
    throw new TypeError('initial must be an object');
  }
  if (Object.hasOwn(context, name)) {
    throw new Error(`namespace "${name}" is already taken`);
  }

  const { getView, update, replace, seal } = createProvidedState(initial, name);

  Object.defineProperty(context, name, {
    enumerable: true,
    configurable: false,
    get: getView,
  });

  return Object.freeze({ update, replace, seal });
}

export default provide;

export { createProvidedState, provide };
