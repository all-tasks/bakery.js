import { HttpError } from '#lib/errors';
import type { Context, Step } from '#lib/types';

import type { HTTPContract, HTTPRequestBodyContract } from './contract.js';
import { readContract } from './contract.js';
import { SchemaRegistry } from './SchemaRegistry.js';
import type { SchemaIssue, StandardSchemaV1 } from './types.js';

interface ValidateOptions {
  registry: SchemaRegistry;
}

/** Shape of the `valid` namespace `validate()` provides via `context.provide('valid', ...)` on
 *  success. Each slot is only populated when the corresponding `meta.request` entry was declared
 *  and validated - an undeclared slot is `undefined`, not the raw unvalidated input. */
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

type SchemaSource = 'params' | 'query' | 'body';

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

/** Normalizes a `Content-Type` header to its bare media type (`text/plain; charset=utf-8` ->
 *  `text/plain`); `undefined` when the header is absent. */
function normalizeMediaType(contentType: string | null): string | undefined {
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();

  return mediaType ? mediaType : undefined;
}

function mediaTypeMismatch(declared: ReadonlyArray<string>, context: Context): HttpError {
  return new HttpError(415, 'Unsupported Media Type', {
    details: { expected: declared, received: context.request.type },
  });
}

/**
 * validateBody - v2 request-body semantics for one declared `meta.request.body`:
 *                - a declared media type that does not match the request's `Content-Type` is a 415;
 *                - a missing body is a 400 only when `required: true` (an optional body is
 *                  simply not validated when absent);
 *                - otherwise the schema for the matching media type validates the parsed body.
 *
 *                The body is only read after a declared media type matched, or when there is no
 *                `Content-Type` at all (read as JSON to tell "empty body" apart from "no type");
 *                `request.body()` consumes the real Request, so it must happen at most once.
 */
async function validateBody(
  context: Context,
  body: HTTPRequestBodyContract | undefined,
  registry: SchemaRegistry,
  collect: (source: SchemaSource, result: StandardSchemaV1.Result<unknown>) => void,
): Promise<void> {
  if (body === undefined) {
    return;
  }

  const declared = Object.keys(body.content);
  const receivedType = normalizeMediaType(context.request.type);
  const match =
    receivedType === undefined
      ? undefined
      : declared.find((type) => type.toLowerCase() === receivedType);

  if (receivedType !== undefined && match === undefined) {
    throw mediaTypeMismatch(declared, context);
  }

  const value =
    receivedType === undefined ? await context.request.body('json') : await context.request.body();

  if (value === undefined) {
    if (body.required) {
      collect('body', { issues: [{ message: 'request body is required', path: [] }] });
    }
    return;
  }
  if (match === undefined) {
    throw mediaTypeMismatch(declared, context);
  }

  collect('body', await runStandardValidate(registry.resolve(body.content[match].schema), value));
}

/**
 * validate - Step factory: reads the route's flat HTTP contract (`meta.request`), resolves each
 *            declared slot (`params`/`query`/`body`) against `registry`, and either lets the
 *            request through (`context.provide('valid', ...)` with the validated/coerced values)
 *            or throws `HttpError(400, 'Validation Failed', { details: { issues } })` - reusing
 *            the existing `errorBoundary` + `jsonErrorHandler` pipeline rather than shaping its own
 *            response. A declared-but-mismatched body media type is `HttpError(415)`.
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
    const contract: HTTPContract | undefined = readContract(context.route);
    const request = contract?.request;

    if (request === undefined) {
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
    if (request.params) {
      collect(
        'params',
        await runStandardValidate(registry.resolve(request.params), context.request.params ?? {}),
      );
    }
    if (request.query) {
      collect(
        'query',
        await runStandardValidate(registry.resolve(request.query), context.request.query),
      );
    }
    await validateBody(context, request.body, registry, collect);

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
