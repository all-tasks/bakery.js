# TypeScript Configuration Migration Design

## Goal

Modernize `tsconfig.json` for TypeScript 7 while aligning it with the owner's
preferred baseline configuration and the Bun-based library's needs.

## Configuration

- Use ESNext language and module targets with `bundler` module resolution.
- Enable strict type checking, isolated module checks, JavaScript source
  compatibility, JSON-module imports, and consistent filename casing.
- Retain Bun runtime types and add Vitest globals for project tests.
- Retain the existing `#lib` and `#modules` aliases, expressed as explicit
  relative paths so they work without the removed `baseUrl` setting.
- Check the library sources, entry points, module sources, and tests; exclude
  dependencies and generated coverage artifacts.
- Keep `noEmit` because this project runs TypeScript directly and has no
  declaration-build script. Declaration emit options are therefore omitted.

## Deliberate Exclusions

The reference project's React/JSX, decorator, Vite, source-map, declaration
directory, and application-specific alias settings are not applicable to this
Bun REST framework and will not be copied.

## Verification

Run `bun run typecheck` after the update. Any newly surfaced errors will be
addressed only where they are caused by the configuration migration; unrelated
pre-existing issues will be reported separately.
