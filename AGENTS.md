# AGENTS.md - bakery.js

A RESTful API framework built on Bun.js following "Convention Over Configuration" and KISS principles.

## Language Rules

Two rules, enforced by `bun run lang`; a violation fails `pre-commit` and CI. Scope,
rationale and the local cache: `docs.local/D0910-language-policy.md`.

**1. Content is US English.** Two exemptions:

1. everything under `docs.local/`;
2. files whose name carries an explicit marker segment, such as `README.zh-CN.md`.

Anything git-ignored (`.local/`, `.cache/`) is not read at all, since it never reaches a commit,
CI, or a release.

**2. Filenames are ASCII, always.** Every file and directory name — `docs.local/` and the
git-ignored `.local/` included — must be plain printable ASCII. A name is an identifier that gets
pasted into commands, links and globs, so it stays English even where the content may not.

- **Agent Communication**: Use Chinese unless otherwise specified
- **Documentation, code, comments, commit messages**: US English
- **CJK as data, not prose**: write it as an escape (`'\u4e2d'`) rather than a literal

## Build & Test Commands

```bash
# Run all tests with coverage
bun run test

# Run tests in watch mode
bun run test:watch

# Run a single test file
bunx vitest run tests/lib/request.test.js

# Run tests matching a pattern
bunx vitest run --testNamePattern "createRequest"

# Run tests in a specific directory
bunx vitest run tests/modules/router/

# Type checking (no build step - runs directly on Bun)
bun run typecheck

# Check formatting, lint, and import organization without changing files
bun run biome:check

# Language policy: US English content + ASCII filenames (hard gate)
bun run lang           # CJK check, using the local cache in .cache/

# File-size / complexity budget (hard gates; see the section below)
bun run size           # five-level distribution; fails on any file over budget without a marker
bun run size:ratchet   # frozen exemptions and how far each still is

# Apply Biome's safe and unsafe fixes (writes files)
bun run biome

# Spell check
bun run spell
```

## Project Structure

```
bakery.js/
├── lib/                    # Core framework code
│   ├── Bakery.ts          # Main server class (extends EventTarget)
│   ├── request.ts         # Request wrapper (createRequest)
│   ├── response.ts        # Response wrapper (createResponse)
│   ├── context.ts         # Context creation
│   ├── steps.ts           # Step execution engine (onion model)
│   └── types.ts           # TypeScript interfaces and types
├── modules/               # Modular extensions
│   ├── data/              # Data layer: one backend resource (SQLite/PostgreSQL/MongoDB) + models
│   ├── permission/        # Authorization: API tree, roles, users, audit, data conditions
│   ├── resources/         # Resource catalog
│   ├── router/            # Radix tree router
│   ├── schema/            # Schema validation
│   ├── jwt/               # JWT handling (in progress)
│   └── session/           # Session management (in progress)
├── tests/                 # Test files (mirrors src structure)
│   ├── lib/
│   ├── modules/
│   └── architecture/      # structural contracts (run under `bun test`, not Vitest)
├── demos/                 # Usage examples
└── index.ts               # Main entry point
```

`tests/modules/data/**`, `tests/modules/permission/**` and `tests/architecture/**` import
`bun:test` (they drive real `bun:sqlite`/`pg`/`mongodb` sessions, or assert over the source tree),
so they run from `bun run test:all`'s Bun leg while `bun run test` covers the rest under Vitest.

## Code Style Guidelines

### Import Patterns

Use **ESM** with subpath imports (defined in package.json):

```typescript
// Internal imports use # aliases
import Bakery from '#bakery';
import { type Step } from '#lib/types';
import { Router } from '#modules/router';

// Relative imports MUST include .js extension (Bun requirement)
import validateArgument from './validateArgument.js';
import Node from './Node.js';

// External dependencies
import cookie from 'cookie';
import { serve, type ServeOptions } from 'bun';
```

**Import Order:**

1. External dependencies (node:\*, third-party packages)
2. Internal # aliases
3. Relative imports

### Naming Conventions

| Element          | Convention  | Example                              |
| ---------------- | ----------- | ------------------------------------ |
| Classes          | PascalCase  | `class Bakery`, `class Router`       |
| Interfaces/Types | PascalCase  | `interface Context`, `type Step`     |
| Functions        | camelCase   | `createRequest()`, `runSteps()`      |
| Variables        | camelCase   | `const localSteps`, `let nextCalled` |
| Private fields   | # prefix    | `#steps`, `#routeTree`, `#prefix`    |
| Files (classes)  | PascalCase  | `Bakery.ts`, `Router.ts`, `Node.ts`  |
| Files (utils)    | camelCase   | `validateArgument.ts`, `context.ts`  |
| Test files       | `*.test.js` | `Router.test.js`, `request.test.js`  |

### TypeScript Patterns

```typescript
// Use interfaces for object shapes
export interface Context {
  req: Request;
  request: Req;
  response: Res;
  steps: { /* ... */ };
}

// Use type aliases for unions/functions
export type Step = (context: Context) => Promise<void> | void;
export type BodyType = 'arrayBuffer' | 'blob' | 'formData' | 'json' | 'text';

// Readonly properties with Object.defineProperties
Object.defineProperties(this, {
  prefix: { enumerable: true, writable: false, value: this.#prefix },
  routeTree: { enumerable: true, get() { return this.#routeTree; } },
});

// Declare readonly properties for TypeScript
readonly prefix: string;
readonly routeTree: Node;
```

### Error Handling

```typescript
// Use TypeError for argument validation
if (!Array.isArray(steps) || steps.some((step) => typeof step !== 'function')) {
  throw new TypeError('steps must be an array of functions');
}

// Use Error for runtime errors
if (this.#routes[method] !== undefined) {
  throw new Error(`method [${method}] already exists`);
}

// Try/catch with logging for async operations
try {
  context = createContext(req);
  await runSteps([...bakery.#steps], context);
  return context.response();
} catch (error) {
  console.error(error);
  return new Response(null, { status: 500 });
}

// Warnings for non-critical issues
if (steps.length === 0) {
  console.warn('no steps to add');
  return this;
}
```

### Method Chaining (Fluent Interface)

```typescript
// Return `this` for chainable methods
addSteps(...steps: Step[]) {
  this.#steps.push(...steps);
  return this;  // Enable chaining
}

// Usage: router.addRoute('GET:/users').addRoute('POST:/users')
```

### Testing Patterns

```javascript
import { describe, test, expect, vi } from 'vitest';
import { Router } from '#modules/router';

describe('module "router" - class "Router"', async () => {
  test('validate arguments', async () => {
    expect(() => {
      new Router();
    }).not.toThrow();
    expect(() => {
      new Router({ prefix: true });
    }).toThrow();
  });

  test('method chaining returns this', async () => {
    const router = new Router();
    expect(router.addGlobalSteps(() => {})).toBe(router);
  });

  // Use vi.fn() for mocks
  test('with mocked console', async () => {
    console.warn = vi.fn();
    router.addStatusSteps(200);
    expect(console.warn).toHaveBeenCalledWith('no steps to add');
  });

  // Mark incomplete tests with .todo
  test.todo('method "globMerge"', async () => {
    /* ... */
  });
});
```

### Formatting & Lint (Biome)

Biome 2.5.8 owns formatting, linting, and import/export organization. Check
changes with `bun run biome:check`; use `bun run biome` only when file rewrites
are intended.

**Formatting**

- **Indentation:** 2 spaces
- **Line width:** 100 characters
- **JavaScript quotes:** Single (`'`)
- **JavaScript semicolons:** Always
- **JavaScript trailing commas:** Always
- **Arrow parentheses:** Always `(x) => x`
- **JSON trailing commas:** Never

**Linting**

- Treat `useConst` as an error.
- Address warnings for unused imports, variables, parameters, and private
  class members; `useImportType`; explicit `any`; implicit-`any` `let`;
  useless `this` aliases; `Date.now()` usage; and banned types.
- Keep the configured exceptions: non-null assertions, parameter assignment,
  `console`, and assignments in expressions are allowed.
- Let Biome organize imports and exports instead of manually maintaining an
  import-order convention.

Biome ignores unknown files, including Markdown. Its configured scope excludes
`node_modules`, `dist`, `coverage`, `.husky`, and `bun.lock`.

### File Size & Function Complexity (enforced)

Budgets are **hard gates**, enforced by Biome and by
`tests/architecture/file-size-budget.test.js`; a violation fails `pre-commit` and CI.
Full rationale, the current distribution and the frozen exemption list live in
`docs.local/D0910-file-size-budget.md`.

| Level      | Lines     | Meaning                          |
| ---------- | --------- | -------------------------------- |
| excellent  | ≤256      | the target                       |
| acceptable | 257–512   | allowed, but do not grow it      |
| warning    | 513–1024  | over budget for source; split it |
| critical   | 1025–2048 | must be split                    |
| disaster   | >2048     | red line, never exempt           |

- **Source files ≤512 lines** (`lib/`, `modules/`, `utils/`, `demos/`, `scripts/`, root entry);
  **test files ≤1024** (`tests/`). Aim for ≤512, ideally ≤256 — split along real seams, never
  artificially to hit a number.
- **Functions ≤64 lines** and **cognitive complexity ≤16** in source. The function-length rule is
  off under `tests/` (long `describe` blocks are structure, not logic); complexity still applies.
- Oversize files that predate the budget are **frozen**: they carry a
  `// biome-ignore lint/style/noExcessiveLinesPerFile: ...` marker and may not grow. Shrinking one
  below its limit requires removing both its marker and its entry in the contract test's `FROZEN`
  set.
- Commands: `bun run size` (five-level distribution, and the gate itself - it exits 1 on any
  file over budget without an exemption marker), `bun run size:ratchet` (exemption status), `bun run biome:check`
  (all rules).

## Key Architectural Concepts

### Step Execution (Onion Model)

Steps execute in a recursive pattern allowing pre/post processing:

```typescript
async function step1() {
  console.log('1 →'); // Before
  await this.steps.next();
  console.log('← 1'); // After (executes last)
}
// Output: '1 →', '2 →', '← 2', '← 1'
```

### Router Priority

Route matching follows strict priority: **Exact > Param > Wildcard**

```typescript
// Given routes: GET:/users/:id, GET:/users/current, GET:/users/*
// Request GET:/users/current → matches GET:/users/current (exact)
```

## Do NOT

- Suppress TypeScript errors with `as any`, `@ts-ignore`, or `@ts-expect-error`
- Use CommonJS (`require`/`module.exports`) - this is ESM-only
- Forget `.js` extension on relative imports
- Create empty catch blocks
- Modify readonly properties directly (use private # fields)

## Completion Artifacts

When completing a module or a feature with meaningful standalone behavior:

- Add one or more runnable examples under `demos/` that show its public API and key behavior.
- Add a retrospective under `docs.local/` that records scope, validation evidence, and known gaps.

## Agent Self-Guidance

Chinese-language operating details (verified architecture notes, fact-check of docs vs. code,
verification baseline, workflow specifics, and red lines) live in
`docs.local/R0816-agent-guidance.md`. Treat it as binding in this repo; the sections above remain
authoritative on style and architecture. Note: `modules/index.ts` exports router, permission,
and resources (data, schema, jwt, session and store are not re-exported from that barrel), and
`modules/*/README.md` plus `docs.local/` carry the real documentation — `docs/` itself is a
tracked-but-thin shell.
