import type { Project } from '../project.js'
import { DEV_PORT, MCP_PATH } from '../versions.js'
import { lines, runScript } from './text.js'

export function renderReadme({ options, document }: Project): string {
  const run = (script: string) => runScript(options.packageManager, script)
  return lines(
    `# ${options.name}`,
    '',
    'An MCP server on Cloudflare Workers, built with',
    '[`@cloudflare/mcp`](https://github.com/cloudflare/mcp/tree/main/packages/mcp).',
    document && `Its tools come from the OpenAPI document in \`src/${document.fileName}\`.`,
    '',
    'New here? Ask your coding agent to follow `SETUP.md`.',
    '',
    '## Development',
    '',
    '```sh',
    `${options.packageManager} install`,
    `${run('dev')}        # http://localhost:${DEV_PORT}${MCP_PATH}`,
    `${run('test')}`,
    `${run('typecheck')}`,
    '```',
    '',
    '## Deployment',
    '',
    '```sh',
    'npx cf auth login',
    options.auth === 'oauth'
      ? `${runScript(options.packageManager, 'deploy', '--secrets-file .dev.vars.production')}   # first deploy`
      : run('deploy'),
    '```',
    '',
    `The MCP endpoint is \`https://${options.name}.<your subdomain>.workers.dev${MCP_PATH}\`.`,
    options.auth === 'bearer' && [
      '',
      'Clients connect with their API token in an `Authorization: Bearer <token>`',
      'header.'
    ]
  )
}
