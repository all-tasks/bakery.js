import { configDefaults, coverageConfigDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `tests/modules/data/**` runs under `bun test`, not vitest (it imports `bun:test`, which
    // only resolves under the real Bun runtime, and it drives real `bun:sqlite`/`pg`/`mongodb`
    // sessions). Without this, vitest's own test *collection* tries to import those files directly
    // and the whole `bun run test` run fails outright (verified: `Cannot find package 'bun:test'`) -
    // this is not just a coverage-report nicety, so unlike the historical `coverage.exclude`
    // entries below, `test.exclude` needed to gain this same entry even though the file previously
    // had no `test.exclude` key at all. Spread `configDefaults.exclude` back in since setting
    // `exclude` replaces it wholesale (it otherwise defaults to node_modules/.git only).
    // `.local/**` may hold scratch snapshots from interrupted agent runs (e.g. a mid-fix backup
    // copy of a bun:test suite) - those are reference material, not part of the test tree, and
    // vitest's default exclude list does not cover a dot-prefixed folder named anything but
    // idea/git/cache/output/temp.
    exclude: [
      ...configDefaults.exclude,
      '.local/**',
      'tests/modules/data/**',
      'tests/modules/permission/**',
      // `tests/architecture/**` is the same story: structural assertions over the source tree,
      // written against `bun:test`'s API. `bun run test` cannot import it, so it runs from
      // `bun run test:all`'s bun leg instead (see the `test:all` script in package.json).
      'tests/architecture/**',
    ],
    // `coverage` must live under `test` - at the top level of defineConfig it is silently
    // ignored. Spread the defaults back in, since setting `exclude` replaces them wholesale
    // (which would otherwise pull node_modules and the test files themselves into the report).
    coverage: {
      // Do not count plumbing that has no branching logic of its own:
      // - `index.ts` files are pure re-export barrels (`lib/index.ts`, `modules/<name>/index.ts`,
      //   the package entry) and always report 0% because they have no statements;
      // - `lib/types.ts` and `*.d.ts` are type-only declarations;
      // - tests, fixtures, demos, scripts and config are not product logic.
      exclude: [
        ...coverageConfigDefaults.exclude,
        'demos/**',
        'tests/**',
        '**/index.ts',
        'lib/types.ts',
        '**/*.d.ts',
        'scripts/**',
        'vitest.config.js',
        '.local/**',
      ],
      // Strict floor for the router module (statements/lines/functions are fully covered;
      // branches keep a small allowance for defensive paths). Global thresholds are a ratchet
      // across the rest of the codebase so coverage cannot silently regress.
      thresholds: {
        statements: 92.2,
        branches: 87.8,
        functions: 96.4,
        lines: 92.8,
        'modules/router/**': {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
      },
    },
  },
});
