<!-- cspell:ignore craete -- deliberately misspelled below, as an example typo. -->

# Bakery.js -- Schema

Standard-Schema-based request validation: a `SchemaRegistry` (id -> schema) and a `validate()`
step factory that validates `params`/`query`/`body` against a route's declared schema ids and
turns failures into `HttpError(400, 'Validation Failed', { details: { issues } })`.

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

const schemas = new SchemaRegistry({ toJSONSchema: (s) => z.toJSONSchema(s) })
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
| `toJSONSchema(id)` | See below. |
| `export()` | `{ [id]: jsonSchema }` for every registered schema - the OpenAPI `components.schemas` shape. Throws (whole call) if any entry can't be converted. |

### id shape

`/^[A-Za-z0-9][A-Za-z0-9._-]*$/` - deliberately the same character set OpenAPI allows for
`components.schemas` keys, so `export()`'s result can be dropped into an OpenAPI document without
renaming anything. Convention (not enforced): `<domain>.<shape>`, e.g. `user.create`, `user.id`,
`list.query`. Don't encode the slot (body/query/params) into the id - the same shape can be reused
across slots.

### `toJSONSchema()` resolution order

Standard Schema does not itself define JSON Schema export - it's a vendor extension, and this
module cannot import any specific validator library. Resolution order:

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

## Route `meta.schema`

```ts
interface SchemaMeta {
  params?: string; // registry id
  query?: string;  // registry id
  body?: string;   // registry id
}
```

**MVP only accepts registry ids (strings), not inline schema objects.** This is deliberate, not an
oversight: `SchemaRegistry.export()`'s OpenAPI `components.schemas` shape needs a stable key per
schema, and an inline schema has no natural id to hang a `$ref` off. Register even one-off shapes.
`SchemaRef` may be relaxed to `string | StandardSchemaV1` later - that's a backward-compatible
change; going the other way would not be.

**`headers` and `responses` are reserved key names, not implemented.** They are intentionally
*not* part of the `SchemaMeta` type - putting them in the type (even annotated "reserved, not
validated") would let route registration and any future meta-namespace validation silently accept
them as legitimate, while validating nothing. That is a worse failure mode than "the field doesn't
exist yet": don't use `meta.schema.headers` or `meta.schema.responses` for anything else, they may
be implemented in a future version.

```ts
import Router from '#modules/router';
import { SchemaRegistry, validate } from '#modules/schema';

const router = new Router({ prefix: '/api' });

router.addGlobalSteps(validate({ registry: schemas }));

router.POST('/users', createUser).updateMeta({
  id: 'user.create',
  schema: { body: 'user.create' },
});

router.GET('/users/:id', getUser).updateMeta({
  id: 'user.get',
  schema: { params: 'user.id' },
});
```

`updateMeta()` is a **shallow merge** - a second `updateMeta({ schema: ... })` call replaces the
whole `schema` namespace, it does not merge into its individual keys (`params`/`query`/`body`).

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

Programmer errors - an unresolvable schema id (typo'd in `meta.schema`), a malformed
`meta.schema` shape, a schema that throws instead of returning a Standard Schema result - are
plain `Error`s, not `HttpError`s, and fall through to an opaque 500. They are never reshaped into
a 4xx that would leak an internal schema id to the client.

## Catching typo'd schema ids before they ship: `assertSchemaRefs()`

A typo like `meta.schema.body: 'user.craete'` is invisible until the first real request hits that
route, at which point it's an opaque 500. Call `assertSchemaRefs()` once at application startup,
after every route and every schema is registered:

```ts
import { assertSchemaRefs } from '#modules/schema';

const { total, withSchema } = assertSchemaRefs(router.getAllRoutes(), schemas);
console.info(`${withSchema}/${total} routes declare a schema`);
```

Throws a single `Error` listing every unresolved `meta.schema.*` reference (with route method +
path) if anything doesn't resolve; otherwise returns `{ total, withSchema }` for a one-line startup
log. This is the only mitigation for the typo risk above - once the meta -> steps compiler lands,
this check moves to compile time and stops being something you have to remember to call.

## `context.valid`: reading the validated (and possibly coerced) value

On success, `validate()` calls `context.provide('valid', { params, query, body })`. Validators
that coerce (`z.coerce.number()`, `.default()`, ...) return a transformed `value` - that
transformed value is what lands in `context.valid`, not in `context.request`:

```ts
router.GET('/users', listUsers).updateMeta({ schema: { query: 'list.query' } });

async function listUsers(context) {
  context.request.query.page; // '1' - raw string, untouched
  context.valid.query.page;   // 1   - coerced by the schema
}
```

Only slots that were declared in `meta.schema` are populated on `context.valid` - an undeclared
slot is `undefined`, not the raw unvalidated input for that slot.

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
  "expected object, received undefined" rather than "JSON parse error". `lib/request.ts` is
  intentionally not touched by this module.
- **No development-mode response validation.** Planned for a later phase; response-side validation
  needs `context.response`'s read/write timing sorted out first.
- **No OpenAPI docs endpoint / Console integration.** This module only guarantees the data those
  would consume is available and serializable (`list()`, `export()`).

## Escape hatch reference

```ts
router.POST('/x', auth, validate({ registry }), handler);
```
