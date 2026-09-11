# Data module

> **Status**: incremental implementation. This README describes only what is actually implemented
> today. See `docs.local/V0911-data-next-inc2-implementation.md` for the current increment's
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
  `bun:sqlite` `Database` instance; `data.native.query/run/transaction` exist (so the shape is
  fixed) but currently reject with `DataError('unsupported')` - no query execution is implemented
  yet.

Not implemented yet:

- A public `Model` object remains unavailable. SQLite has internal prepare/read/write support and
  an adapter-owned transaction coordinator, but managed native operations remain unsupported.
- PostgreSQL and MongoDB sessions. Their config shapes validate, but `open()` throws
  `DataError('unsupported')`.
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

try {
  data.raw; // the bun:sqlite Database instance
  await data.native.query('SELECT 1'); // not implemented yet
} catch (error) {
  console.log(error instanceof DataError, error.code); // true 'unsupported'
} finally {
  await data.close(); // idempotent
}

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
