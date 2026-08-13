# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

bakery.js is a RESTful API framework built on Bun, following "Convention Over Configuration" and KISS. It has no build step — TypeScript runs directly on Bun. ESM-only, no CommonJS.

## Commands

```bash
# Tests (vitest, run with coverage by default)
npm test                                          # full suite + coverage
npm run test:watch                                # watch mode
npx vitest run tests/lib/request.test.js          # single file
npx vitest run --testNamePattern "createRequest"  # by test name
npx vitest run tests/modules/router/              # a directory

# Type checking (no emit, no build step)
npx tsc --noEmit

# Check formatting, lint, and import organization without changing files
npx biome check .

# Apply Biome's safe and unsafe fixes (writes files)
npm run check          # biome check --write .

# Spell check
npm run spell          # cspell .
```

Note: `.husky/pre-commit` runs `bun run test` (the `test` script above).

## Architecture

The whole framework is one execution pipeline: `Bakery` (Bun server) → `createContext` → `runSteps` (the "onion model" engine) → `context.response()`. Everything else (router, jwt, session) is a `Step` that plugs into this pipeline.

### Entry point and imports

`index.ts` re-exports `Bakery` (default) plus types (`Context`, `Step`, `Req`, `Res`, `BodyType`, `Cookies`) and everything from `#modules`. Subpath imports are defined in `package.json`'s `imports` map:

- `#bakery` → `./index.ts`, `#lib`/`#lib/*` → `lib/`, `#modules`/`#modules/*` → `modules/*/index.ts`, `#utils`/`#utils/*` → `utils/`
- Relative imports must keep the `.js` extension even for `.ts` files (Bun resolves `.js` → `.ts`)

### Step engine (`lib/steps.ts`)

`runSteps(steps, context)` is the core recursion. Each `Step` is `(context) => Promise<void> | void`, called with `context` bound to `this`. Within a step:

- `context.steps.next()` (alias `context.next()`) advances to the next step and recurses — code after `await next()` runs on the way back out, giving pre/post ("onion") execution: `[1, 2, 3, 3, 2, 1]`. `next()` may only be called once per step invocation.
- `context.steps.insert(...)` (aliases `insertStep`/`after`) splices new steps in immediately after the current one — this is how the router injects matched route/method/node steps into the live chain (see `Router.routing()` in `modules/router/Router.ts`).
- `context.steps` is refrozen before every step call with `length`, `value`, `index`, `current` for introspection.

### Context and request/response (`lib/context.ts`, `lib/request.ts`, `lib/response.ts`)

`createContext(req)` builds the per-request `Context`: the raw `Request`, a wrapped `request` (parsed path/method/params/etc.), a wrapped `response` (built into a real `Response` via `context.response()`), and `context.throw(error)` to abort. `Bakery`'s `fetch` handler wraps the whole `runSteps` call in try/catch and returns a bare 500 on uncaught errors — steps are expected to handle their own error responses where it matters.

### Router (`modules/router/`)

A radix-tree router (`Node` + `Route` + `Router`) exposed as a `Step` factory via `router.routing()`. Key points (also documented in `modules/router/README.md`):

- One route matches per request. Path segments walk the tree preferring **exact segment > `:param` > `*` wildcard** at every level, decided via a priority stack (`Router.routing()`), not registration order.
- A route additionally needs a method match on the matched node: specific method (`GET`, `POST`, ...) beats `ALL`. No node match → 404; node matches but no method/`ALL` → 405.
- Steps accumulate along the match: node steps (per path segment, from `addGlobalSteps`) + method steps (`addMethodSteps`) + the route's own steps, all spliced into the running step chain via `context.steps.after(...)`.
- `Router#route()` / the generated `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`ALL` factory methods register routes; `merge()`/`globMerge()` combine route trees from sub-routers or glob-loaded files (each file must `export default` a `Router` instance).

### Other modules

`modules/jwt` and `modules/session` exist but are not yet re-exported from `modules/index.ts` (only `./router/index` is exported) — treat them as in-progress unless a task specifically routes through them. `modules/store` is a planned abstraction for shared temp storage (session/cache) synced across nodes — currently doc-only (README, no implementation).

## Conventions

- **Naming**: PascalCase for classes/interfaces/types and their files (`Router.ts`, `Node.ts`); camelCase for functions/variables and util files (`validateArgument.ts`); private class fields use `#`; test files are `*.test.js` mirroring the source path under `tests/`.
- **Encapsulation**: public readonly properties are exposed via `Object.defineProperties` (getter or fixed value) over private `#fields`, with a matching `readonly` TS field declaration — see `Router`/`Bakery`. Never mutate these directly; there's no external setter by design.
- **Validation & errors**: throw `TypeError` for bad arguments (checked up front, e.g. `validateArgument.ts` in the router), `Error` for runtime failures, `console.warn` for non-fatal issues (e.g. calling `addSteps()` with no args). No empty catch blocks.
- **Chaining**: mutating methods (`addSteps`, `addRoute`, `merge`, ...) return `this`.
- Never suppress TypeScript with `as any`, `@ts-ignore`, or `@ts-expect-error`.

### Biome 2.5.8

Biome owns formatting, linting, and import/export organization; there is no
ESLint or Prettier configuration. Run `npx biome check .` for a read-only
check. `npm run check` writes fixes, so use it only when changes are intended.

- Formatting uses 2-space indentation, a 100-character line width, single
  quotes, semicolons, trailing commas, and parenthesized arrow parameters for
  JavaScript. JSON has no trailing commas.
- `useConst` is an error. Unused declarations, `useImportType`, explicit or
  implicit `any`, useless `this` aliases, `Date.now()` usage, and banned types
  are warnings and should be addressed.
- Non-null assertions, parameter assignment, `console`, and assignments in
  expressions are explicitly allowed. Let Biome organize imports and exports.
- Markdown is ignored because `files.ignoreUnknown` is enabled. Biome also
  excludes `node_modules`, `dist`, `coverage`, `.husky`, and `bun.lock`.

## Language

- Agent-facing conversation: Chinese unless told otherwise.
- Docs, code comments, commit messages: English (exception: files under `.local/` may be Chinese).

## Agent skills

### Issue tracker

Issues live in GitHub Issues (all-tasks/bakery.js) via the `gh` CLI; external PRs are not treated as a triage surface. See `docs/agents/issue-tracker.md`.

### Triage labels

Default label vocabulary (needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
