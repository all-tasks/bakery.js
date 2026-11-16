# bakery.js

A RESTful API framework based on Bun

## Concept

1. `Convention Over Configuration`
2. `KISS: Keep It Simple, Stupid`

## Public package API

Applications running on Bun can import the framework and its data, schema, routing,
permission, and resource APIs from the package root:

```js
import Bakery, {
  assertSchemaRefs,
  Data,
  DataError,
  generateOpenAPI,
  Router,
  SchemaRegistry,
  validate,
} from '@all-tasks/bakery.js';

const data = new Data({ name: 'app', dialect: 'sqlite', file: ':memory:' });
const posts = data.model('post', { fields: { title: 'string' } });

try {
  await data.open();
  const created = await posts.create({ title: 'Hello' });
  console.info(await posts.findById(created.id));
  console.info(await posts.count());
} finally {
  await data.close();
}
```

Model storage is prepared lazily on the first command after `open()`. SQLite uses Bun's
built-in driver. Root imports, SQLite, and schema validation work without `pg` or `mongodb`;
those optional drivers are loaded only when opening their respective backends.
`DataError` exposes portable data error codes. `SchemaRegistry` stores Standard Schema
validators, `validate({ registry })` creates a request validation step, and
`assertSchemaRefs(router.getAllRoutes(), registry)` checks route references at startup.
`generateOpenAPI({ routes, registry, info })` turns the same route contracts into a
deterministic OpenAPI 3.1.0 document.

Run the [public API demo](demos/18.public-api/README.md) with:

```bash
bun demos/18.public-api/index.js
```

This checkout's architecture test also copies the runtime package into an isolated consumer
and imports it by package name using only declared runtime dependencies. These checks verify
local consumption of the current source; they do not imply a new npm release. Existing root
exports and deep import paths remain available.

See the [data module](modules/data/README.md), [schema module](modules/schema/README.md) and
[OpenAPI demo](demos/21.openapi/README.md) for the complete APIs. Run `bun run test:all` to include Bun architecture and database tests.
