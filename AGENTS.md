# AGENTS.md - bakery.js

A RESTful API framework built on Bun.js following "Convention Over Configuration" and KISS principles.

## Language Rules

- **Agent Communication**: Use Chinese unless otherwise specified
- **Documentation**: Use English (except files in `.local/` directory which can use Chinese)
- **Code Comments**: Use English
- **Commit Messages**: Use English

## Build & Test Commands

```bash
# Run all tests with coverage
npm test

# Run tests in watch mode
npm run test:watch

# Run a single test file
npx vitest run tests/lib/request.test.js

# Run tests matching a pattern
npx vitest run --testNamePattern "createRequest"

# Run tests in a specific directory
npx vitest run tests/modules/router/

# Type checking (no build step - runs directly on Bun)
npx tsc --noEmit

# Check formatting, lint, and import organization without changing files
npx biome check .

# Apply Biome's safe and unsafe fixes (writes files)
npm run check

# Spell check
npm run spell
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
│   ├── router/            # Radix tree router
│   ├── jwt/               # JWT handling
│   └── session/           # Session management
├── tests/                 # Test files (mirrors src structure)
│   ├── lib/
│   └── modules/router/
├── demos/                 # Usage examples
└── index.ts               # Main entry point
```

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
changes with `npx biome check .`; use `npm run check` only when file rewrites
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
