# Data module

> **Status**: incremental implementation. This README describes only what is actually implemented
> today. See `docs.local/V0911-data-next-inc5-implementation.md` for the current increment's
> report; earlier reports cover what came before it.

`modules/data-next` gives an application a `Data` instance: one configured backend resource
(SQLite today; PostgreSQL and MongoDB are declared but not yet implemented) with an explicit,
awaitable `open()`/`close()` lifecycle, synchronous model declarations, and a managed-native +
raw-driver escape hatch. Construction never performs I/O - only `open()` does.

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

## Current status

Available now:

- `new Data(config)` - synchronous, zero I/O. `config` is `{ name, dialect: 'sqlite', file? }` for
  SQLite (`file` defaults to `:memory:`), or the structurally-validated `postgres`/`mongo` shapes
  (accepted at construction time; using them throws - see below).
- `await data.open()` - establishes the backend session.
- `await data.close()` - idempotent, and terminal: a closed `Data` instance cannot be reopened.
  Always available, including while an `open()` call is still in flight.
- `data.model(name, definition)` - synchronous, zero I/O, callable before or after `open()`. A
  model name may be declared once per `Data` instance; a duplicate (even identical) declaration
  throws synchronously. Does **not** yet return a usable model object - see below.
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

- A public `Model` object remains unavailable. SQLite has internal prepare/read/write support, an
  adapter-owned transaction coordinator, and now managed native SQL, but there is still no portable
  model object to call `find`/`insert`/etc. on.
- PostgreSQL and MongoDB sessions. Their config shapes validate, but `open()` throws
  `DataError('unsupported')`.
- Observability: `native` calls do not emit metadata-only observation events yet (see
  `internal/ports.ts`'s `Observer` placeholder) - this is deferred, broader Bakery lifecycle and
  observability work, not something this increment wires up.
- Request-context injection (`data.context()`/`context.data`).
- A host-driven, awaitable close callback (e.g. `open({ closeWith })` registering `Data#close`
  with a Bakery instance so a shutting-down Bakery can await it before exiting). This needs a
  Bakery-side lifecycle API - an awaitable close-callback registry - that does not exist yet;
  Bakery's own broader lifecycle and observability API is tracked as follow-up work. Until that
  API lands, `Data` only supports manual `await data.close()`.

## Usage

```ts
import Data, { DataError } from '#modules/data-next';

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });

// model() is synchronous and works before open() - no driver is touched.
data.model('post', {
  fields: { title: 'string', published: 'boolean' },
});

// native/raw throw DataError('not_connected') before open().
try {
  data.native;
} catch (error) {
  console.log(error instanceof DataError, error.code); // true 'not_connected'
}

await data.open();

data.raw; // the bun:sqlite Database instance - final, read-only escape hatch

await data.native.run('CREATE TABLE post_row (id TEXT PRIMARY KEY, title TEXT)');
await data.native.run('INSERT INTO post_row (id, title) VALUES (?, ?)', ['p1', 'Hello']);
await data.native.query('SELECT * FROM post_row'); // [{ id: 'p1', title: 'Hello' }] - driver shape

await data.native.transaction(async (tx) => {
  await tx.run('INSERT INTO post_row (id, title) VALUES (?, ?)', ['p2', 'Committed']);
}); // commits; callback errors keep identity after successful cleanup; failed cleanup returns DataError

await data.native.run('VACUUM'); // top-level native statements use SQLite autocommit

await data.close(); // idempotent
await data.close(); // no-op
```

This follows the same walkthrough as `demos/18.data-next/index.js` - run it directly:

```bash
bun demos/18.data-next/index.js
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

### Internal SQLite where semantics

The internal SQLite store treats `{ in: [] }` as a predicate matching zero rows. Unknown field
names, including inherited names such as `toString`, are invalid data rather than empty queries.
