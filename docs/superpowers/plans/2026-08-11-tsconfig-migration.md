# TypeScript Configuration Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `tsconfig.json` compatible with TypeScript 7 while applying the owner's preferred strict TypeScript baseline to this Bun library.

**Architecture:** The sole runtime-facing change is `tsconfig.json`. It will use bundler resolution and explicit relative alias targets, enabling strict source checking for TypeScript and JavaScript without adding frontend-only compiler options.

**Tech Stack:** TypeScript 7, Bun types, Vitest.

## Global Constraints

- Preserve the existing `#lib` and `#modules` import aliases.
- Retain Bun runtime typing and include Vitest globals for JavaScript tests.
- Do not add React, JSX, decorators, or application-specific paths.
- Do not emit build artifacts.

---

### Task 1: Modernize the TypeScript configuration

**Files:**
- Modify: `tsconfig.json`
- Test: `npx tsc --noEmit`

**Interfaces:**
- Consumes: `package.json#imports` aliases `#lib` and `#modules`.
- Produces: TypeScript compiler configuration accepted by TypeScript 7.

- [x] **Step 1: Replace deprecated module and base path settings**

Set `moduleResolution` to `bundler`; remove `baseUrl`; write `paths` entries with `./lib`, `./lib/*`, `./modules`, and `./modules/*` targets.

- [x] **Step 2: Apply framework-appropriate baseline compiler settings**

Configure `target` and `lib` as `ESNext`, set `module` to `ESNext`, enable `strict`, `isolatedModules`, `allowJs`, `resolveJsonModule`, `forceConsistentCasingInFileNames`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `skipLibCheck`, and `noEmit`. Keep `useDefineForClassFields`, `esModuleInterop`, and Bun types; include `vitest/globals` types.

- [x] **Step 3: Scope type checking to project sources**

Add `include` entries for `index.ts`, `index.d.ts`, `lib/**/*`, `modules/**/*`, and `tests/**/*`; exclude `node_modules` and `coverage`.

- [x] **Step 4: Verify the compiler configuration**

Run `npx tsc --noEmit`. The compiler must not report removed-option, base-path, or non-relative path configuration errors. Address source diagnostics only when newly surfaced by this migration.

- [ ] **Step 5: Commit the configuration and plan**

Stage only `tsconfig.json` and this plan, then create the commit `build: modernize TypeScript configuration`. If the repository hook cannot run because `yarn` is not installed, leave changes staged and report the exact hook failure instead of bypassing it.
