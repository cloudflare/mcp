import { defineConfig } from 'oxlint'

// Both repo rules on every fixture, whatever its path, for scripts/check-lint-rules.ts.
export default defineConfig({
  categories: { correctness: 'off' },
  jsPlugins: [{ name: 'repo', specifier: '../oxlint-plugin-repo.ts' }],
  rules: { 'repo/msw-only-outbound-mock': 'error', 'repo/no-module-scope-memo': 'error' }
})
