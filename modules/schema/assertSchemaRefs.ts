// cspell:ignore craete - deliberately misspelled in the doc comment below, as an example typo.
import type { Route } from '#modules/router';

import type { SchemaRegistry } from './SchemaRegistry';

interface AssertSchemaRefsResult {
  total: number;
  withSchema: number;
}

const SCHEMA_KEYS = ['params', 'query', 'body'] as const;

/**
 * assertSchemaRefs - Startup-time self-check: walks `routes` (typically `router.getAllRoutes()`)
 *                     and throws a single `Error` listing every `meta.schema.{params,query,body}`
 *                     reference that does not resolve against `registry`. This is the only
 *                     mitigation for a typo'd schema id (`'user.craete'`) otherwise surfacing only
 *                     at request time, as an opaque 500 for whichever route hits it first - call
 *                     this once during application startup, after all routes and schemas are
 *                     registered. <br><br>
 *
 *                     Kept as a standalone function rather than a `SchemaRegistry` method so the
 *                     registry does not need to depend on `#modules/router`'s `Route` type.
 *
 * @param {ReadonlyArray<Route>} routes - Routes to check, e.g. `router.getAllRoutes()`.
 * @param {SchemaRegistry} registry - Registry every referenced schema id must resolve against.
 *
 * @returns {AssertSchemaRefsResult} `{ total, withSchema }` - route count and how many declared a
 *          schema - for startup logging (schema coverage visibility), only when every reference
 *          resolved.
 */
function assertSchemaRefs(
  routes: ReadonlyArray<Route>,
  registry: SchemaRegistry,
): AssertSchemaRefsResult {
  if (!Array.isArray(routes)) {
    throw new TypeError('routes must be an array (e.g. router.getAllRoutes())');
  }

  const missing: string[] = [];
  let withSchema = 0;

  routes.forEach((route) => {
    const meta = route.meta as Record<string, unknown> | undefined;
    const schema = meta?.schema as Record<string, unknown> | undefined;

    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
      return;
    }

    let routeHasSchema = false;

    SCHEMA_KEYS.forEach((key) => {
      const id = schema[key];

      if (typeof id !== 'string') {
        return;
      }

      routeHasSchema = true;

      if (!registry.has(id)) {
        missing.push(`${route.method} ${route.path} meta.schema.${key} -> "${id}"`);
      }
    });

    if (routeHasSchema) {
      withSchema += 1;
    }
  });

  if (missing.length) {
    throw new Error(`unresolved schema reference(s):\n${missing.join('\n')}`);
  }

  return { total: routes.length, withSchema };
}

export default assertSchemaRefs;

export type { AssertSchemaRefsResult };
export { assertSchemaRefs };
