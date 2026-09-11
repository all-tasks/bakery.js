import { configDefaults, coverageConfigDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `tests/modules/data/**` runs under `bun test`, not vitest (it imports `bun:test`, which
    // only resolves under the real Bun runtime - see modules/data's Phase 1 retrospective).
    // Without this, vitest's own test *collection* tries to import those files directly and the
    // whole `bun run test` run fails outright (verified: `Cannot find package 'bun:test'`) - this is
    // not just a coverage-report nicety, so unlike the historical `coverage.exclude` entries
    // below, `test.exclude` needed to gain this same entry even though the file previously had no
    // `test.exclude` key at all. Spread `configDefaults.exclude` back in since setting `exclude`
    // replaces it wholesale (it otherwise defaults to node_modules/.git only).
    // `.local/**` may hold scratch snapshots from interrupted agent runs (e.g. a mid-fix backup
    // copy of a bun:test suite) - those are reference material, not part of the test tree, and
    // vitest's default exclude list does not cover a dot-prefixed folder named anything but
    // idea/git/cache/output/temp.
    exclude: [
      ...configDefaults.exclude,
      '.local/**',
      'tests/modules/data/**',
      // Same story as `tests/modules/data/**` above: `tests/modules/data-next/**` also imports
      // `bun:test` and runs under `bun test`, not vitest.
      'tests/modules/data-next/**',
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
      // '*.fixture.js' files (e.g. tests/modules/schema/schema.fixture.js) are hand-written test
      // helpers imported by test files, not source - without this they get pulled into the
      // report just like any other file a test imports (verified: they showed up under
      // "modules/schema" with their own coverage percentage before this line was added).
      exclude: [
        ...coverageConfigDefaults.exclude,
        'demos/**',
        'tests/**/*.fixture.js',
        'tests/modules/data/**',
        'tests/modules/data-next/**',
        // Permission dogfoods sqlite through `bun:test`, which Vitest cannot import.
        'tests/modules/permission/**',
        'tests/architecture/**',
      ],
    },
  },
});
