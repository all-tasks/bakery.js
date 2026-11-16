// cspell:ignore craete - deliberately misspelled in the doc comment below, as an example typo.
import type { Route } from '#modules/router';

import type { HTTPContract, SchemaRef } from './contract.js';
import { readContract } from './contract.js';
import type { SchemaRegistry } from './SchemaRegistry.js';

interface AssertSchemaRefsResult {
  total: number;
  withSchema: number;
}

interface SchemaReference {
  /** Human-readable location inside the flat contract, e.g. `meta.request.body.content["application/json"].schema`. */
  slot: string;
  id: SchemaRef;
}

/**
 * collectRefs - Every schema reference declared by a normalized contract: request params, query
 *                and body content on one side, every response content schema on the other.
 *                Response entries without `content` (or content entries without `schema`) declare
 *                no reference and are skipped - they are still valid contracts.
 */
function collectRefs(contract: HTTPContract): SchemaReference[] {
  const refs: SchemaReference[] = [];
  const request = contract.request;

  if (request?.params !== undefined) {
    refs.push({ slot: 'meta.request.params', id: request.params });
  }
  if (request?.query !== undefined) {
    refs.push({ slot: 'meta.request.query', id: request.query });
  }
  if (request?.body !== undefined) {
    for (const [mediaType, entry] of Object.entries(request.body.content)) {
      refs.push({ slot: `meta.request.body.content["${mediaType}"].schema`, id: entry.schema });
    }
  }

  for (const [status, entry] of Object.entries(contract.responses)) {
    if (entry.content === undefined) {
      continue;
    }

    for (const [mediaType, content] of Object.entries(entry.content)) {
      if (content.schema !== undefined) {
        refs.push({
          slot: `meta.responses["${status}"].content["${mediaType}"].schema`,
          id: content.schema,
        });
      }
    }
  }

  return refs;
}

/**
 * assertSchemaRefs - Startup-time self-check: walks `routes` (typically `router.getAllRoutes()`)
 *                     and throws a single `Error` listing every flat-contract schema reference
 *                     (`meta.request.params/query/body.content[...]` and every
 *                     `meta.responses[...].content[...].schema`) that does not resolve against
 *                     `registry`. This is the only mitigation for a typo'd schema id
 *                     (`'user.craete'`) otherwise surfacing only at request time, as an opaque 500
 *                     for whichever route hits it first - call this once during application
 *                     startup, after all routes and schemas are registered. The same normalizer as
 *                     `validate()` is used, so a legacy `meta.schema` or malformed contract fails
 *                     here too, before a request can hit it. <br><br>
 *
 *                     Kept as a standalone function rather than a `SchemaRegistry` method so the
 *                     registry does not need to depend on `#modules/router`'s `Route` type.
 *
 * @param {ReadonlyArray<Route>} routes - Routes to check, e.g. `router.getAllRoutes()`.
 * @param {SchemaRegistry} registry - Registry every referenced schema id must resolve against.
 *
 * @returns {AssertSchemaRefsResult} `{ total, withSchema }` - route count and how many routes
 *          declared at least one contract schema reference - for startup logging (schema coverage
 *          visibility), only when every reference resolved.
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
    const contract = readContract(route);

    if (contract === undefined) {
      return;
    }

    const refs = collectRefs(contract);

    if (refs.length === 0) {
      return;
    }

    withSchema += 1;

    refs.forEach(({ slot, id }) => {
      if (!registry.has(id)) {
        // `Route.path` already includes the method prefix (`GET:/users/:id`).
        missing.push(`${route.path} ${slot} -> "${id}"`);
      }
    });
  });

  if (missing.length) {
    throw new Error(`unresolved schema reference(s):\n${missing.join('\n')}`);
  }

  return { total: routes.length, withSchema };
}

export default assertSchemaRefs;

export type { AssertSchemaRefsResult };
export { assertSchemaRefs };
