import { HttpError } from '#lib/errors';
import type { Context, Step } from '#lib/types';
import { SchemaRegistry } from './SchemaRegistry.js';
import type { SchemaIssue, SchemaMeta, StandardSchemaV1 } from './types';

interface ValidateOptions {
  registry: SchemaRegistry;
}

/** Shape of the `valid` namespace `validate()` provides via `context.provide('valid', ...)` on
 *  success. Each slot is only populated when the corresponding `meta.schema` entry was declared -
 *  an undeclared slot is `undefined`, not the raw unvalidated input. */
export interface ValidContext {
  readonly params?: unknown;
  readonly query?: unknown;
  readonly body?: unknown;
}

// See lib/provide.ts:152-155 - namespaces provided by internal modules augment '#lib/types'
// (only resolvable inside this package). `valid` is intentionally NOT added to provide.ts's
// RESERVED_NAMES: that set exists to protect Context fields assigned lazily by createContext()
// after the fact, not to reserve names for individual modules - `provide()`'s own
// `Object.hasOwn(context, name)` check already covers accidental double-provide.
declare module '#lib/types' {
  interface Context {
    readonly valid?: ValidContext;
  }
}

const SCHEMA_KEYS = ['params', 'query', 'body'] as const;

type SchemaSource = (typeof SCHEMA_KEYS)[number];

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/**
 * formatPath - Normalizes a Standard Schema issue path into a dotted string. Path segments can be
 *              either a bare `PropertyKey` or a `{ key }` object (the spec allows both) - both
 *              must be handled the same way. Array indices land in the path like any other
 *              segment (`items.0.name`). A missing/empty path (root-level issue) formats to `''`.
 *
 * @param {ReadonlyArray<PropertyKey | { key: PropertyKey }>} [path] - Raw issue path.
 * @returns {string} Dotted path string, always JSON-serializable.
 */
function formatPath(path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>): string {
  if (!path || path.length === 0) {
    return '';
  }

  return path
    .map((segment) =>
      typeof segment === 'object' && segment !== null ? String(segment.key) : String(segment),
    )
    .join('.');
}

/**
 * runStandardValidate - Invokes a Standard Schema's `~standard.validate`, awaiting the result only
 *                        if it is thenable. Uses a thenable check rather than `instanceof Promise`
 *                        because a cross-realm Promise (or a non-native thenable) would not be an
 *                        instance of this realm's `Promise`.
 */
async function runStandardValidate(
  schema: StandardSchemaV1,
  value: unknown,
): Promise<StandardSchemaV1.Result<unknown>> {
  let result: StandardSchemaV1.Result<unknown> | Promise<StandardSchemaV1.Result<unknown>> =
    schema['~standard'].validate(value);

  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    result = await result;
  }

  return result as StandardSchemaV1.Result<unknown>;
}

/**
 * readSchemaMeta - Reads and shape-checks `route.meta.schema`. Returns `undefined` when there is
 *                   no route, or no `meta.schema` (the common case - most routes are not
 *                   validated). Throws a plain `Error` (programmer error - `route.updateMeta()`
 *                   does not itself check `meta.schema`'s shape, see Route.ts:82-86) naming the
 *                   route's method, path, and the offending key when `meta.schema` or one of its
 *                   `params`/`query`/`body` entries is not a string registry id.
 */
function readSchemaMeta(route: Context['route']): SchemaMeta | undefined {
  const meta = route?.meta as Record<string, unknown> | undefined;

  if (meta === undefined || meta.schema === undefined) {
    return undefined;
  }

  const location = `route ${route?.method ?? '?'} ${route?.path ?? '?'}`;
  const rawSchema = meta.schema;

  if (typeof rawSchema !== 'object' || rawSchema === null || Array.isArray(rawSchema)) {
    throw new Error(
      `invalid meta.schema on ${location}: expected an object, got ${describeValue(rawSchema)}`,
    );
  }

  const record = rawSchema as Record<string, unknown>;
  const result: SchemaMeta = {};

  SCHEMA_KEYS.forEach((key) => {
    const value = record[key];

    if (value === undefined) {
      return;
    }
    if (typeof value !== 'string') {
      throw new Error(
        `invalid meta.schema.${key} on ${location}: expected a registry id (string), got ${describeValue(value)}`,
      );
    }

    result[key] = value;
  });

  return Object.keys(result).length ? result : undefined;
}

/**
 * validate - Step factory: reads `context.route.meta.schema`, resolves each declared slot
 *            (`params`/`query`/`body`) against `registry`, and either lets the request through
 *            (`context.provide('valid', ...)` with the validated/coerced values) or throws
 *            `HttpError(400, 'Validation Failed', { details: { issues } })` - reusing the existing
 *            `errorBoundary` + `jsonErrorHandler` pipeline rather than shaping its own response.
 *
 *            __Registration__: add via `router.addGlobalSteps(validate({ registry }))` on the
 *            top-level app router only (see modules/schema/README.md for why - `addGlobalSteps`
 *            scope is not confined to a sub-router's prefix once merged, and its phase runs before
 *            any auth in per-route/method steps). Sub-routers and `globMerge()`-loaded route files
 *            should use the per-route escape hatch instead:
 *            `router.POST('/x', validate({ registry }), handler)`.
 *
 * @param {ValidateOptions} options - `{ registry }`, a `SchemaRegistry` instance.
 * @returns {Step} A step to register ahead of the routes it should validate.
 */
function validate({ registry }: ValidateOptions): Step {
  if (!(registry instanceof SchemaRegistry)) {
    throw new TypeError('options.registry must be an instance of SchemaRegistry');
  }

  return async function schemaValidate(this: Context, context: Context) {
    const schemaMeta = readSchemaMeta(context.route);

    if (schemaMeta === undefined) {
      return context.steps.next();
    }

    const issues: SchemaIssue[] = [];
    const valid: Partial<Record<SchemaSource, unknown>> = {};

    function collect(source: SchemaSource, result: StandardSchemaV1.Result<unknown>): void {
      if (result.issues) {
        result.issues.forEach((issue) => {
          issues.push({ source, path: formatPath(issue.path), message: issue.message });
        });
        return;
      }

      valid[source] = result.value;
    }

    // Cheapest first; body is the only slot that requires an async read.
    if (schemaMeta.params) {
      collect(
        'params',
        await runStandardValidate(
          registry.resolve(schemaMeta.params),
          context.request.params ?? {},
        ),
      );
    }
    if (schemaMeta.query) {
      collect(
        'query',
        await runStandardValidate(registry.resolve(schemaMeta.query), context.request.query),
      );
    }
    if (schemaMeta.body) {
      // Only read the body when a body schema was declared - context.request.body() consumes it.
      collect(
        'body',
        await runStandardValidate(registry.resolve(schemaMeta.body), await context.request.body()),
      );
    }

    if (issues.length) {
      // Single call site for "validation failed" - once D8's ExecutionEvent lands, emit it here.
      throw new HttpError(400, 'Validation Failed', { details: { issues } });
    }

    context.provide('valid', valid);

    return context.steps.next();
  };
}

export default validate;

export type { ValidateOptions };
export { formatPath, validate };
