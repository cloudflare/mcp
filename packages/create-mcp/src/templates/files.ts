import type { Project } from '../project.js'
import { lines } from './text.js'

export function renderTsconfig(_project: Project): string {
  const tsconfig = {
    compilerOptions: {
      target: 'es2024',
      lib: ['es2024'],
      module: 'preserve',
      moduleResolution: 'bundler',
      types: ['@cloudflare/vitest-plugin/types', '@cloudflare/mcp/vite/client'],
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      isolatedModules: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true
    },
    include: [
      'src',
      'test',
      'cloudflare.config.ts',
      'vite.config.ts',
      'vitest.config.ts',
      '.cloudflare/types'
    ]
  }
  return `${JSON.stringify(tsconfig, null, 2)}\n`
}

export function renderGitignore(): string {
  return lines(
    'node_modules/',
    'dist/',
    '.cloudflare/',
    '.wrangler/',
    '.dev.vars*',
    '!.dev.vars.example',
    '.env*',
    '!.env.example',
    '*.log',
    '.DS_Store'
  )
}

/** pnpm runs only the build scripts it's told to: workerd and esbuild need theirs. */
export function renderPnpmWorkspace(): string {
  return lines(
    'packages:',
    "  - '.'",
    '',
    "# Approve build scripts needed by the Worker's dependencies.",
    'allowBuilds:',
    '  esbuild: true',
    '  workerd: true'
  )
}

/** Local values of the Worker's secrets, for `cf dev`. `undefined` when it has none. */
export function renderDevVarsExample({ options }: Project): string | undefined {
  if (!options.oauth) {
    return undefined
  }
  return lines(
    '# Copy to .dev.vars for cf dev, and to .dev.vars.production for',
    '# cf deploy --secrets-file .dev.vars.production. Both are ignored by git.',
    '#',
    '# The OAuth client registered with your provider. Its redirect URI is',
    '# http://localhost:5173/callback locally, and https://<your Worker>/callback',
    '# in production.',
    'OAUTH_CLIENT_ID=',
    'OAUTH_CLIENT_SECRET='
  )
}
