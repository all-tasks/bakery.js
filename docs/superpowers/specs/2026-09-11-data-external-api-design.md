# Data External API Design

**Goal:** Define the stable, developer-friendly public API for the Data module before designing its relational and document backend internals.

**Status:** Approved external API design. Internal SQL/document adapter design remains a later phase.

## Design Principles

- A public object has one clear real-world identity and lifecycle.
- The preferred model API is portable across SQLite, PostgreSQL, and MongoDB.
- Backend-specific power is available through explicit, progressively lower-level escape hatches.
- Declarations are synchronous and readable; resource acquisition is explicit and awaitable.
- Observable metadata identifies resources and operations without recording raw business values.

## Data Is One Backend Resource

One `Data` instance represents exactly one configured backend resource: a SQLite database, a PostgreSQL pool, or a MongoDB database binding. It is not a registry of connections.

```ts
const sql = new Data({
  name: 'sql',
  dialect: 'sqlite',
  file: './app.db',
});

const mongo = new Data({
  name: 'mongo',
  dialect: 'mongo',
  url: process.env.MONGO_URL,
  database: 'events',
});
```

An application using multiple backends creates multiple Data instances. Each instance has its own configuration, lifecycle, models, managed native API, raw driver, and observable identity.

## Lifecycle

Registration is removed. Construction configures a resource but never opens it.

```ts
await sql.open({ closeWith: bakery });
// ...
await sql.close();
```

- `open()` is the only way to establish a connection or client. There is no automatic or lazy opening.
- Calling a model or managed-native operation before open fails clearly and instructs the caller to open Data first.
- `close()` is always available, idempotent, and remains the standalone-script and test primitive.
- `open({ closeWith: bakery })` registers an asynchronous close callback with Bakery only after opening succeeds. Bakery awaits registered callbacks during its own shutdown.
- Manual `close()` unregisters that callback when appropriate.
- Bakery lifecycle events report state transitions; they do not replace the awaitable open/close control surface.

## Models

`model()` is synchronous, has no I/O, and may be called before or after `open()`.

```ts
const users = sql.model('user', {
  storage: 'legacy_users',
  fields: {
    email: 'string',
    active: 'boolean',
    tags: ['string'],
    meta: 'json',
  },
  indexes: [{ fields: ['email'], unique: true }],
});
```

- A model name has one declaration per Data instance. Any duplicate declaration throws synchronously, even if it appears identical.
- The initial API has no `scope`. `data.model('user')` is the only model declaration path.
- `storage` is an optional backend-neutral physical table/collection name override. Without it, the physical name equals the model name.
- First use creates missing physical storage from the declaration. Existing storage is verified, not migrated.
- Missing/incompatible fields, types, nullability, or indexes block model use with `schema_drift`; undeclared extra physical fields or indexes warn but do not block use.
- Versioned migrations, legacy field mappings, and physical-schema adoption are intentionally deferred.

## Portable Model Contract

The model API uses direct, finite promise-returning commands rather than a chainable query builder:

```ts
await users.create({ email: 'a@example.com', active: true, tags: [], meta: {} });
await users.findById(id);
await users.findOne({ where: { email: 'a@example.com' } });
await users.findMany({ where: { active: true }, orderBy: { createdAt: 'desc' }, limit: 20 });
await users.count({ where: { active: true } });
await users.exists({ where: { email: 'a@example.com' } });
await users.updateById(id, { active: false }, { revision });
await users.deleteById(id);
```

- Missing rows and optimistic-lock failures from `updateById()` throw `DataError` with `not_found` or `conflict` codes.
- `count()` and `exists()` take the same `where` as `findMany()` and nothing else: paging and ordering are rejected rather than silently ignored, so a bounded read can never be mistaken for a total.
- `id`, `revision`, `createdAt`, and `updatedAt` are mandatory framework fields. They cannot be disabled, renamed, or redeclared in the initial API.
- Field declarations are limited to `string`, `number`, `boolean`, `json`, nullable `?` forms, and `['string']`.
- Index declarations support ordered field lists and `unique` only. Backend-specific index options belong to native access.
- Model operations are the preferred cross-backend path. They intentionally exclude joins, aggregations, backend-specific indexes, and cross-resource transactions.

## Native Access

Native access has two explicit levels.

The supported, managed level is directly on Data and varies honestly by backend:

```ts
await sql.query('SELECT * FROM legacy_users');
await sql.run('VACUUM');
await sql.transaction(async (tx) => {
  await tx.run('CREATE INDEX ...');
});

await mongo.collection('audit_log').findOne({ kind: 'login' });
await mongo.command({ ping: 1 });
```

This level enforces connection state, preserves the error boundary, and emits metadata-only observations. Transactions remain database-level capabilities, not a portable Model API.

`data.raw` is the final read-only raw-driver escape hatch available only after open. It exposes the backend driver/client and bypasses Bakery guarantees. Callers must not close it or otherwise invalidate Data-managed connection state.

## Request Context

Data can add a frozen, read-only model view to request context:

```ts
bakery.add(sql.context());
// Later in a step: context.sql.user.findById(id)

bakery.add(mongo.context({ as: 'events' }));
// Later in a step: context.events.auditLog.findMany(...)
```

The default context key is `data.name`; `as` overrides it. Keys must be safe and unique and may not overwrite framework-owned context properties. Native and raw-driver access is never injected into request context.

## Deferred Work

- SQL family internals shared by SQLite and PostgreSQL.
- Document family internals for MongoDB.
- PostgreSQL native schemas as an optional capability.
- Explicit scope/namespace support. It may later add `data.scope(name).model(name)` without changing root-model behavior.
- Migrations, legacy field mappings, and schema adoption/baselines.
- Broader Bakery lifecycle and observability API design.
