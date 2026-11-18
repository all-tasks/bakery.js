// The flat HTTP contract stored on `route.meta`: `meta.request` and `meta.responses`. This file is
// the single normalizer/validator every consumer reads through - request validation (validate.ts),
// startup reference checking (assertSchemaRefs.ts), and the planned OpenAPI generator - so the
// three can never drift into separate interpretations of the same metadata.
//
// Breaking change: the old `meta.schema = { params, query, body }` shape is gone and is rejected
// with an explicit migration message instead of being silently ignored.

import type { RouteView } from '#lib/types';

/** Registry id of a schema; the same id may be reused across request and response slots. */
type SchemaRef = string;

/** Request body contract. The first version only accepts `application/json`. */
interface HTTPRequestBodyContract {
  /** Defaults to `false`; when `true`, a missing body is a 400. */
  required?: boolean;
  content: Record<string, { schema: SchemaRef }>;
}

interface HTTPRequestContract {
  params?: SchemaRef;
  query?: SchemaRef;
  body?: HTTPRequestBodyContract;
}

interface HTTPResponseContentEntry {
  /** Optional: a response may declare a media type without a schema. */
  schema?: SchemaRef;
}

interface HTTPResponseEntry {
  description: string;
  /** Omitted means "no body". */
  content?: Record<string, HTTPResponseContentEntry>;
}

type HTTPResponsesContract = Record<string, HTTPResponseEntry>;

/** Normalized `meta.request` + `meta.responses` for one route. */
interface HTTPContract {
  request?: HTTPRequestContract;
  responses: HTTPResponsesContract;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STATUS_PATTERN = /^[1-5][0-9][0-9]$/;
const REQUEST_KEYS: ReadonlySet<string> = new Set(['params', 'query', 'body']);
const BODY_KEYS: ReadonlySet<string> = new Set(['required', 'content']);
const RESPONSE_KEYS: ReadonlySet<string> = new Set(['description', 'content']);
const CONTENT_ENTRY_KEYS: ReadonlySet<string> = new Set(['schema']);
const REQUEST_MEDIA_TYPES: ReadonlySet<string> = new Set(['application/json']);

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function routeLocation(route: RouteView): string {
  // `Route.path` already carries the method prefix (`GET:/users/:id`); plain route stubs used in
  // unit tests carry only the path, so only add the method when it is not already there.
  const path = route.path.startsWith(`${route.method}:`)
    ? route.path
    : `${route.method} ${route.path}`;

  return `route ${path}`;
}

function invalid(location: string, path: string, expected: string, value: unknown): never {
  throw new Error(
    `invalid ${path} on ${location}: expected ${expected}, got ${describeValue(value)}`,
  );
}

function assertNoUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  location: string,
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`invalid ${path} on ${location}: unknown key "${key}"`);
    }
  }
}

function readRef(value: unknown, location: string, path: string): SchemaRef {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    invalid(
      location,
      path,
      'a registry id (string matching /^[A-Za-z0-9][A-Za-z0-9._-]*$/)',
      value,
    );
  }

  return value;
}

function readRequestContent(
  content: unknown,
  location: string,
): Record<string, { schema: SchemaRef }> {
  if (!isPlainObject(content)) {
    invalid(location, 'meta.request.body.content', 'an object', content);
  }

  const entries = Object.entries(content);

  if (entries.length === 0) {
    throw new Error(
      `invalid meta.request.body.content on ${location}: must declare at least one media type`,
    );
  }

  const result: Record<string, { schema: SchemaRef }> = {};

  for (const [mediaType, rawEntry] of entries) {
    if (!REQUEST_MEDIA_TYPES.has(mediaType)) {
      throw new Error(
        `invalid meta.request.body.content on ${location}: media type "${mediaType}" is not supported (only "application/json")`,
      );
    }
    if (!isPlainObject(rawEntry)) {
      invalid(location, `meta.request.body.content["${mediaType}"]`, 'an object', rawEntry);
    }

    assertNoUnknownKeys(
      rawEntry,
      CONTENT_ENTRY_KEYS,
      location,
      `meta.request.body.content["${mediaType}"]`,
    );

    result[mediaType] = {
      schema: readRef(
        rawEntry.schema,
        location,
        `meta.request.body.content["${mediaType}"].schema`,
      ),
    };
  }

  return result;
}

function readRequestBody(body: unknown, location: string): HTTPRequestBodyContract {
  if (!isPlainObject(body)) {
    invalid(location, 'meta.request.body', 'an object', body);
  }

  assertNoUnknownKeys(body, BODY_KEYS, location, 'meta.request.body');

  if (body.required !== undefined && typeof body.required !== 'boolean') {
    invalid(location, 'meta.request.body.required', 'a boolean', body.required);
  }
  if (body.content === undefined) {
    throw new Error(
      `invalid meta.request.body on ${location}: "content" is required (e.g. { "application/json": { "schema": "user.create" } })`,
    );
  }

  return {
    ...(body.required === undefined ? {} : { required: body.required }),
    content: readRequestContent(body.content, location),
  };
}

function readRequest(raw: unknown, location: string): HTTPRequestContract {
  if (!isPlainObject(raw)) {
    invalid(location, 'meta.request', 'an object', raw);
  }

  assertNoUnknownKeys(raw, REQUEST_KEYS, location, 'meta.request');

  const request: HTTPRequestContract = {};

  if (raw.params !== undefined) {
    request.params = readRef(raw.params, location, 'meta.request.params');
  }
  if (raw.query !== undefined) {
    request.query = readRef(raw.query, location, 'meta.request.query');
  }
  if (raw.body !== undefined) {
    request.body = readRequestBody(raw.body, location);
  }

  return request;
}

function readResponseContent(
  content: unknown,
  location: string,
  status: string,
): Record<string, HTTPResponseContentEntry> {
  if (!isPlainObject(content)) {
    invalid(location, `meta.responses["${status}"].content`, 'an object', content);
  }

  const entries = Object.entries(content);

  if (entries.length === 0) {
    throw new Error(
      `invalid meta.responses["${status}"].content on ${location}: must declare at least one media type`,
    );
  }

  const result: Record<string, HTTPResponseContentEntry> = {};

  for (const [mediaType, rawEntry] of entries) {
    if (mediaType.trim() === '') {
      throw new Error(
        `invalid meta.responses["${status}"].content on ${location}: media type must be a non-empty string`,
      );
    }
    if (!isPlainObject(rawEntry)) {
      invalid(
        location,
        `meta.responses["${status}"].content["${mediaType}"]`,
        'an object',
        rawEntry,
      );
    }

    const path = `meta.responses["${status}"].content["${mediaType}"]`;

    assertNoUnknownKeys(rawEntry, CONTENT_ENTRY_KEYS, location, path);

    result[mediaType] =
      rawEntry.schema === undefined
        ? {}
        : { schema: readRef(rawEntry.schema, location, `${path}.schema`) };
  }

  return result;
}

function readResponseEntry(raw: unknown, location: string, status: string): HTTPResponseEntry {
  if (!isPlainObject(raw)) {
    invalid(location, `meta.responses["${status}"]`, 'an object', raw);
  }

  assertNoUnknownKeys(raw, RESPONSE_KEYS, location, `meta.responses["${status}"]`);

  if (typeof raw.description !== 'string' || raw.description.trim() === '') {
    invalid(
      location,
      `meta.responses["${status}"].description`,
      'a non-empty string',
      raw.description,
    );
  }

  return {
    description: raw.description,
    ...(raw.content === undefined
      ? {}
      : { content: readResponseContent(raw.content, location, status) }),
  };
}

function readResponses(raw: unknown, location: string): HTTPResponsesContract {
  if (!isPlainObject(raw)) {
    invalid(location, 'meta.responses', 'an object', raw);
  }

  const entries = Object.entries(raw);

  if (entries.length === 0) {
    throw new Error(`invalid meta.responses on ${location}: must declare at least one status`);
  }

  const responses: HTTPResponsesContract = {};

  for (const [status, rawEntry] of entries) {
    if (status !== 'default' && !STATUS_PATTERN.test(status)) {
      throw new Error(
        `invalid meta.responses on ${location}: "${status}" is not a status code (100-599) or "default"`,
      );
    }

    responses[status] = readResponseEntry(rawEntry, location, status);
  }

  return responses;
}

/** Reads `route.meta`, rejecting the removed `meta.schema` namespace with a migration message. */
function readMeta(route: RouteView | undefined): Record<string, unknown> | undefined {
  if (route === undefined) {
    return undefined;
  }

  const meta = route.meta as unknown;

  if (meta === undefined) {
    return undefined;
  }
  if (!isPlainObject(meta)) {
    throw new Error(
      `invalid meta on ${routeLocation(route)}: expected an object, got ${describeValue(meta)}`,
    );
  }
  if (Object.hasOwn(meta, 'schema')) {
    throw new Error(
      `invalid meta.schema on ${routeLocation(route)}: meta.schema is no longer supported; declare meta.request and meta.responses instead (see modules/schema/README.md)`,
    );
  }

  return meta;
}

/**
 * readContract - Normalizes and shape-checks a route's flat HTTP contract. Returns `undefined` for
 *                a route with no `meta.request` and no `meta.responses` (the common case - most
 *                routes declare neither). Throws a plain `Error` (programmer error, not a client
 *                4xx) naming the route, the offending key and the expected shape; a legacy
 *                `meta.schema` is rejected with an explicit migration message.
 *
 * @param {RouteView | undefined} route - `context.route`, or any route from the router.
 *
 * @returns {HTTPContract | undefined} Normalized contract; `responses` is `{}` when undeclared.
 */
function readContract(route: RouteView | undefined): HTTPContract | undefined {
  if (route === undefined) {
    return undefined;
  }

  const meta = readMeta(route);

  if (meta === undefined) {
    return undefined;
  }
  if (meta.request === undefined && meta.responses === undefined) {
    return undefined;
  }

  const location = routeLocation(route);

  return {
    ...(meta.request === undefined ? {} : { request: readRequest(meta.request, location) }),
    responses: meta.responses === undefined ? {} : readResponses(meta.responses, location),
  };
}

export default readContract;

export type {
  HTTPContract,
  HTTPRequestBodyContract,
  HTTPRequestContract,
  HTTPResponseContentEntry,
  HTTPResponseEntry,
  HTTPResponsesContract,
  SchemaRef,
};
export { readContract };
