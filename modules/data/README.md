# Data Module

> **Status**: Phase 1 implemented and shipping (sqlite dialect end-to-end - channel 1, channel 2,
> `connect()`/`close()`, `DataError`, drift check, request-time injection; see
> `docs.local/V0907-data-phase1-implementation-recap.md` for the implementation record and
> `docs.local/P0906-data-permission-module-design.md` for the original design). postgres/mongo
> (Phase 2) are declaration-only today - `register()` accepts their config shape, but
> `connect()`/any use throws `DataError('unsupported')` and no driver is ever imported. Sections
> below describe the full target API; anything Phase-2-only is called out explicitly.

A generic data-access layer for bakery.js. It lets framework modules (permission is the first
consumer) and application steps/handlers read and write **sqlite (default), postgres or mongodb**
through one uniform API, while keeping an escape hatch to each database's native capabilities.

Principles:

- **Document-shaped models**: string `id`, scalar + JSON fields, relations expressed as embedded
  id arrays. No cross-database JOIN, no cross-entity transactions, no migration framework.
- **Two channels**:
  - Channel 1 — a thin, ORM-like uniform CRUD layer (permission module uses only this).
  - Channel 2 — native access (raw SQL / raw collection) on the same connection, for when the
    wrapper cannot express what you need.
- **KISS**: whitelisted filters, no query-builder chain, no include/populate, no hidden ORM.

## Quick start

```ts
import Bakery from '#bakery';
import { Data } from '#modules/data';
import { Router } from '#modules';
import { Permission } from '#modules/permission';

const data = new Data();

// 1. Register a database (default name 'main'; sqlite is the zero-dependency default)
data.register({ dialect: 'sqlite', file: ':memory:' });
// data.register({ dialect: 'sqlite', file: './var/bakery.sqlite' });
// data.register('reporting', { dialect: 'postgres', url: process.env.PG_URL });

// 2. Declare document-shaped models under a namespace scope (bind which database: default 'main')
const perm = data.scope('permission', { database: 'main' });
const userModel = perm.model('user', {
  fields: { userId: 'string', name: 'string?', roles: ['string'] },
  indexes: [{ fields: ['userId'], unique: true }],
});

// 3. Use channel 1 anywhere (module code at boot, or request-time via context.data)
await userModel.create({ userId: 'lane', roles: ['r_admin'] });
const lane = await userModel.findOne({ where: { userId: 'lane' } });
const { affected, row } = await userModel.update(
  { where: { id: lane.id, revision: lane.revision } },
  { roles: ['r_viewer'] },
);

// 4. Mount into the request pipeline (context.data read-only model view)
bakery.addSteps(data.context());
bakery.addSteps(router.routing());

await data.close(); // tests / graceful shutdown
```

## Registering databases

`Data.register(name?, config)` is **pure declaration** — synchronous, does not connect and does
not import any driver. Connections are opened lazily on first use, or eagerly with
`await data.connect()`. `close()` / `closeAll()` close connections (required for tests and
graceful shutdown). Registering without a name registers `'main'`.

The config is a discriminated union per dialect, with an `options` bag that is **passed through
verbatim to the official driver** — the framework never re-implements driver-specific options
(connection pools, TLS, Atlas cluster settings, ...).

```ts
// sqlite (default) — zero external dependency
data.register({ dialect: 'sqlite', file: ':memory:' });       // or a file path
data.register({ dialect: 'sqlite', file: './var/bakery.sqlite' });

// postgres — simple URI
data.register('reporting', { dialect: 'postgres', url: process.env.PG_URL });

// mongo — simple URI
data.register('main', { dialect: 'mongo', url: 'mongodb://127.0.0.1:27017', database: 'bakery' });

// complex/cloud setups — options are forwarded to the driver untouched
data.register('main', {
  dialect: 'mongo',
  url: 'mongodb+srv://user:pw@cluster0.abc.mongodb.net/?retryWrites=true&w=majority',
  database: 'bakery',
  options: { maxPoolSize: 50, serverSelectionTimeoutMS: 5000, appName: 'bakery' },
});
data.register('analytics', {
  dialect: 'postgres',
  url: process.env.ANALYTICS_PG_URL,
  options: { max: 20, ssl: true },
});
```

Drivers are loaded with dynamic `import()` only when a dialect is registered, and are injectable:

| dialect | driver | notes |
| --- | --- | --- |
| `sqlite` | `bun:sqlite` `Database` | built-in, sync driver wrapped to an async API; **dynamic import** keeps the module loadable outside Bun (vitest) |
| `postgres` | `Bun.SQL` | official, zero dependency, async with pool; alternative drivers can be injected |
| `mongo` | official `mongodb` driver | works on Bun per official guidance; injectable |

**Naming / storage mapping**: scope `permission` + model `user` →
table `permission_user` (sqlite/postgres) / collection `permission.user` (mongo).
Override with `model('user', { ..., table: 'legacy_users' })` when taking over existing data.

## Models

```ts
const scope = data.scope('myModule', { database: 'main' }); // namespace prefix + database binding
const books = scope.model('book', {
  fields: {
    title: 'string',
    price: 'number',
    active: 'boolean',
    meta: 'json',          // nested object / arbitrary JSON
    tags: ['string'],      // embedded id/string array (relations live here)
  },
  indexes: [{ fields: ['title'], unique: true }, { fields: ['active'] }],
});
```

- Field types (v1): `'string' | 'number' | 'boolean' | 'json' | ['string']`; optional via `?`
  suffix (`'string?'`). Row types are inferred from the field declaration (mapped types; no `as`).
- Every model has an auto-generated sortable string `id` and a `revision` counter maintained by
  the framework (incremented automatically on a successful optimistic write).
- Startup: tables/collections and indexes are created if missing (`CREATE TABLE IF NOT EXISTS`,
  `CREATE INDEX IF NOT EXISTS`, mongo `createIndexes`), then a **read-only drift check** warns or
  throws when the stored schema no longer matches the model (no migration/diff framework).

## Channel 1 — uniform CRUD

| method | semantics |
| --- | --- |
| `findById(id)` | `Row \| null` (null when missing, never throws) |
| `findOne({ where })` | first match or `null` |
| `findMany({ where?, orderBy?, limit?, offset? })` | array |
| `count({ where? })` / `exists({ where? })` | number / boolean (don't use `count` as exists) |
| `create(data)` | returns the full row (generated `id`/`revision`) |
| `createMany([...])` | seeding / import |
| `update({ where }, patch)` | returns `{ affected, row? }`; **whole-field replacement** for array/JSON fields |
| `updateById(id, patch, options?)` | convenience; pass `options.revision` for optimistic locking |
| `delete({ where })` / `deleteById(id)` | affected count |

```ts
await books.findById('bk_1');
await books.findMany({
  where: { tags: { has: 'ts_fiction' }, active: true },
  orderBy: { createdAt: 'desc', id: 'asc' },
  limit: 20,
  offset: 0,
});
await books.findMany({ where: { title: { startsWith: 'The ' } } }); // prefix search
```

### Filter (where) — whitelist DSL

Only these shapes (v1), translated per dialect behind the scenes:

| shape | meaning | sqlite / postgres | mongo |
| --- | --- | --- | --- |
| `{ field: value }` | equality | `WHERE field = ?` | `{ field: value }` |
| `{ field: { in: [...] } }` | scalar in set | `WHERE field IN (…)` | `{ field: { $in: […] } }` |
| `{ arr: { has: value } }` | array contains | `json_each` (sqlite) / jsonb operator (pg) | native array match |
| `{ str: { startsWith: p } }` | prefix | `LIKE p || '%'` (bound) | anchored prefix regex |

No `$or` / `$gt` / `$like`, no chainable builder, no `include`/`populate` slots. To fetch related
rows, read the embedded id array then `findMany({ where: { id: { in: [...] } } })` and assemble in
application code.

### Ordering, time, errors

- `orderBy` is an object `{ createdAt: 'desc', id: 'asc' }` (stable, extensible); default ordering
  is by `id` ascending.
- Timestamps are unified as **epoch milliseconds numbers**.
- Errors are normalized to `DataError extends Error { code, cause }`. The v1 code set: `unique_violation`,
  `conflict`, `not_found`, `not_connected`, `unsupported`, `schema_drift`, `invalid_data` (a value
  read back from storage no longer matches its field's declared type or, for a JSON/array field,
  isn't valid JSON at all - only reachable if the channel-2 raw escape hatch wrote something
  channel 1 itself never would), `busy` (another connection or transaction holds a conflicting
  lock on the same database - sqlite's `SQLITE_BUSY`/`SQLITE_LOCKED`; distinct from `conflict`,
  which is an optimistic-lock revision mismatch, not lock contention - "try again later" vs. "your
  data is stale") — the three databases report failures very differently; this is where they
  converge.

## Channel 2 — native access

Grab a strongly-typed handle per dialect with `data.db(name)`; raw access is **not** exposed on
`scope` or `context.data` (keeps "framework modules use channel 1" a type-level constraint).

```ts
const db = data.db('reporting'); // Db<'postgres'> — per-dialect types, never a union

const rows = await db.raw.sql<{ day: string; total: number }>(
  'select date_trunc($1, created_at) as day, sum(amount) as total from orders group by 1',
  ['day'],
);
const { affected } = await db.raw.run('update books set price = ? where id = ?', [9.9, 'bk_1']);

await db.transaction(async (tx) => {
  // native statements only; transactions belong to channel 2
});
```

Rules: raw queries use value-bound parameters only (no string concatenation); results keep the
driver's raw types (annotate with `raw<T>`); for mongo the handle exposes
`db.raw.collection(name)` / `db.raw.aggregate(...)`.

## Request-time injection

```ts
bakery.addSteps(data.context()); // context.provide('data', { read-only model view })
```

Steps read `context.data.<model>` (snapshot semantics: re-read after `await next()`). The write
handle stays with the data module. Types are declared via module augmentation on the context
types. Mounting twice gives a readable error.

## How SQL and NoSQL differences are flattened (under the hood)

Each backend implements one small `Dialect` interface; everything above is a thin translation on
top. The wrapper never pretends the databases share a query language.

```ts
interface Dialect {
  connect(): Promise<void>;
  ensureModel(model: ModelDef): Promise<void>; // CREATE TABLE/INDEX IF NOT EXISTS · createIndexes · drift check (before indexes)
  select(model: ModelDef, q: Query): Promise<Row[]>;
  count(model: ModelDef, where: Where): Promise<number>;   // COUNT(*) - avoids loading matching rows just to read .length
  exists(model: ModelDef, where: Where): Promise<boolean>; // SELECT 1 ... LIMIT 1
  insert(model: ModelDef, row: Row): Promise<Row>;               // INSERT … RETURNING · insertOne
  insertMany(model: ModelDef, rows: Row[]): Promise<Row[]>;      // one atomic batch insert (own transaction)
  patch(model: ModelDef, where: Where, patch: Row): Promise<{ affected: number; row?: Row }>; // UPDATE … RETURNING * (row only when affected === 1)
  // Atomic optimistic-lock decision for updateById(): a guarded UPDATE and, only if it matched
  // nothing, the conflict-vs-not-found existence check happen as one dialect call with no `await`
  // between them - two separate awaited calls would leave a window for a concurrent write to land
  // and turn a real conflict into a false not_found.
  patchById(model: ModelDef, id: string, revision: number | undefined, patch: Row):
    Promise<{ status: 'updated'; row: Row } | { status: 'conflict' } | { status: 'not_found' }>;
  remove(model: ModelDef, where: Where): Promise<number>;
  close(): Promise<void>;
}
```

`count`/`exists`/`insertMany`/`patchById` were added after this table was first drafted - channel
1's `Model` needed real dialect-level primitives for them rather than composing `select()`/
`patch()` + a second read, both for performance (`count()` no longer loads every matching row) and
correctness (composing two separate `await`ed dialect calls for the optimistic-lock path left a
race window for a concurrent write - see the implementation recap's codex-review-round-2 section
for the concrete repro).

| concern | sqlite / postgres | mongo |
| --- | --- | --- |
| storage layout | one table per model; scalars → columns, arrays/JSON → JSON text / jsonb | one collection per model; document per row |
| identity | `id TEXT PRIMARY KEY` | `_id` stored as string (never ObjectId) |
| optimistic lock | `UPDATE … WHERE id=? AND revision=?` then `revision = revision + 1` | `updateOne` with revision filter + `$inc` |
| "array contains" | `EXISTS(SELECT 1 FROM json_each(col) WHERE value = ?)` / jsonb `@>` | `{ arr: value }` multikey match |
| write atomicity | single statement | single document |
| failure shapes | normalized to `DataError.code` | same |

Everything that cannot be expressed uniformly stays out of channel 1 (joins, aggregations,
cross-entity transactions) and is reachable through channel 2 — the "degrade per query" rule
mirrors mainstream practice (Prisma `$queryRaw`, Kysely `sql`, Mongoose `collection`).

## Project layout & tests

```
modules/data/
  Data.ts  Scope.ts  Model.ts
  dialects/sqlite.ts            // postgres/mongo dialects are Phase 2 - not implemented yet
  errors.ts  fields.ts  query.ts  id.ts  types.ts  index.ts
tests/modules/data/
  suite.js         // runDialectSuite: the shared, dialect-agnostic channel-1/lifecycle contract
  dialect.test.js  // drives the suite per dialect + supplies sqlite's `nativeFixtures`
  types.test.ts    // expectTypeOf compile-time contract checks (`.ts`, not `.js` - see below)
```

This module's own tests run under **`bun test tests/modules/data`**, not the rest of the repo's
`vitest` suite (`vitest.config.js` excludes this directory from both collection and coverage) -
the full repo-wide migration to `bun:test` is a separate, not-yet-started effort tracked
independently of this module. `types.test.ts` is `.test.ts` rather than the repo's usual
`*.test.js` because `expectTypeOf<T>()`'s generic call syntax (`<T>`) only parses under a
TypeScript grammar.

`runDialectSuite(dialectName, makeConfig, options)` is the single source of truth for channel-1/
lifecycle behavior, written to be dialect-agnostic: it only ever calls the public `Data`/`Scope`/
`Model` API, never dialect-specific SQL. Tests that inherently need native/raw access - channel 2
itself, `PRAGMA`-style storage introspection, deliberately drifting or corrupting a table, a
`CHECK` constraint channel 1 has no knowledge of - are grouped separately and only run when the
caller supplies a `nativeFixtures` implementation (`dialect.test.js` supplies sqlite's). A future
Phase 2 postgres/mongo run either supplies its own native-syntax fixtures object of the same
shape, or leaves that group skipped, without touching a single assertion in the dialect-agnostic
groups. sqlite always runs; postgres/mongo are registered with `skip: true` until their `Dialect`
exists (Phase 2) - the flag is a hardcoded boolean, not an environment-variable check, so an
unrelated `PG_URL`/`MONGO_URL` in the environment can never accidentally enable a suite there is no
dialect to satisfy yet.

Error layering follows the repo: argument errors → `TypeError` (validate up front, and thrown
*synchronously* even from an otherwise-async method - see `Model.ts`/`Data.ts`'s file headers for
why each public method is declared without `async`), runtime failures → `DataError`, non-fatal
issues → `console.warn`. Mapping `DataError` to an HTTP error is the consumer's job (a helper may
be provided); `modules/data` never imports the HTTP error module.

## Status / roadmap

| phase | scope | status |
| --- | --- | --- |
| Phase 1 | sqlite dialect end-to-end (channel 1 + raw + connect/close + DataError + drift check) + suite + demo | done |
| Phase 2 | postgres (`Bun.SQL`) and mongo adapters + 3-dialect compliance suite | not started |
| Phase 3 | permission module on channel 1 (dogfood) | not started |
| Phase 4 | session integration, exports (`modules/index.ts`), demos, docs.local retrospective | not started |

Design decisions and open items: `docs.local/P0906-data-permission-module-design.md`.
