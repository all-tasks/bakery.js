# Bakery.js -- Router

## Story

Bakery.js router use `radix tree`[^1] structure to store routes called route tree (routeTree). All requests will try find a route from the route tree, and __only one__ [^2] route will be found per request. router use request's `method` and `path` to find a route. The path will be split into segments, and each `segment` will be as the key to find the `node` on the route tree. Router will __priority__[^3] try to find matching segment node, if not found, router will try to find `param` node and use segment as param value. If still not found, router will try to find `wildcard` node (marked by `*`) which matches any remaining path segments. The wildcard has the lowest priority among all segment types. If no matching node is found, router will throw 404 error. If full path has been matched on the route tree node path, router will __priority__[^4] try to find matching method route, if not found, router will try to find `ALL` method route. If still not found, router will throw 405 error. In routing process, router will collect all node steps, method steps, and route steps, and execute them in order.

## Concepts

- **Router**: The routing middleware. It walks the route tree for `request.method` + `request.path`, collects the steps that apply to the match, and injects them into the running step chain. `router.routing()` returns the `Step` to add to a `Bakery` instance.
- **prefix**: The path prefix shared by every route of the router. A router with `prefix: '/api'` and route `GET:/users/:id` matches `/api/users/:id`. The constructor materializes the prefix nodes on the route tree and points `currentNode` at the last prefix node.
- **Route tree (routeTree)**: The radix tree holding nodes and routes. It is exposed as `router.routeTree` (root `Node`) and is the structure `getAllRoutes()` walks.
- **Node**: One path segment. A node owns its `segment`, the `params` it captures, its child `nodes`, the method `routes` attached to it, the `steps` it contributes while matching, and a resource-level `meta` namespace. See [Node](#node).
- **Route**: One HTTP operation attached to a node: `method` + `path` + `steps` + `meta`. `path` keeps the method prefix (`GET:/api/users/:id`). See [Route API](#route-api).
- **Routing**: The matching step. It sets `context.response.status` (200 / 404 / 405), exposes the matched `Route` as `context.route`, freezes the captured params on `context.request.params`, and splices the collected steps into the chain with `context.steps.after(...)`.
- **Segment**: One `/`-separated piece of the request path. Segments are matched against child nodes by exact key, then `:param`, then `*`.
- **Param**: A `:name` segment. It matches exactly one non-empty segment and stores the raw value under `request.params[name]`. Param names match `/^[\w-.]+$/`.
- **Wildcard**: A `*` segment. It consumes one or more remaining segments, exposes them as
  `request.params['*']`, must be the last segment of a route, and cannot have child nodes. It does
  not match the bare parent path: `/files/*` does not match `/files`.
- **Method**: The HTTP method of a route. Specific methods win over `ALL`; a path with no matching method produces 405 instead of 404.
- **Steps**: `(context) => void | Promise<void>` functions. A step is the only unit of behavior in the framework: middleware, validation, and the handler itself are all steps. See [Steps](#steps).
- **Node / method / route steps**: The three sources a match collects, executed in that order: node steps from the root down to the matched node, then the method steps for `request.method`, then the matched route's own steps.

### Route tree at a glance

```mermaid
graph LR
  ROOT["routeTree root"] --> API["api"]
  API --> USERS["users"]
  USERS --> CURRENT["current"]
  USERS --> PARAM[":param"]
  USERS --> WILD["*"]
  USERS -->|"GET /api/users"| R1["Route"]
  CURRENT -->|"GET /api/users/current"| R2["Route"]
  PARAM -->|"GET /api/users/:id"| R3["Route"]
  WILD -->|"GET /api/users/*"| R4["Route"]
```

A node owns its child nodes and the routes attached to it; matching walks the nodes, and the
collected node/method/route steps form the per-request step chain.

## Quick start

```ts
import Bakery from '#bakery';
import { Router } from '#modules';

const bakery = new Bakery({ port: 3000 });
const router = new Router({ prefix: '/api' });

router.addRoute('GET:/users/:id', async function getUser() {
  this.response.body = { id: this.request.params.id };
  return this.steps.next();
});

bakery.addSteps(router.routing());
```

## Configuration

### Constructor options

```ts
new Router({
  prefix: '/api',                 // optional, default ''
  methodSteps: { GET: [step] },   // optional, method-level steps
  statusSteps: { 404: [step] },   // optional, reserved fallback steps
});
```

Options are validated and copied. Step arrays are copied per key with the original function
references kept, so mutating the arrays you passed in does not change the router. `methodSteps`
keys must look like HTTP methods (`/^[A-Z-]+$/`); `statusSteps` keys must be status codes between
100 and 599.

### Registering routes

```ts
router.addRoute('GET:/users/:id', ...steps);   // returns the created Route
router.route('GET:/users/:id', ...steps);      // same thing

router.GET('/users/:id', ...steps);            // method factories:
router.POST('/users', ...steps);               // GET POST PUT PATCH DELETE ALL
router.ALL('/health', ...steps);               // upper- and lower-case aliases

router.batch([
  ['GET:/users', listUsers],
  ['POST:/users', createUser],
]);
```

Each registration creates (or reuses) the nodes along the path and throws if the same
`method + path` is already attached to the node. Factories return the created `Route`, and
`Router` methods return `this` so registration can be chained.

### Path syntax

| Form | Example | Notes |
| --- | --- | --- |
| Static | `GET:/users/current` | Exact segment match. |
| Param | `GET:/users/:id` | One non-empty segment; value kept raw (not URL-decoded). |
| Wildcard | `GET:/files/*` | Consumes one or more remaining segments as `params['*']`; must be last. |
| Method prefix | `GET:/users` | The leading `METHOD:` is part of the route key passed to `addRoute`/`route`. |

The route key is validated by `^(?<method>[A-Z-]+):(?<path>\/[\w*-./:]*)$`, so paths accept only
letters, digits, `_`, `-`, `.`, `/`, `:` and `*`. Optional params (`:id?`) and regex params
(`:id(\d+)`) are not supported.

Trailing slashes and duplicated slashes are tolerated: segments are split on `/` and empty
segments are dropped, so `/users/42/` and `/users//42` match `/users/:id`. Matching is
case-sensitive and the query string does not participate.

### Prefix

```ts
const router = new Router({ prefix: '/api/v1' });
router.addRoute('GET:/users/:id', ...steps); // matches GET:/api/v1/users/:id
```

### Nested routers and file-based loading

```mermaid
graph LR
  MAIN["Router prefix /api"] -->|"merge(sub)"| SUB["Router prefix /api"]
  PATTERN["globMerge(pattern)"] --> GLOB["Bun.Glob scan"] --> IMPORT["import(file URL)"] --> SUB
```

```ts
const api = new Router({ prefix: '/api' });
const users = new Router({ prefix: '/users' });

users.addRoute('GET:/:id', ...steps);
api.merge(users); // shares the merged subtree by reference

await api.globMerge('routes/**/*.js'); // each file default-exports a Router (or named `router`)
```

- `merge(router)` returns `this`, merges the subtree by reference, and warns (ignoring) the
  source router's `methodSteps`. Prefixes are not joined: the sub-router keeps its own prefix, so
  use the same prefix when the paths must line up.
- `globMerge(globPath)` is async and returns `this`. It scans with Bun's native `Bun.Glob`
  (`absolute: true`, `followSymlinks: true`), then dynamically imports each file through
  `Bun.pathToFileURL()`. A literal file path (no glob metacharacters) is also accepted. Every
  imported file is logged with `console.info('globMerge: <file>')`. A file must default-export a
  `Router` instance (a named `router` export also works); other files are warned about and skipped.
- `globMerge` runs on Bun only and follows `Bun.Glob` semantics as-is: no dot files or dot
  directories, and `?`, `*`, `**`, `[ab]`, `{a,b}`, `!`, `\` escapes are supported while extglob
  forms such as `+(a|b)` are not. Directory symlinks are followed only when the running Bun
  version does so.

## Matching

Every request produces exactly one route or a 404/405 status:

```mermaid
flowchart TD
  REQ([Request]) --> SPLIT["Split path into segments"]
  SPLIT --> WALK{"Next segment?"}
  WALK -->|"exact child exists"| EXACT["Exact node"]
  WALK -->|"no exact, :param exists"| PARAM["Param node"]
  WALK -->|"no exact/param, * exists"| WILD["Wildcard node"]
  EXACT --> WALK
  PARAM --> WALK
  WILD --> COLLECT["Collect node steps"]
  WALK -->|"no more segments"| COLLECT
  COLLECT --> METHOD{"Route for request method?"}
  METHOD -->|"yes"| OK["200: method + route steps"]
  METHOD -->|"ALL only"| OK
  METHOD -->|"no"| RETRY{"Lower-priority path supports it?"}
  RETRY -->|"yes"| OK
  RETRY -->|"no"| PATH{"Any path node matched?"}
  PATH -->|"yes"| M405["405"]
  PATH -->|"no"| M404["404"]
```

1. Walk the segments. At each level, prefer an exact child node, then the `:param` child, then
   the `*` child. This priority is independent of registration order.
2. At the final node, prefer the route for `request.method`, then `ALL`.
3. If the highest-priority path candidate has no matching method, routing continues with the
   remaining lower-priority candidates; a lower-priority path that supports the method wins.
   405 is only returned when no candidate supports the method.
4. No node at all produces 404; a node with no usable method produces 405.

`context.route` is the matched `Route`'s read-only proxy, exposed through a getter-only slot: a
later step cannot replace it with `context.route = ...`. `context.request.params` is a frozen,
null-prototype dictionary; wildcard matches add `params['*']`.

Router-level global steps (root node steps) run only for matched routes. A 404/405 skips them and
calls `steps.next()` directly, so error handling there is done by steps registered before the
router (for example a step added to `Bakery` before `router.routing()`).

## Steps

Steps are the onion middleware model:

```mermaid
sequenceDiagram
  participant P as Pipeline
  participant N as Node steps
  participant M as Method steps
  participant R as Route steps
  P->>N: root to matched node
  N->>M: await next()
  M->>R: await next()
  R-->>M: after
  M-->>N: after
  N-->>P: after
```

```ts
router.addGlobalSteps(async function logger() {
  const startedAt = performance.now();
  await this.steps.next(); // run the rest of the chain
  console.log(this.request.method, this.request.path, this.response.status);
});
```

- A step can use `this` (the `Context`) or its first argument; it must call `this.steps.next()`
  to continue, and may do work before and after that call.
- `addGlobalSteps(...)` attaches steps to the root node and therefore applies to every matched
  route.
- `addMethodSteps('GET', ...)` attaches steps to one method for every route.
- Route steps are the steps passed to `addRoute`/factories, in order after the method steps.
- `addStatusSteps(status, ...)` stores steps under a status code. **Known gap:** `routing()` does
  not invoke status steps yet; they are exposed through `router.statusSteps` but currently
  reserved.
- Steps write the response through `this.response` (`status`, `body`, `headers`) and can throw to
  abort the chain.

## Metadata

- `Route#meta` is the operation-level extension namespace. `route.updateMeta(patch)` shallow-merges
  the patch; the read side is a frozen view. `Route#toString()` serializes `method`, `path` and
  `meta` (nested meta values included).
- `Node#meta` is the resource-level extension namespace, described in [Node](#node).
- `router.getAllRoutes('array')` returns the routes sorted by path/method; `'object'` returns a
  map keyed by `route.path` (which keeps the method prefix).

## Node

### Versioned lazy frozen snapshots

`Node` keeps the original read contract: `segment` is a fixed value, and `params`, `steps`, `nodes`,
and `routes` are enumerable, non-configurable getters that return shallow-frozen, read-only views.
A view never changes after it has been handed out, so callers can hold it and inspect it safely.

The views are materialized lazily and cached per container instead of being copied and frozen on
every read. Repeated reads of the same container within one version return **the same frozen
object**; a write to that container (adding a param, a step, a child node, or a route) invalidates
only its own view and the next read re-materializes it. This is what keeps `Router#routing()` cheap
on the hot path: it reads `node.nodes` several times per path segment, and previously each read
copied and froze the whole child table (hundreds of microseconds per request at 1000 sibling
routes).

The identity reuse is observable to code that relies on reference identity across reads - for
example a `JSON` replacer that deduplicates repeated arrays or objects with a `WeakSet`. Plain
`JSON.stringify(node)` and `node.toString()` output is unchanged. Freezing is shallow: the view
itself and the child views are frozen, but arbitrary values stored under `meta` are not deep-frozen.

`Node#mergeNode` shares the merged subtree by reference: the child nodes and routes inserted into
the target are the same objects the source node owns, so later changes to **the subtree shared at
merge time** are visible from both sides - a route registered on the source router under that shared
subtree also appears in the target tree. Synchronization is limited to those shared nodes: adding a
node at either router's root, or on a branch the other side does not share, is not mirrored into the
other tree. Cached views of untouched ancestors remain valid across such changes.

`mergeNode` merges the scion's child `nodes`, `params`, `steps`, and `routes` only. It does **not**
merge the scion's own `meta` into the target node, and the target node's `meta` is left unchanged. A
`Proxy`-wrapped node is accepted as the merge source; a `Proxy` cannot be used as `this` when
calling `mergeNode`, because private fields are not reachable through a proxy.

### Prototype-safe dictionaries

`nodes`, `routes`, and the matched `params` object are null-prototype dictionaries. Segments and
param names come from user input, so a key such as `constructor` or `__proto__` is stored as an
ordinary own key: it can be registered as a path, matched, and read back, and it never resolves to
an inherited `Object.prototype` member or rewrites a prototype.

Because the views are null-prototype objects, inherited helpers such as `hasOwnProperty()` and
`toString()` are not available on them; use `Object.hasOwn()`, `Object.keys()` and
`JSON.stringify()` instead.

### Node API

| Member | Description |
| --- | --- |
| `segment` | The stored segment; param nodes normalize to `:param`. |
| `params` | Captured param names (read-only view). |
| `steps` | Steps attached to this node (read-only view). |
| `nodes` | Child nodes by segment (read-only view). |
| `routes` | Method routes by method (read-only view). |
| `meta` | Resource-level metadata (read-only view, non-enumerable). |
| `addParams(...names)` | Adds param names (validated). |
| `addSteps(...steps)` | Adds node steps. |
| `addNode(segment, ...steps)` | Creates or reuses a child node. |
| `addRoute(method, path, ...steps)` | Attaches a `Route` to the node. |
| `mergeNode(scion)` | Merges another node/subtree into this one. |
| `updateMeta(patch)` | Shallow-merges `patch` into `meta`; returns the node. |
| `toString(space?)` | JSON of the node (enumerable fields only). |

### `meta`

`node.meta` is the resource-level extension point, mirroring the operation-level `Route#meta`: a
shallow-frozen, read-only `Record<string, unknown>` that any consumer (OpenAPI, permission,
resource catalog, ...) may read, and that only its owner writes through `node.updateMeta(patch)`.
`updateMeta` shallow-merges the patch into the namespace, throws a `TypeError` when the argument is
not a plain object (`null`, arrays, primitives), and returns the node for chaining. The property
itself is a non-configurable readonly getter: assigning to it or deleting it throws in strict mode.

Unlike `Route#meta`, `Node#meta` is intentionally **non-enumerable**. It is still readable as
`node.meta`, but it stays out of `Object.keys(node)`, `JSON.stringify(node)`, and `node.toString()`,
so the serialized route tree keeps its established shape. `Route#meta` remains the extension
point that participates in serialization.

## Route API

A `Route` is created by `addRoute`/`route`/method factories and is also reachable as
`context.route`.

| Member | Description |
| --- | --- |
| `method` | Uppercase HTTP method. |
| `path` | Full route path with method prefix (`GET:/api/users/:id`). |
| `steps` | The route's own steps (read-only view). |
| `meta` | Operation-level metadata (read-only view). |
| `proxy` | Immutable proxy exposing the data fields only. |
| `addSteps(...steps)` | Appends route steps. |
| `updateMeta(patch)` | Shallow-merges operation metadata. |
| `toString(space?)` | Serializes `{ method, path, meta }`. |

Assigning to a `Route` proxy, or deleting one of its fields, throws.

## Router API

| Member | Description |
| --- | --- |
| `prefix` | Prefix in effect. |
| `routeTree` | Root `Node`. |
| `currentNode` | Node at the end of the prefix. |
| `methodSteps` / `statusSteps` | Frozen views of the configured step maps. |
| `route` / `addRoute` | Registers a `METHOD:/path` route. |
| `GET` / `POST` / `PUT` / `PATCH` / `DELETE` / `ALL` | Method factories (lower-case aliases too). |
| `batch(entries)` | Registers many routes. |
| `merge(router)` | Merges another router's subtree by reference. |
| `globMerge(globPath)` | Imports and merges every module matched by a Bun glob. |
| `routing()` | Returns the routing `Step`; add it to `Bakery`. |
| `getAllRoutes(format?)` | Enumerates routes as an array or a keyed object. |
| `toString(space?)` | JSON of the router (prefix, routeTree, currentNode, step maps). |

## Compatibility and known gaps

- `Node` views are null-prototype dictionaries and reuse one frozen object per container/version;
  see [Node](#node).
- Optional/regex route params are not supported, and captured params are not URL-decoded.
- `addStatusSteps` is stored but not invoked by `routing()`; method factories log
  `path validator not found` (the `path` validator is disabled).
- `globMerge` runs on Bun only; matching follows `Bun.Glob` defaults (no dot files or dot
  directories, no extglob), and every imported file is logged.

## Footnotes

[^1]: https://en.wikipedia.org/wiki/Radix_tree

[^2]: Most of web frameworks router will find all matched routes, and dispatch the request to all of them. But this make me very frustrated. For example, if we have two routes: `GET:/users/current` and `GET:/users/:id` (This may not be a good example. RESTful API does not work like this), and a request `GET:/users/current`, the request will be dispatched to both routes. But this not what we want. We want the request only be dispatched to `/users/current`. So, Bakery.js router will only find one route per request.

[^3]: The segment node always has higher priority than param node, wildcard node. For example, if we have 3 routes: `GET:/users/:id`, `GET:/users/current` and `GET:/users/*`, and a request `GET:/users/current`, the request will be dispatched to route `GET:/users/current`. no matter which route has be defined first.

[^4]: The Other Methods (GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS) always has higher priority than `ALL` method. For example, if we have two routes: `ALL:/users/:id` and `GET:/users/:id`, and a request `GET:/users/1000`, the request will be dispatched to route `GET:/users/:id`. no matter which route is defined first.
