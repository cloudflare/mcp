import type { Project } from '../project.js'
import { TOOL_NAME_OPTION } from '../tool-names.js'
import { lines } from './text.js'

export function renderViteConfig({ document, naming }: Project): string {
  return lines(
    `import { mcp } from '@cloudflare/mcp/vite'`,
    document && `import type { McpViteOptions } from '@cloudflare/mcp/vite'`,
    `import { cloudflare } from '@cloudflare/vite-plugin'`,
    `import { defineConfig } from 'vite'`,
    '',
    document
      ? [
          `// How src/${document.fileName}?source=openapi becomes tools, at build time: which`,
          '// operations, their names and annotations. vitest.config.ts uses it too.',
          'export const mcpOptions: McpViteOptions = {',
          '  openapi: {',
          naming?.byOperationId === false
            ? ['    filter: (operation) => !operation.deprecated,', TOOL_NAME_OPTION]
            : '    filter: (operation) => !operation.deprecated',
          '  }',
          '}',
          '',
          'export default defineConfig({',
          '  plugins: [cloudflare(), mcp(mcpOptions)]',
          '})'
        ]
      : [
          '// mcp() compiles OpenAPI documents imported with ?source=openapi into tools at build time.',
          'export default defineConfig({',
          '  plugins: [cloudflare(), mcp()]',
          '})'
        ]
  )
}

export function renderVitestConfig({ document, options }: Project): string {
  const plugin = `mcp(${document ? 'mcpOptions' : ''})`
  return lines(
    `import { mcp } from '@cloudflare/mcp/vite'`,
    `import { cloudflareTest } from '@cloudflare/vitest-plugin'`,
    `import { defineConfig } from 'vitest/config'`,
    document && `import { mcpOptions } from './vite.config.ts'`,
    '',
    '// Runs the tests in the Workers runtime, with the bindings in cloudflare.config.ts.',
    'export default defineConfig({',
    options.oauth
      ? [
          '  plugins: [',
          '    cloudflareTest({',
          '      config: true,',
          "      // Stand-ins for the secrets, so tests don't need a .dev.vars.",
          "      miniflare: { bindings: { OAUTH_CLIENT_ID: 'test', OAUTH_CLIENT_SECRET: 'test' } }",
          '    }),',
          `    ${plugin}`,
          '  ]'
        ]
      : `  plugins: [cloudflareTest({ config: true }), ${plugin}]`,
    '})'
  )
}
