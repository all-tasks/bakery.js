import { coverageConfigDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `coverage` must live under `test` - at the top level of defineConfig it is silently
    // ignored. Spread the defaults back in, since setting `exclude` replaces them wholesale
    // (which would otherwise pull node_modules and the test files themselves into the report).
    coverage: {
      exclude: [...coverageConfigDefaults.exclude, 'demos/**'],
    },
  },
});
