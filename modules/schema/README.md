<!-- cspell:ignore craete -- deliberately misspelled below, as an example typo. -->

# Bakery.js -- Schema

Standard-Schema-based request validation: a `SchemaRegistry` (id -> schema) and a `validate()`
step factory that reads a route's flat HTTP contract (`meta.request` / `meta.responses`), validates
`params`/`query`/`body` against the declared schema ids, and turns failures into
`HttpError(400, 'Validation Failed', { details: { issues } })` (a body media-type mismatch is
`HttpError(415)`).

The same contract is the input to **strict directional JSON Schema export**
(`registry.toJSONSchema(id, { io, target })`) which the planned OpenAPI generator consumes. The
`meta.schema` namespace used before this version is **removed** - see
[Route contract](#route-contract-metarequest--metaresponses).

## Contract: Standard Schema, not a specific library

This module validates against the [Standard Schema v1](https://standardschema.dev) interface, not
against Zod/Valibot/TypeBox directly. Any schema whose object exposes a `~standard.validate`
function in that shape can be registered - Zod v4, Valibot, ArkType, and TypeBox all implement it
natively.

The interface is **vendored** into `modules/schema/types.ts`, not imported from
`@standard-schema/spec`. bakery.js ships `.ts` source directly (no build step, `package.json`'s
`main` is `index.ts`), so a `import type ... from '@standard-schema/spec'` line would be resolved
by every *consumer's* `tsc`, which means the package would have to be a real `dependency`, not a
`devDependency`. That is not worth adding for a single interface while the framework's runtime
dependency list is being trimmed elsewhere. TypeScript's structural typing makes this safe: a Zod
schema satisfies the vendored type without importing it.

Trade-off: if standardschema.dev ships a v2 spec, `types.ts` needs a manual update.
`isStandardSchema()` warns (via `console.warn`) but still accepts a schema whose
`~standard.version` isn't `1`, rather than rejecting it outright.

## SchemaRegistry

Not a singleton - this codebase has no module-level mutable state (see root `CLAUDE.md`), so an
application creates its own instance and passes it explicitly wherever it's needed:

```ts
import { z } from 'zod';
import { SchemaRegistry } from '#modules/schema';

const schemas = new SchemaRegistry({
  // Strict, directional converter - used by toJSONSchema(id, { io, target }). Zod v4 implements
  // `~standard.jsonSchema` itself, so this line is optional for Zod; it is the adapter hook for
  // validators that only implement `~standard.validate`.
  jsonSchema: (schema, { io, target }) => z.toJSONSchema(schema, { io, target }),
})
  .register('user.id', z.object({ id: z.uuid() }))
  .register('user.create', z.object({ name: z.string().min(1), email: z.email() }))
  .register('list.query', z.object({ page: z.coerce.number().int().min(1).default(1) }));
```

API:

| Member | Behavior |
| --- | --- |
| `register(id, schema)` | Registers `schema` under `id`. Chainable. Invalid `id` / non-Standard-Schema `schema` -> `TypeError`. Duplicate `id` -> `Error` (not overwritten, not warned - a repeated `register()` call is a direct programming mistake, same split as `Node#addRoute`). |
| `registerAll(entries)` | N calls to `register()`. Same failure semantics; does **not** roll back entries already registered before a failing one. |
| `has(id)` | `boolean`, never throws. |
| `get(id)` | Schema or `undefined`. |
| `resolve(id)` | Schema or throws `Error` - use this where an unknown id is a bug, not a normal case (this is what `validate()` uses internally). |
| `size` | Read-only count (`Object.defineProperties` getter, no setter - matches `Router`'s pattern). |
| `list()` | `ReadonlyArray<{ id, vendor, version }>` - JSON-serializable summary for IR-lite / startup logging, not for validation. |
| `toJSONSchema(id)` | Legacy, direction-less export. See below. |
| `toJSONSchema(id, { io, target })` | Strict, directional export (`io: 'input' \| 'output'`, `target: 'draft-2020-12'`). See [Strict export](#strict-directional-export). |
| `export()` | `{ [id]: jsonSchema }` for every registered schema via the legacy path. **Not** a drop-in OpenAPI `components.schemas` map - see below. Throws (whole call) if any entry can't be converted. |

### id shape

`/^[A-Za-z0-9][A-Za-z0-9._-]*$/` - deliberately the same character set OpenAPI allows for
`components.schemas` keys, so a registered id can be reused as a component name without renaming
anything. That does **not** make `export()` a drop-in `components` map (local `$ref`s are not
relocated and there is no input/output split); consuming documents must go through the strict
export path plus the planned OpenAPI generator. Convention (not enforced): `<domain>.<shape>`,
e.g. `user.create`, `user.id`, `list.query`. Don't encode the slot (body/query/params) into the id
- the same shape can be reused across slots and across request/response directions.

### `toJSONSchema(id)` - legacy resolution order

Standard Schema does not itself define JSON Schema export, and this module cannot import any
specific validator library. This one-argument path is kept for backward compatibility only; it has
no input/output direction and its result is not promised to be embeddable. Resolution order:

1. **The converter injected at construction** (`new SchemaRegistry({ toJSONSchema: (s) => z.toJSONSchema(s) })`).
   One line on the application side, zero dependencies on the framework side.
2. **TypeBox pass-through**: if `~standard.vendor === 'typebox'`, the schema object *is* JSON
   Schema - returned as a structured clone with `~standard` stripped first (stripping before
   `structuredClone` matters: `~standard.validate` is a function, and `structuredClone` throws
   `DataCloneError` on functions - clone-then-strip fails). This is checked by **vendor name**,
   never by shape/duck-typing: Valibot schemas also carry top-level `type`/`kind`/`expects` keys
   while being Valibot, not JSON Schema - shape-based detection would misidentify them.
3. **Neither applies** -> throws `Error`, naming both the schema id and the vendor. This module
   never does a sniffing `import('zod')` - that would be a hidden, environment-dependent optional
   runtime dependency.

### Strict directional export

```ts
registry.toJSONSchema('user.create', { io: 'input', target: 'draft-2020-12' });
registry.toJSONSchema('user.view', { io: 'output', target: 'draft-2020-12' });
```

`io` and `target` are both required (`io: 'input' | 'output'`, `target: 'draft-2020-12'`).
Resolution order, and the guarantees that make the result usable for OpenAPI generation:

1. **The `jsonSchema` converter** passed to the constructor, called as
   `(schema, { id, io, target, vendor })`. A throwing converter, an invalid result, or a returned
   Promise fails the export - there is no "try the next converter".
2. **The schema's own Standard JSON Schema exporter**:
   `schema['~standard'].jsonSchema.input | output({ target })`. Zod v4 implements this; a schema
   that only implements `~standard.validate` has no direction and lands in step 3.
3. **Explicit failure**: `JSONSchemaExportError` naming the schema id, `io`, `target`, and vendor.

Unlike the legacy path, the strict path **never** falls back to the legacy converter or the
TypeBox pass-through - neither can prove direction, and silently exporting an output-shaped schema
as "input" is worse than failing. Additional guarantees:

- **Synchronous only.** A Promise/thenable result is an error, never serialized as `{}`.
- **Boolean or plain-object root.** Arrays, primitives (other than boolean), `undefined`, functions
  and symbols are rejected.
- **JSON-safe, recursively.** `BigInt`, non-finite numbers, `Date`/`Map`/`Set`/class instances,
  accessors and cycles are rejected; diagnostics carry an RFC 6901 JSON Pointer
  (`/properties/user/anyOf/0`). Non-enumerable and symbol-keyed properties are ignored, because
  they cannot appear in JSON (Zod's own `~standard.jsonSchema` result carries hidden metadata that
  way).
- **Dialect check.** A declared `$schema` must be the requested dialect (or omit `$schema`);
  `draft-07` or `openapi-3.0` output can not be passed off as `draft-2020-12`.
- **Deep copy.** Each call returns a fresh snapshot, so a caller mutating a generated document
  cannot corrupt the registry. An optional per-generation `Map` cache (`id` + `io` + `target`) is
  available to batch consumers (the OpenAPI generator), never reused across generations.
- **`$ref` is not rewritten.** A recursive schema may legitimately export `$ref: "#"`; embedding
  it into `components` is the generator's job, not this method's.

`export()` remains the legacy `{ [id]: jsonSchema }` helper. Despite ids being valid
`components.schemas` key names, its output is **not** a drop-in `components` map: local `$ref`s are
not relocated, `$id`/anchors are not handled, and there is no input/output split.

## Route contract: `meta.request` / `meta.responses`

```ts
interface HTTPRequestContract {
  params?: string; // registry id
  query?: string;  // registry id
  body?: {
    required?: boolean; // default false; `true` => a missing body is a 400
    content: {
      // first version accepts only this media type
      'application/json': { schema: string };
    };
  };
}

interface HTTPResponsesContract {
  [status: string]: {
    // '100'..'599', or 'default'
    description: string; // required
    content?: {
      // omitted = no response body
      [mediaType: string]: { schema?: string };
    };
  };
}
```

**Only registry ids (strings), not inline schema objects.** A stable id is what a JSON Schema
`$ref` (and an OpenAPI component name) needs; register even one-off shapes. `params`/`query`/
`body.content[...].schema` and every response `content[...].schema` may reference the same id
across slots and across request (input) and response (output) directions - the direction is chosen
by the consumer, not by the id.

```ts
import Router from '#modules/router';
import { SchemaRegistry, validate } from '#modules/schema';

const router = new Router({ prefix: '/api' });

router.addGlobalSteps(validate({ registry: schemas }));

router.POST('/users', createUser).updateMeta({
  id: 'user.create',
  request: {
    body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
  },
  responses: {
    201: {
      description: 'Created',
      content: { 'application/json': { schema: 'user.create' } },
    },
  },
});

router.GET('/users/:id', getUser).updateMeta({
  id: 'user.get',
  request: { params: 'user.id' },
  responses: {
    200: {
      description: 'The requested user',
      content: { 'application/json': { schema: 'user.id' } },
    },
  },
});
```

`meta.request` and `meta.responses` are **framework-reserved namespaces** (HTTP contract data);
every other `meta.*` key remains application data. `meta.openapi` (`operationId` / `summary` /
`description` / `tags` / `deprecated` / `hidden` / `security`) is reserved for the planned OpenAPI
generator.

### Breaking change: `meta.schema` is removed

There is no compatibility read. A route that still declares `meta.schema` fails `validate()`,
`assertSchemaRefs()`, and `readContract()` with:

```text
invalid meta.schema on route POST /api/users: meta.schema is no longer supported; declare
meta.request and meta.responses instead (see modules/schema/README.md)
```

Migration mapping:

| Old | New |
| --- | --- |
| `schema: { params: 'user.id' }` | `request: { params: 'user.id' }` |
| `schema: { query: 'list.query' }` | `request: { query: 'list.query' }` |
| `schema: { body: 'user.create' }` | `request: { body: { content: { 'application/json': { schema: 'user.create' } } } }` |
| - | `responses: { 200: { description: '...', content: { 'application/json': { schema: '...' } } } }` |

`updateMeta()` is a **shallow merge** - a second `updateMeta({ request: ... })` call replaces the
whole `request` namespace rather than merging its keys (`params`/`query`/`body`).

### Runtime semantics (v2)

- `meta.request.body.required: true` -> a missing body is
  `HttpError(400, 'Validation Failed', { details: { issues: [{ source: 'body', path: '', message: 'request body is required' }] } })`.
  Without `required`, a missing body is simply not validated.
- A declared `body.content` media type selects the schema. If the request's `Content-Type` does not
  match any declared media type, the result is `HttpError(415, 'Unsupported Media Type')` with
  `details: { expected, received }` - not a 400. A request with no `Content-Type` at all is treated
  as a mismatch only when a body is actually present.
- Only `application/json` is supported for request bodies in this version; a contract declaring any
  other request media type is rejected when read. Response `content` media types are free-form
  (they are documentation for now).
- `context.valid` keeps carrying the validated/coerced values.

## Registering `validate()`: two hard rules

`validate({ registry })` is a `Step`. The recommended way to install it is
`router.addGlobalSteps(validate({ registry }))` on the **top-level app router only** - a global
step registered on the root node is spliced in as the *first* element of every matched route's
step chain, before any node/method/route steps, with zero router changes needed. There is also a
per-route escape hatch, same step function: `router.POST('/x', validate({ registry }), handler)`.

Two things you must respect, both are consequences of how `Router#merge()`/`addGlobalSteps()`
actually work (not bugs, not going to be "fixed" without a Router change):

1. **Scope leaks through `merge()`.** `addGlobalSteps()` adds to the *root* node's steps, and
   `merge()`/`globMerge()` unconditionally lifts a sub-router's root steps up onto the parent
   router's root. A sub-router calling `addGlobalSteps(validate({ registry: itsOwnRegistry }))`
   and then getting merged into the main app will validate **every** route in the app, not just
   its own prefix - and if two merged sub-routers each bring their own registry this way, every
   request runs `validate()` twice against a registry that doesn't recognize the other half of the
   app's schema ids, producing opaque 500s.
   **Rule: call `addGlobalSteps(validate(...))` exactly once, on the top-level app router. Every
   sub-router and every file loaded via `globMerge()` should use the per-route escape hatch
   instead, importing the top-level registry it needs.** For the same reason, schema
   *registration* (the `registry.register(...)` calls) should happen outside any file loaded by
   `globMerge()` too (e.g. a dedicated `app/schemas.ts` the entry point imports directly) -
   `globMerge()` swallows a file's top-level exceptions as a `console.warn` and silently skips
   that file's routes entirely (`Router.ts` `globMerge`), so a duplicate/invalid `register()` call
   there fails loudly in the wrong way.

2. **Global-step validation runs before auth.** A root-node global step is the first element of
   the matched step chain - earlier than any method step or route step, including whatever auth
   step a route adds. Wiring `validate()` in with `addGlobalSteps` means an unauthenticated request
   will have its body fully read and validated *before* being rejected by auth, which exposes the
   shape of your schemas (field names, constraints) to unauthenticated callers. If a route needs
   auth to run first, register `validate()` per-route, after the auth step:
   `router.POST('/x', auth, validate({ registry }), handler)`. (Once the sprint's planned
   meta -> steps compiler assigns explicit phases - execution / auth / rateLimit / validation /
   handler - this ordering will be enforced structurally and this caveat goes away.)

## Failure shape

A failed validation throws `HttpError(400, 'Validation Failed', { details: { issues } })`, which
flows through the existing `errorBoundary` + `jsonErrorHandler` pipeline like any other
`HttpError` - `validate()` does not build its own `Response`. Final response body:

```json
{
  "error": "Validation Failed",
  "details": {
    "issues": [
      { "source": "body", "path": "email", "message": "Invalid email" },
      { "source": "query", "path": "page", "message": "Expected number, received string" }
    ]
  }
}
```

Each issue has exactly three fields: `source` (`'params' | 'query' | 'body'`), `path` (dotted
string, `''` for a root-level issue, array indices inline as in `items.0.name`), `message`. The
raw per-vendor issue object is never forwarded as-is - different validators put different extra
fields on it, and some of that may not be safe to expose.

**The `message` text comes straight from whatever the schema author wrote.** This framework cannot
filter it - do not put server secrets or internal details into a schema's own error messages.

A declared body media-type mismatch is a different failure: `HttpError(415, 'Unsupported Media
Type')` with `details: { expected: [...], received: '<request Content-Type>' }`, exposed like any
other 4xx (see [Runtime semantics](#runtime-semantics-v2)).

Programmer errors - an unresolvable schema id (typo'd in `meta.request`/`meta.responses`), a
malformed contract shape, a legacy `meta.schema`, a schema that throws instead of returning a
Standard Schema result - are plain `Error`s, not `HttpError`s, and fall through to an opaque 500.
They are never reshaped into a 4xx that would leak an internal schema id to the client.

## Catching typo'd schema ids before they ship: `assertSchemaRefs()`

A typo like `meta.request.body.content['application/json'].schema: 'user.craete'` is invisible
until the first real request hits that route, at which point it's an opaque 500. Call
`assertSchemaRefs()` once at application startup, after every route and every schema is
registered:

```ts
import { assertSchemaRefs } from '#modules/schema';

const { total, withSchema } = assertSchemaRefs(router.getAllRoutes(), schemas);
console.info(`${withSchema}/${total} routes declare a schema`);
```

It checks **both request and response** references: `meta.request.params`/`query`/`body.content[...]`
and every `meta.responses[...].content[...].schema`. Throws a single `Error` listing every
unresolved reference (with route method, path, and the exact contract slot) if anything doesn't
resolve; otherwise returns `{ total, withSchema }` (`withSchema` = routes declaring at least one
reference) for a one-line startup log. Because it shares `readContract()` with `validate()`, a
legacy `meta.schema` or malformed contract fails here before any request can hit it. This is the
only mitigation for the typo risk above - once the meta -> steps compiler lands, this check moves
to compile time and stops being something you have to remember to call.

## `context.valid`: reading the validated (and possibly coerced) value

On success, `validate()` calls `context.provide('valid', { params, query, body })`. Validators
that coerce (`z.coerce.number()`, `.default()`, ...) return a transformed `value` - that
transformed value is what lands in `context.valid`, not in `context.request`:

```ts
router.GET('/users', listUsers).updateMeta({ request: { query: 'list.query' } });

async function listUsers(context) {
  context.request.query.page; // '1' - raw string, untouched
  context.valid.query.page;   // 1   - coerced by the schema
}
```

Only slots declared in `meta.request` are populated on `context.valid` - an undeclared slot is
`undefined`, not the raw unvalidated input for that slot.

`context.valid` is a read-only view (`context.provide()` - see `lib/provide.ts`); assigning to it
throws. Running `validate()` twice against the same request (e.g. accidentally combining the
global-step and per-route escape hatch on the same route, or violating rule 1 above) makes the
second call's `context.provide('valid', ...)` throw `namespace "valid" is already taken` - this is
the intended, fail-fast behavior, not a bug to route around with a `WeakMap`-based "allow a second
write" mechanism. If you see that error, you have `validate()` wired in twice for the same route.

## Known limitations (not fixed in this module, documented so they aren't a surprise)

- **Body may be read twice with different readers.** `context.request.body()` memoizes by reader
  type. If `validate()` reads the body with the default (content-type-inferred) reader and your
  handler later calls `context.request.body()` with a *different* explicit reader (e.g.
  `body('text')`), the second read hits the real `Request` again, which has already been
  consumed - `lib/request.ts`'s `body()` swallows that failure and returns `undefined`, so this
  shows up as a silently empty body, not an error. **If a route declares a `body` schema, its
  handler should read the body with the default reader.**
- **Malformed JSON produces a misleading validation message.** For the same reason above
  (`body()` swallows parse failures into `undefined`), a syntactically broken JSON body reads as
  "request body is required" (when `required: true`) or as "expected object, received undefined"
  rather than "JSON parse error". `lib/request.ts` is intentionally not touched by this module.
- **A body with no `Content-Type` cannot be validated.** With no header, `validate()` reads the
  body as JSON to tell "empty" from "present"; a present body then fails the media-type check with
  415. Send `Content-Type: application/json` (Bun's `fetch` does not add it for a string body).
- **No development-mode response validation.** Planned for a later phase; response-side validation
  needs `context.response`'s read/write timing sorted out first.
- **No OpenAPI docs endpoint / Console integration.** This module only guarantees the data those
  would consume is available and serializable (`list()`, `export()`, strict `toJSONSchema()`).

## Escape hatch reference

```ts
router.POST('/x', auth, validate({ registry }), handler);
```
