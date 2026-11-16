# Public package API

Run the current checkout with Bun:

```bash
bun demos/18.public-api/index.js
```

The demo imports the repository root through a relative path. In a consuming application,
use the package name instead:

```js
import {
  assertSchemaRefs,
  Data,
  DataError,
  Router,
  SchemaRegistry,
  validate,
} from '@all-tasks/bakery.js';
```

This example opens an in-memory SQLite database, triggers lazy storage preparation with
`count()`, creates and reads a post, updates its revision, deletes it, and closes the session
in `finally`. It also registers a Standard Schema validator, checks valid and invalid input,
and assembles a route with `validate({ registry })` and `assertSchemaRefs()`.
It does not start an HTTP server. The architecture test separately exercises actual routed
requests, including a 400 response for invalid input.

SQLite uses Bun's built-in driver. Importing the package root and using SQLite or schema
validation does not require `pg` or `mongodb`. Install the corresponding optional driver
only when opening PostgreSQL or MongoDB.

The architecture test copies this checkout's runtime files into a temporary external consumer
and changes this demo's root import to the package name. It supplies only declared runtime
dependencies and verifies that both optional database drivers are unavailable. This proves
local package consumption with Bun auto-install disabled; it does not indicate that a new
npm version has been published.

## Start and stop a server

Run the local HTTP example, which fetches its own response and exits after stopping:

```bash
bun demos/18.public-api/server.js
```

Constructing `Bakery` starts the Bun server immediately. Use `hostname: '127.0.0.1'` and
`port: 0` to listen locally on an assigned port; read the actual address from `app.server.url`
and the assigned port from `app.server.port`.

```js
import Bakery from '@all-tasks/bakery.js';

const app = new Bakery({ hostname: '127.0.0.1', port: 0 });
try {
  app.addSteps((context) => {
    context.response.body = 'Hello from Bakery';
  });
  const response = await fetch(app.server.url);
  console.log(await response.text());
} finally {
  await app.server.stop(true);
}
```

The `server` property is an enumerable, read-only reference to the original Bun Server.
Its methods remain available; the Server object is not frozen. `stop(true)` stops listening
and closes active connections. Shut down any `Data` session separately with `await data.close()`;
stopping the HTTP server does not close database resources.
