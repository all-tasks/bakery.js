# INC-3 SQLite Storage Read Slice

## Status

complete

## Summary

Implemented the private SQLite `ModelStore` read slice: schema ensure and drift detection, bound
queries, storage codecs, SQLite error normalization, and explicit unsupported write placeholders.
No public exports or demo behavior changed.

## Files

- `internal/ports.ts`: resolved internal query and where contracts.
- `adapters/sqlite/{sql,codec,schema,errors,read}.ts`: focused adapter ports.
- `adapters/sqlite/open.ts`: ModelStore composition only.
- `tests/modules/data-next/sqlite-read.test.js`: real temporary file coverage.
- Both data-next READMEs: corrected internal implementation status.

## Decisions

- SQLite values use positional bindings; identifiers are quoted separately and values never enter
  SQL source text.
- Existing schemas are inspected only. Required discrepancies raise `schema_drift`; extras become
  report warnings.
- TEXT-backed JSON/arrays and 0/1 booleans are strictly decoded. Corrupt values preserve their
  cause in `invalid_data`.
- SQLite busy/locked errors map only to `busy`; unique constraints map to `unique_violation`.

## Evidence

- `bun test tests/modules/data-next`: 118 pass, 0 fail, 233 expectations.
- `bun demos/18.data-next/index.js`: completed, including expected unsupported managed-native call.
- `bun run typecheck`: exit 0.
- `bun run biome:check`: 153 files checked, no fixes required.
- `bun run size`: all hard limits pass; only pre-existing frozen exemptions listed.
- `bun run lang`: 200 files, 0 violations.
- `bun test tests/architecture`: 18 pass, 0 fail.
- `bun run test`: 20 files passed; 207 passed, 3 skipped, 1 todo.
- `bun run test:all`: 318 passed, 156 skipped, 0 fail.

## Concerns

The public `Model` facade remains deferred, so this adapter capability is currently consumed only
through the internal session seam. Writes, transactions, and managed native SQL remain deferred.

## Next

INC-4 should add the write port and public Model integration without changing the schema/read
boundary established here.
