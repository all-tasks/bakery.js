// Shared fixture for the permission suites (P1-6). Each domain file owns its own `describe`, but
// they all build the same in-memory sqlite-backed Permission instance and tear the databases down
// the same way - keeping that in one place removes ~15 duplicated lines per file.

import { afterEach } from 'bun:test';

import Data from '#modules/data';
import { Permission } from '#modules/permission';
import { Router } from '#modules/router';

/** Registers an `afterEach` that closes every database the fixture created. Must be called from
 *  inside a `describe` body so the hook attaches to that suite. */
export function createPermissionFixture() {
  const databases = [];

  afterEach(async () => {
    await Promise.all(databases.splice(0).map((data) => data.close()));
  });

  /** A `Permission` over a fresh, *unopened* in-memory sqlite resource. Every constructor and
   *  argument contract is synchronous and must stay observable with no backend involved, so this
   *  variant stays synchronous - and still hands each call its own `Data`, because a model
   *  declaration belongs to one instance and cannot be repeated on it. */
  function createPermission(options = {}) {
    return new Permission({ data: createData(), ...options });
  }

  /** The same instance with its backend actually opened - what any test performing I/O needs.
   *  `Data`'s lifecycle is explicit by design, so this is the only place a suite can await it.
   *  `wrap` sees the opened `Data` before the permission models are declared on it, which is what
   *  lets a suite observe or fail specific reads/writes (see `interceptData`). */
  async function createOpenPermission(options = {}, wrap = (data) => data) {
    const data = createData();
    await data.open();
    return new Permission({ data: wrap(data), ...options });
  }

  function createData() {
    const data = new Data({ name: 'permission', dialect: 'sqlite', file: ':memory:' });
    databases.push(data);
    return data;
  }

  return { createOpenPermission, createPermission };
}

/** Wraps a `Data` instance so that named models can be observed or made to fail from the outside.
 *  This replaces the old `spyOn(Model.prototype, ...)` probes: a data model handle is the only path
 *  a permission read or write travels, and it is now reachable per declaration rather than through
 *  one process-wide prototype - so the interception is scoped to the instance under test.
 *
 *  `models` maps a model name to per-method handlers; each handler receives the original method
 *  (already bound) first, then the call's own arguments. */
export function interceptData(data, models) {
  return new Proxy(data, {
    get(target, property, receiver) {
      if (property !== 'model') return Reflect.get(target, property, receiver);
      return (name, definition) => wrapModel(target.model(name, definition), models[name]);
    },
  });
}

function wrapModel(model, handlers) {
  if (!handlers) return model;
  return new Proxy(model, {
    get(target, method) {
      const original = target[method];
      const handler = handlers[method];
      if (typeof handler !== 'function') {
        return typeof original === 'function' ? original.bind(target) : original;
      }
      const bound = typeof original === 'function' ? original.bind(target) : undefined;
      return (...args) => handler(bound, ...args);
    },
  });
}

/** Registers routes without going through the `GET`/`POST` convenience factories: those call
 *  `validateArgument.all({ path, steps })`, and the `path` validator is commented out in
 *  `modules/router/validateArgument.ts`, so each call logs a `path validator not found` warning.
 *  `route('GET:/x')` is the identical code path minus that (frozen-area) noise. */
export function createCatalog(...routePaths) {
  const router = new Router();
  for (const routePath of routePaths) router.route(routePath);
  return router;
}

/** Minimal step context: enough for a check() step, no reliance on lib internals. */
export function createCheckContext(path, extra = {}) {
  let reached = false;
  const context = {
    route: { method: 'GET', path },
    provide() {},
    steps: {
      next() {
        reached = true;
      },
    },
    ...extra,
  };
  return { context, reached: () => reached };
}
