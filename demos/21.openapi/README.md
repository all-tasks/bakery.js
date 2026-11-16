# Demo 21 - OpenAPI 3.1 from route meta

Builds a small `Router` whose routes declare the flat HTTP contract (`meta.request` /
`meta.responses`) plus descriptive `meta.openapi` fields, then projects it into an OpenAPI 3.1.0
document with `generateOpenAPI()`. No server starts and no handler runs; the demo only prints JSON.

```bash
bun demos/21.openapi/index.js
```

What it shows:

- **Route projection** - the router prefix is already part of `Route.path`, so `:id` becomes `{id}`
  and path parameters are always `required: true`.
- **Contract-driven requests** - `meta.request.params` / `meta.request.query` become Parameter
  Objects (path parameters first, query parameters ASCII-sorted), and `meta.request.body` becomes a
  `requestBody` with the declared media type.
- **Contract-driven responses** - every `meta.responses` entry becomes a Response Object with its
  description, content media types and `output.<id>` schema reference.
- **Components** - only referenced `(schemaId, io)` pairs are exported, named `input.<id>` /
  `output.<id>`. Local `$ref`s (`#`, `#/$defs/...`) are rebased onto the owning component;
  `$schema` is stripped because OpenAPI 3.1 fixes the dialect.
- **Strict diagnostics** - the route without `meta.responses` is marked `hidden`, so it is skipped
  instead of failing. Without `hidden` the generator would return `{ ok: false, diagnostics }`
  instead of a partial document.
- **Descriptive metadata** - `operationId`, `summary`, `tags` and `security` are read from
  `meta.openapi`; anything else in `meta` is left untouched.

`generateOpenAPI()` returns a discriminated union:

```ts
type OpenAPIGenerateResult =
  | { ok: true; document: OpenAPIDocument; diagnostics: OpenAPIDiagnostic[] }
  | { ok: false; diagnostics: OpenAPIDiagnostic[] };
```

Configuration mistakes (wrong option shapes, a malformed security scheme) throw `TypeError`;
document-addressable problems (an unsupported route shape, an unconvertible schema, a duplicate
`operationId`, ...) become stable-coded diagnostics. Warnings - such as a path parameter without a
declared schema - are returned alongside a successful document.

The generated object is a plain JSON snapshot: feed it to `Bun.write`, a `/openapi.json` route, or
any OpenAPI UI. Rendering is an application concern; this module has no runtime dependencies and
performs no network access.
