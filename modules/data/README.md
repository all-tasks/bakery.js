# Data module

`modules/data` gives an application a `Data` instance: one configured backend resource
(SQLite, PostgreSQL, and MongoDB today) with an explicit, awaitable `open()`/`close()` lifecycle,
synchronous model declarations, and a managed-native + raw-driver escape hatch. Construction never
performs I/O - only `open()` does.

The SQLite adapter needs no driver at all (`bun:sqlite` ships with Bun); PostgreSQL and MongoDB
load their driver through a dynamic `import()`, so a consumer installs only the one it uses.

## Design goals

- **One `Data` instance = one backend resource.** Not a registry of connections.
- **Explicit lifecycle.** No automatic or lazy connection; `open()`/`close()` are the only ways in
  and out.
- **A portable model contract.** Declarations look the same across backends; each adapter is
  responsible for making that contract real on its own driver.
- **Managed native + a final raw escape hatch**, for when the portable contract cannot express
  what you need.
- **Adapters are vertical slices.** Each backend owns its driver, schema inspection, and codec; no
  shared "generic SQL" layer is built ahead of a second relational adapter actually needing one.

## PostgreSQL

Install the optional driver in the consuming application:

```sh
bun add pg
```

```js
const data = new Data({ name: 'events', dialect: 'postgres', url: process.env.DATABASE_URL });
```

`pg` is dynamically imported, so SQLite consumers do not need it. A missing driver makes `open()`
fail with the installation command. PostgreSQL schemas are verified on first model use; incompatible
existing tables are rejected as `schema_drift` and are never migrated automatically. Portable `startsWith`
uses ASCII-only case-insensitive matching; non-ASCII case folding is not promised. Portable rows are frozen,
and `orderBy` places nulls first for ascending order and last for descending order.

Run the PostgreSQL walkthrough directly (requires a reachable server - see the demo's own error
message for a `docker run` command):

```bash
bun demos/16.data/postgres.js
```

## MongoDB

Install the optional driver in the consuming application:

```sh
bun add mongodb
```

```js
const data = new Data({
  name: 'events',
  dialect: 'mongo',
  url: process.env.MONGO_URL,
  database: 'app',
});
```

`mongodb` is dynamically imported, so SQLite/PostgreSQL consumers do not need it. A missing driver
makes `open()` fail with the installation command (`bun add mongodb`). MongoDB has no column/table
catalog to verify a declaration against, so schema verification instead keeps a self-described
snapshot of the last-accepted declaration in one metadata collection (`__data_schema`) per
database, compared on every `prepare()`; declared indexes (including uniqueness) are additionally
cross-checked against MongoDB's own live `listIndexes()` catalog, independent of that metadata -
dropping or altering a real index without touching the metadata still fails verification as
`schema_drift`. As long as that metadata document survives, neither check ever migrates or repairs
anything itself - a mismatch is reported, not fixed. That protection has exactly one hole, and it is
not a repair path: MongoDB has no live column catalog, so if the metadata document is ever lost or
deleted by hand, the next `prepare()` cannot tell "never prepared" from "record of a prior
preparation is gone", treats it as first use, and silently accepts the new declaration as the fresh
baseline - (re-)creating any index the declaration calls for, including one that was actually
dropped as real drift. Losing metadata therefore *does* make a dropped index reappear, but only as a
side effect of forgetting drift ever existed, not as an intentional guarantee. Do not delete
`__data_schema` documents by hand. The framework-owned `id` is a plain string stored as
MongoDB's own `_id` (never exposed as an `ObjectId`), and `updateById()` uses a single atomic
`findOneAndUpdate` - never a separate read followed by a write. That atomicity is proven under
genuine two-connection dispatch, not two `Promise`s racing on one event loop - but unlike the
SQLite/PostgreSQL adapters' own race tests, this adapter does not claim server-side physical overlap
(an observable lock-wait window): a standalone MongoDB instance has no replica set, so
`session.startTransaction()` - the only way to manufacture such a window artificially - is
unavailable, and a single atomic `findOneAndUpdate` leaves no read-then-write window to hold open in
the first place. What this adapter's own race test proves is narrower, and still real: under two
independent connections dispatched concurrently, the atomic CAS's *sequential outcome* is correct
(one write wins, the other sees `conflict`, the loser's data is left untouched) - not physical
overlap itself. Physical overlap evidence for this feature comes from the SQLite/PostgreSQL
adapters (see `tests/modules/data/mongo-adapter.test.js` for the full argument and its negative
control).

This adapter pins the same three portable semantics the SQLite and PostgreSQL adapters do:

- Portable `startsWith` uses ASCII-only case-insensitive matching; non-ASCII case folding is not
  promised.
- `orderBy` places nulls first for ascending order and last for descending order.
- Portable rows are frozen.

Run the MongoDB walkthrough directly (requires a reachable server - see the demo's own error
message for a `docker run` command):

```bash
bun demos/16.data/mongo.js
```

## Current status

Available now:

- `new Data(config)` - synchronous, zero I/O. `config` is `{ name, dialect: 'sqlite', file? }` for
  SQLite (`file` defaults to `:memory:`), `{ name, dialect: 'postgres', url, options? }` for
  PostgreSQL (see "PostgreSQL" above), or `{ name, dialect: 'mongo', url, database, options? }` for
  MongoDB (see "MongoDB" above).
- `await data.open()` - establishes the backend session.
- `await data.close()` - idempotent, and terminal: a closed `Data` instance cannot be reopened.
  Always available, including while an `open()` call is still in flight.
- `data.model(name, definition)` - synchronous, zero I/O, callable before or after `open()`. It
  returns one public `Model` handle. A model name may be declared once per `Data` instance; a
  duplicate (even identical) declaration throws synchronously. The handle binds and prepares its
  store on its first command, so a command before `open()` rejects with `not_connected`.
- `data.context({ as? })` - returns a Step that injects frozen, command-only model views. Its
  default key is `data.name`; `as` selects another safe, non-reserved key. A key already present on
  a request context is rejected rather than silently replaced.
- `data.native` / `data.raw` - available only after `open()`; throw `DataError('not_connected')`
  before open, after close, or during open/close in progress. Reading `data.native` returns a
  stable, lifecycle-owned facade whose methods each re-check that same gate on every call - a
  reference read while `open` is rejected just like a fresh read would be once `close()` starts,
  instead of only the read that produced it staying gated. For SQLite, `data.raw` is the
  `bun:sqlite` `Database` instance - the final, read-only escape hatch; callers must not close it
  or otherwise invalidate `Data`-managed connection state.
- `data.native.query(sql, params?)` / `data.native.run(sql, params?)` (SQLite) - execute arbitrary
  SQL against the same connection and the same single transaction coordinator model writes use
  (see "Internal SQLite transaction sharing" below). Top-level statements are queued with explicit
  transactions but run in SQLite **autocommit** mode: they do not start `BEGIN`, so legal native
  statements such as `await data.native.run('VACUUM')` work. `sql` must be a non-empty string and
  `params`, if given, an array of bindable values (`string | number | boolean | bigint | null |
  Uint8Array`); either mistake throws synchronously, before any driver call. `query()` returns rows
  exactly as the driver produced them - plain `Record<string, unknown>`, **not** a model-decoded row
  - since native SQL is arbitrary and unmodeled (a `boolean` field comes back as SQLite's own `0`/`1`,
  for example). `run()` returns nothing. Both map driver failures the same way model writes do - see
  "Error semantics" below.
- `data.native.transaction(fn)` (SQLite) - runs `fn` in one real transaction. `fn` receives its own
  `tx` (the same `query`/`run`/`transaction` shape) bound to that transaction; use `tx`, not the
  outer `data.native`, for statements that must land inside it. The transaction commits only after
  `fn`'s returned promise settles; any rejection - including one thrown after an `await` - rolls
  the whole transaction back. When ROLLBACK cleanup succeeds, `fn`'s own error is rethrown
  **unchanged** (never swallowed or rewritten to a `DataError`); if ROLLBACK cleanup itself fails,
  the transaction instead rejects with its normalized `DataError`, preserving the driver error as
  `cause`. `tx` becomes stale the instant the transaction settles - any further
  `query()`, `run()`, or `transaction()` call on a `tx` reference kept past that point throws
  `DataError('invalid_data')`. Nesting - a
  second `transaction()` call made from inside `fn`, whether through `tx` or by reaching back into
  `data.native` - is rejected the same way a nested model write is (`DataError('invalid_data')`,
  "nested SQLite transactions are not supported"); SQLite has one writer per connection, so a
  second transaction cannot open until the first commits.

### Internal SQLite transaction sharing

`data.native`'s SQLite implementation and the internal model-write path share the exact same
per-session transaction coordinator - there is deliberately no second one. A `native.query()`/
`run()`/`transaction()` call queues behind whatever transaction (native or model-write) is
currently open on that connection instead of racing it; SQLite only ever has one writer per
connection, so this is what lets native SQL and model writes interleave safely.

### Error semantics for managed native SQL

`native.query/run/transaction` normalize SQLite driver failures through the same mapping model
writes use, and do so at the same point regardless of which of the three methods (or `tx` inside a
transaction) touched the driver - the same bad SQL always produces the same `DataError` code no
matter which entry point ran it:

- A lock held by another connection (`SQLITE_BUSY`/`SQLITE_LOCKED`) maps to `DataError('busy')`.
- A unique/primary-key constraint violation maps to `DataError('unique_violation')`.
- Anything else the driver rejects - including a plain syntax error, which SQLite reports with no
  `code` at all - maps to `DataError('invalid_data')` with the original error as `cause`.
- A non-driver error (a synchronous validation `TypeError`, a stale-handle `DataError`, or `fn`'s
  own thrown error inside `transaction()`) is never touched by this mapping and reaches the caller
  exactly as thrown when ROLLBACK cleanup succeeds. If ROLLBACK cleanup fails, its normalized
  `DataError` takes precedence and preserves the driver error as `cause`.

Not implemented yet:

- Observability: `native` calls do not emit metadata-only observation events yet (see
  `internal/ports.ts`'s `Observer` placeholder) - this is deferred, broader Bakery lifecycle and
  observability work, not something this increment wires up.
- A host-driven, awaitable close callback (e.g. `open({ closeWith })` registering `Data#close`
  with a Bakery instance so a shutting-down Bakery can await it before exiting). This needs a
  Bakery-side lifecycle API - an awaitable close-callback registry - that does not exist yet;
  Bakery's own broader lifecycle and observability API is tracked as follow-up work. Until that
  API lands, `Data` only supports manual `await data.close()`.

## Usage

```ts
import Data, { DataError } from '#modules/data';

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });
const posts = data.model('post', { fields: { title: 'string', published: 'boolean' } });

await data.open();

const created = await posts.create({ title: 'Hello', published: false });
await posts.findById(created.id);
await posts.findOne({ where: { title: 'Hello' } });
await posts.findMany({ where: { published: false }, orderBy: { createdAt: 'desc' }, limit: 20 });
await posts.count({ where: { published: false } });
await posts.exists({ where: { title: 'Hello' } });
await posts.updateById(created.id, { published: true }, { revision: created.revision });
await posts.deleteById(created.id);

await data.close(); // idempotent
```

`create`, `findById`, `findOne`, `findMany`, `updateById`, and `deleteById` are all async. Every
created row has framework-owned `id`, `revision` (initially `1`), `createdAt`, and `updatedAt`.
Timestamps are epoch milliseconds. `id` uses UUIDv7 where Bun provides it, or a lexically
time-ordered timestamp plus a random UUID fallback. Applications may not supply or patch system
fields. Declared values are strict: strings, finite numbers, booleans, JSON values, string arrays,
and nullable `null` are accepted; unknown fields, inherited/non-plain inputs, `undefined`,
functions, symbols, BigInts, non-finite numbers, and circular JSON values reject with `invalid_data`.
A JSON or string-array value may not contain a sparse hole (e.g. `new Array(1)`, or setting only
index `2`) - every index must be an own property, or the field rejects with `invalid_data`.

**Nullable means "may be explicitly `null`," not "optional."** `'string?'` only widens what a
present value may be; it never excuses omitting the field. `create()` rejects a missing nullable
field with `invalid_data: missing required field "..."` exactly like a missing non-nullable one -
write `field: null` to store an absent value. This is deliberate: every backend (SQLite,
PostgreSQL, and MongoDB) stores the same complete row shape, so a nullable field is never
present-with-null on one backend and simply absent on another.

```ts
bakery.add(data.context());
bakery.add(async (context) => {
  await context.demo.post.findMany({ where: { published: true } });
});
```

The context view uses declared model names directly (`context.demo.post`), is frozen, and exposes
only the eight Model commands (`create`, `findById`, `findOne`, `findMany`, `count`, `exists`,
`updateById`, `deleteById`). It never contains `native` or `raw`; duplicate or framework-owned keys
are errors.

This follows the same walkthrough as `demos/16.data/index.js` - run it directly:

```bash
bun demos/16.data/index.js
```

### Error semantics

- Calling `data.native`/`data.raw` before `open()`, after `close()`, or while an `open()`/`close()`
  call is in flight throws `DataError` with `code: 'not_connected'`.
- Calling `open()` a second time (from any state other than freshly constructed) throws a plain
  `Error`, not `DataError` - it is a sequencing mistake in how the caller drives the lifecycle, not
  an operation that failed for lack of a connection.
- `close()` never throws for being called more than once; it is safe to call defensively (e.g. in a
  `finally` block) even if `open()` was never called.
- Declaring a duplicate model name throws `TypeError` synchronously, from `data.model()` itself.
- A malformed command argument - a bad `id`, `patch`/`options` shape, or a `where`/`orderBy`/
  `limit`/`offset` mistake (unknown field, wrong operator, mistyped value, an out-of-range `limit`,
  a negative `offset`, ...) - throws `TypeError` synchronously, before any Promise is created:
  `findMany`/`findOne`/`findById` resolve the whole query DSL up front, against the model's already
  in-memory field declarations, so there is nothing left to await before judging it. `limit`
  defaults to `50` and must be between `1` and `200`; `offset` must be a non-negative integer.
- Invalid Model *data* - a create/update payload's field values - rejects with
  `DataError('invalid_data')` from the async I/O path, since that is judged against what a backend
  ultimately stores. `updateById()` rejects missing rows with `not_found`, and an unsuccessful
  expected revision with `conflict`; `deleteById()` instead returns `false` for an absent row.

### Internal SQLite where semantics

The internal SQLite store treats `{ in: [] }` as a predicate matching zero rows. Unknown field
names, including inherited names such as `toString`, are invalid data rather than empty queries.
