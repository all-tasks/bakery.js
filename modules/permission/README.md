# Permission Module

`Permission` stores RBAC nodes, roles, users, audit records, and a persistent authorization epoch
through the public channel-one API of `modules/data`.

> **Phase 3a, core-only.** This module is the resolve/check/audit core. There is deliberately no
> `mount()`, no management REST surface, and no fail-closed assembly guard yet - those are Phase 3b
> (see D17/D19 in `docs.local/P0906-data-permission-module-design.md`). Until `mount()` exists, an
> integration has to register `permission.check()` itself, as the example below does. That manual
> assembly is the *only* supported production wiring today; 3b replaces it.
>
> `bun run test` (Vitest) does **not** run this module's suite. Run `bun run test:all`, which executes
> Vitest plus `bun test tests/modules/data tests/modules/permission tests/architecture`.

## Runnable minimal example

Copy this into a file and run it with `bun`; it needs no server and no fixtures.

```ts
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '#modules/data';
import { Permission } from '#modules/permission';
import { Router } from '#modules/router';

const data = new Data({ name: 'permission-example', dialect: 'sqlite', file: ':memory:' });
await data.open();
const permission = new Permission({ data });

await permission.seed();
const reports = await permission.createNode({ name: 'reports', apis: ['GET:/reports'] });
const reader = await permission.createRole({ name: 'report-reader', grants: [reports.id] });
await permission.upsertUser('demo-user', { roles: [reader.id] });

const router = new Router();
// A global step: routing collects it along the match and splices it in after itself, so the check
// always sees `context.route` and always runs before the route's own handler.
router.addGlobalSteps(permission.check());
router.route('GET:/reports', (context) => {
  console.info(`granted: ${context.permission.payload.apis.join(', ')}`);
});
permission.refreshCatalog(router);

const context = createContext(new Request('http://localhost/reports'));
context.session = { permission: await permission.resolvePermissions('demo-user') };
await runSteps([router.routing()], context); // logs: granted: GET:/reports

await data.close();
```

`demos/17.permission/index.js` is this flow with the public / private / 403 paths shown side by
side. Note that `router.get('/x')`/`router.post('/x')` log a `path validator not found` warning -
`modules/router/validateArgument.ts` has its `path` validator commented out; `router.route('GET:/x')`
is the same registration path without that (frozen-area) noise.

## Resolution and checks

`resolvePermissions(userId)` returns an immutable version-1 payload. Grants include the granted node
and its ancestors; the resulting API set is sorted and deduplicated. `check()` allows public node
APIs first, rejects an unauthenticated marker next, then requires a current payload and an API match.
**Every successful branch** - public with an authenticated payload, public with no payload
(anonymous), and private - calls `context.provide('permission', { payload })` before `next()`, so a
handler can always read `context.permission.payload`. The anonymous shape used when an unauthenticated
request hits a public endpoint is:

```ts
{ version: 1, userId: '', epoch: 0, roles: [], scopes: [], apis: [...publicApis], conditions: [] }
```

The public branch never reads the authorization epoch (0 epoch reads), whether or not a caller
supplied an existing payload. It also reads the public node's API set from a short-lived cache, so
consecutive public checks inside one `cacheTtl` cost at most one database read and no epoch read.

| Order | Decision |
| --- | --- |
| 1 | A catalogued API on `public` is allowed (payload provided either way; see anonymous shape above). |
| 2 | A non-public request marked unauthenticated is denied with 403. |
| 3 | Missing, incompatible, or stale payloads refresh when configured; otherwise they fail closed. |
| 4 | The payload API list decides the remaining request. |

An endpoint outside the catalog is denied with 403 and logged: the warning is emitted **at most once
per endpoint key** per `catalogWarnWindowMs` (default 60000) so an attacker walking unknown paths
cannot turn the log into a DoS vector. The denial itself is never rate-limited.

`isPayload()` validates a resolved/refreshed payload's runtime shape (`version === 1` and every
field's type) before it is trusted; a payload that fails this check is a deterministic 403, never a
bare `TypeError`/500.

Refresh failures fail closed by default. Set `onRefreshError: 'staleGrace'` **and** an explicit
`staleGraceMs` (integer milliseconds, default `0` = disabled) to allow a request through on the
*previously resolved* payload when a refresh fails - only within that window
(`now - payload.issuedAt <= staleGraceMs`) and only if that stale payload already grants the
requested endpoint. Without `staleGraceMs` set, `onRefreshError: 'staleGrace'` has no effect and
refresh failures still deny.

## Caching

| Cache | Bound | Invalidated by |
| --- | --- | --- |
| epoch | one `cacheTtl` | every authorization write |
| resolved payload per user | LRU, `maxResolvedEntries` (default 1000) | every authorization write, `refreshCatalog()` |
| public node API set | one `cacheTtl` (default 1000 ms, range 1000-5000) | every authorization write, `refreshCatalog()` |

A negative lookup (unknown `userId`) is deliberately *not* cached: caching a miss for an
attacker-supplied id is exactly the unbounded growth the LRU exists to prevent.

## Arguments, errors, and the HTTP boundary

Public methods validate their arguments **synchronously** and throw `TypeError`
(`expect(() => permission.createNode(bad)).toThrow(TypeError)`), matching `modules/data/Model.ts`;
they return a promise only for the work that needs the database. Arrays are validated element by
element, conditions are shape-checked, and references must exist (`upsertUser` role ids,
`createRole`/`updateRoleGrants` node ids) - a dangling reference is a 400-class error, not silent
success.

Everything that can only fail against a real database surfaces as `DataError` with its `code`
intact. `toHttpError(error)` is the reusable mapping boundary: `unique_violation`/`conflict` -> 409,
`not_found` -> 404, `invalid_data` -> 422, `not_connected`/`busy` -> 503, `unsupported` -> 501,
`schema_drift` -> 500, anything unrecognized -> a 500 that exposes no internal detail. `busy` is
lock contention ("retry later") and is deliberately not mapped to a revision conflict. Bounded
retries (`withBoundedRetry`) cover only the two retryable codes and rethrow the original
`DataError` - code included - when the budget is exhausted.

## Audit

Each authorization write appends one audit row carrying the actor, the operation, the target, the
target's revision in a dedicated nullable `entityRevision` column, and `via` recording the public
entry point that produced it (`createNode`, `setNodeApis`, `setNodeParent`, `deleteNode`,
`createRole`, `updateRoleGrants`, `deleteRole`, `upsertUser`, `deleteUser`, or `seed` for the
internal reconciliation path).
`listAudit({ limit, offset, op, targetType, targetId })` pages explicitly with a stable order; `limit`
is capped at 200. `entityRevision` is named that way because channel one reserves `revision` for a
row's own optimistic-lock counter (see "Channel-one capability gaps" below).

## Concurrency

Writes that can affect the node tree's shape (`setNodeParent`) or whether at least one admin remains
(`upsertUser`, `deleteUser`) are serialized through an advisory lock built on a unique-named row in
`Permission`'s own `lock` model (channel one has no cross-model transaction, so this is the strongest
primitive available - see the "R0909 review revision" appendix in
`docs.local/P0906-data-permission-module-design.md` for the residual crash-window this leaves open).
Every write also advances the authorization epoch *before* touching the entity it is protecting, so
there is no state where a mutation is committed while other instances still see a stale epoch; the
audit record is written last, so an audit-store failure can leave a gap in the audit trail without
ever leaving the epoch behind.

A concurrent first write of the same `userId` collides on the user model's unique index; a bounded
retry turns that into a second attempt that updates the row the winner created, instead of surfacing
a raw `unique_violation`.

## Conditions

```ts
function handler(context: Context) {
  return context.permission?.payload.conditions;
}
```

The module augments **only** the `permission` field of `Context`; the `session` slot belongs to the
session module, and the default payload reader reads it through an internal structural view rather
than re-declaring someone else's contract.

Conditions are data-permission tags, not an evaluator. The payload remains a frozen `Condition[]` for
stable transport compatibility. `resolvePermissions()` merges equal fields into one condition: a
single unique value uses `op: 'eq'`; multiple values use `op: 'in'` and a sorted, frozen array.
Object and array values are **deep-frozen**, so a handler that receives the payload cannot rewrite
the data-permission semantics it was handed by mutating `conditions[i].value`. Use `toConditionMap()`
in handlers for field-oriented data queries:

```ts
const conditions = toConditionMap(context.permission.payload.conditions);
const rows = await orders.findMany({ where: { region: { in: conditions.region ?? [] } } });
```

## Authentication, endpoints, and builtins

Permission does not own authentication or session lifecycle. Authentication may call
`markUnauthenticated(context)` for a 401 whitelist request; permission then permits it only if the
matched endpoint belongs to the `public` node. Integrations can inject readers and refreshers without
importing a session module.

Endpoint keys are canonicalized through `normalizeEndpointKey`/`canonicalizeEndpointKey` at every
write boundary: `createNode`'s and `setNodeApis`'s `apis` arrays are canonicalized before they are
persisted, and `assertWhitelist` canonicalizes each entry before checking it. `isDynamicEndpointKey`
(also derived from the same normalization, not a literal `':param'`/`'*'` string check) rejects any
`:param`/`*`/`ALL:` key: the `public` node can never hold one (`createNode` throws `TypeError`
synchronously, `setNodeApis` once it has read the node) and the 401 whitelist can never accept one
(`assertWhitelist` throws `TypeError`) - regardless of how the dynamic segment was spelled (`:id`,
`:userId`, `:param`, ...). Router 404 and 405 happen before a matched route reaches `check()`, so
their existence remains observable; OPTIONS/CORS preflight needs an earlier integration step.

`builtin` is a trust flag, not a public input field: `createNode`/`createRole` reject any input object
that has a `builtin` key at all (`TypeError`), even `builtin: false`. Only `seed()` can establish the
builtin `permission`/`public` root nodes and `admin`/`everyone` roles - and it does so whether or not a
same-named row already exists. If a non-builtin row with the reserved name is present ahead of
`seed()`, `seed()` reconciles it in place (sets `builtin: true`, restores the required root
grant/parent) rather than trusting it as-is; a row already in canonical shape is left untouched, so
`seed()` stays idempotent.

Nodes with children cannot be deleted. Parent moves walk every parent id and reject cycles or any
builtin ancestor rather than relying on a paged tree snapshot; the walk and the write happen inside
the same advisory lock (see above), so two concurrent opposite moves cannot both succeed. The 401
whitelist is stricter than `public`: it accepts only exact static endpoint keys, never `:param`,
`*`, or `ALL:`.

## Channel-one capability gaps

Recorded rather than worked around - permission never reaches past the channel-one API:

- **No cross-model transaction**, so the advisory lock + epoch-first ordering above is the strongest
  atomicity available; a crash between acquiring the lock and its TTL expiry blocks that named
  critical section for up to 5 s.
- **`revision` is a reserved field name** for a row's own optimistic-lock counter, hence the audit
  column is `entityRevision`.
- **`where` offers only eq/in/has/startsWith**, so `listAudit()` cannot filter by a time range at the
  database level; a time window would need an in-memory post-filter, which would silently break
  pagination.

## Layout

`Permission` is the public facade (argument validation + delegation + `check()`).
`store.ts` owns every model handle, the epoch, audit writes and the advisory locks; `nodes.ts`,
`roles.ts`, `users.ts` and `builtins.ts` hold the mutation rules; `resolve.ts` is a pure resolver;
`check.ts` implements the step; `cache.ts`, `errors.ts`, `validate.ts`, `inputs.ts` and `options.ts`
hold the cross-cutting pieces.
