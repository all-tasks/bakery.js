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

  function createPermission(options = {}) {
    const data = new Data();
    data.register({ dialect: 'sqlite', file: ':memory:' });
    databases.push(data);
    return new Permission({ data, ...options });
  }

  return { createPermission };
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
