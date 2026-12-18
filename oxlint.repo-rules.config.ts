import { defineConfig } from 'oxlint'

// Conventions AGENTS.md used to state in prose, as rules. The preset in
// oxlint.config.ts runs on src/; these run on src/ and tests/.
export default defineConfig({
  categories: { correctness: 'off' },
  jsPlugins: [{ name: 'repo', specifier: './scripts/oxlint-plugin-repo.ts' }],
  overrides: [
    { files: ['tests/**'], rules: { 'repo/msw-only-outbound-mock': 'error' } },
    {
      // The Worker's isolates. MCP App views run in a host's iframe, not in an isolate.
      files: ['src/**'],
      rules: { 'repo/no-module-scope-memo': 'error' }
    },
    {
      files: ['src/*/app/**', 'src/mcp-apps/app-shell/**'],
      rules: { 'repo/no-module-scope-memo': 'off' }
    }
  ]
})
