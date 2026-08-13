import { coverageConfigDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `coverage` must live under `test` - at the top level of defineConfig it is silently
    // ignored. Spread the defaults back in, since setting `exclude` replaces them wholesale
    // (which would otherwise pull node_modules and the test files themselves into the report).
    coverage: {
      // '*.fixture.js' files (e.g. tests/modules/schema/schema.fixture.js) are hand-written test
      // helpers imported by test files, not source - without this they get pulled into the
      // report just like any other file a test imports (verified: they showed up under
      // "modules/schema" with their own coverage percentage before this line was added).
      exclude: [...coverageConfigDefaults.exclude, 'demos/**', 'tests/**/*.fixture.js'],
    },
  },
});
