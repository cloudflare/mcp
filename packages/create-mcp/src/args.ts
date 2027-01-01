import { parseArgs } from 'node:util'
import type { Flags } from './options.js'
import { AUTH_FLOWS, PACKAGE_MANAGERS } from './options.js'

/** The command line, parsed. */
export interface Command {
  readonly flags: Flags
  /** Run without prompts. */
  readonly agent: boolean
  /** Print the result as JSON. */
  readonly json: boolean
  readonly help: boolean
  readonly version: boolean
}

export const USAGE = `Create an MCP server on Cloudflare Workers with @cloudflare/mcp.

Usage
  pnpm create @cloudflare/mcp [directory] [options]
  npm create @cloudflare/mcp@latest [directory] -- [options]

Without --agent, the command asks for every choice not passed as a flag.

Modes
  --agent                      Ask nothing: pass every choice as a flag. The
                               default when stdin is not a terminal.
  --json                       Print the result as JSON (agent mode only)

API
  --openapi <source>           An OpenAPI 3.x or Swagger 2.0 document to turn
                               into tools: a file path, an http(s) URL, or
                               "none". Required in agent mode.
  --base-url <url>             The API's base URL. Defaults to the document's
                               first server.

Authentication
  --auth <flow>                ${AUTH_FLOWS.join(' | ')}. Required in agent mode.
                               none    a public server
                               oauth   users sign in with your OAuth 2.0
                                       provider; their token calls the API
                               bearer  clients send their own API token, which
                                       is forwarded to the API
  --oauth-authorize-url <url>  The provider's authorization endpoint
  --oauth-token-url <url>      The provider's token endpoint
  --oauth-scopes <scopes>      Comma-separated scopes clients can request

Project
  --name <name>                The Worker's name. Defaults to the directory's.
  --package-manager <name>     ${PACKAGE_MANAGERS.join(' | ')}. Defaults to the one
                               running this command.
  --no-install                 Don't install dependencies
  --force                      Write into a directory that isn't empty

  -h, --help                   Show this help
  -v, --version                Show the version

Example (agent mode)
  pnpm create @cloudflare/mcp acme-mcp --agent --openapi ./openapi.yaml \\
    --auth oauth --oauth-authorize-url https://auth.acme.com/authorize \\
    --oauth-token-url https://auth.acme.com/token --oauth-scopes read,write

Once the project is created, its SETUP.md walks a coding agent through the
rest: the API's sources, authentication, deployment with cf deploy, and an
AGENTS.md for the project.
`

/** Parses `argv` (without the node and script paths). Throws a `TypeError` for an unknown or malformed flag. */
export function parseCommand(argv: ReadonlyArray<string>): Command {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    allowNegative: true,
    strict: true,
    options: {
      agent: { type: 'boolean' },
      json: { type: 'boolean' },
      openapi: { type: 'string' },
      'base-url': { type: 'string' },
      auth: { type: 'string' },
      'oauth-authorize-url': { type: 'string' },
      'oauth-token-url': { type: 'string' },
      'oauth-scopes': { type: 'string' },
      name: { type: 'string' },
      'package-manager': { type: 'string' },
      install: { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' }
    }
  })
  if (positionals.length > 1) {
    throw new TypeError(`Pass one directory, not ${positionals.length}: ${positionals.join(' ')}`)
  }
  const flags: Flags = {
    ...(positionals[0] !== undefined && { directory: positionals[0] }),
    ...(values.openapi !== undefined && { openapi: values.openapi }),
    ...(values['base-url'] !== undefined && { baseUrl: values['base-url'] }),
    ...(values.auth !== undefined && { auth: values.auth }),
    ...(values['oauth-authorize-url'] !== undefined && {
      oauthAuthorizeUrl: values['oauth-authorize-url']
    }),
    ...(values['oauth-token-url'] !== undefined && { oauthTokenUrl: values['oauth-token-url'] }),
    ...(values['oauth-scopes'] !== undefined && { oauthScopes: values['oauth-scopes'] }),
    ...(values.name !== undefined && { name: values.name }),
    ...(values['package-manager'] !== undefined && {
      packageManager: values['package-manager']
    }),
    ...(values.install !== undefined && { install: values.install }),
    ...(values.force !== undefined && { force: values.force })
  }
  return {
    flags,
    agent: values.agent ?? false,
    json: values.json ?? false,
    help: values.help ?? false,
    version: values.version ?? false
  }
}
