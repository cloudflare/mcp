import type { Project } from '../project.js'
import { MCP_PATH } from '../versions.js'
import { lines, quote } from './text.js'

/** `src/index.ts`: the Worker, which checks each request and passes it to the MCP server. */
export function renderWorker({ options }: Project): string {
  const { auth, oauth, name } = options
  const scopes = oauth?.scopes ?? []
  return lines(
    auth === 'bearer' && `import { createContext } from '@cloudflare/mcp'`,
    auth === 'oauth' && `import { createOAuth } from '@cloudflare/mcp/oauth'`,
    `import { ${auth === 'bearer' ? 'kApiToken, ' : ''}server } from './server.ts'`,
    '',
    '// Hosts whose web pages may call the MCP endpoint, such as the MCP Inspector on',
    "// localhost. Add a web client's host to let it in. MCP clients that aren't web",
    '// pages send no Origin header.',
    `const ALLOWED_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])`,
    '',
    auth === 'oauth' && [
      '// This Worker is the MCP authorization server, and users sign in with your',
      '// OAuth provider. Their provider token is stored encrypted in OAUTH_KV.',
      'const oauth = createOAuth<Env>({',
      `  resourceName: ${quote(name)},`,
      '  upstream: (env) => ({',
      '    authorizationUrl: env.OAUTH_AUTHORIZATION_URL,',
      '    tokenUrl: env.OAUTH_TOKEN_URL,',
      '    clientId: env.OAUTH_CLIENT_ID,',
      '    clientSecret: env.OAUTH_CLIENT_SECRET',
      '  }),',
      '  // The scopes MCP clients can request. They are passed to the provider as they are.',
      `  scopes: [${scopes.map(quote).join(', ')}]`,
      '})',
      ''
    ],
    'export default {',
    auth === 'oauth'
      ? [
          '  async fetch(request, env, ctx) {',
          '    // OAuth metadata, sign-in, callback, token and client registration.',
          '    const handled = await oauth.handle(request, env, ctx)',
          '    if (handled) {',
          '      return handled',
          '    }'
        ]
      : '  fetch(request) {',
    `    if (new URL(request.url).pathname !== '${MCP_PATH}') {`,
    `      return new Response('Not found. The MCP endpoint is ${MCP_PATH}.', { status: 404 })`,
    '    }',
    '    if (!isAllowedOrigin(request)) {',
    `      return new Response('This origin may not call the MCP endpoint', { status: 403 })`,
    '    }',
    auth === 'none' && '    return server.fetch(request)',
    auth === 'oauth' && [
      '    const auth = await oauth.authenticate(request, env)',
      '    if (!auth.ok) {',
      '      return auth.response',
      '    }',
      '    return server.fetch(request, { context: auth.context })'
    ],
    auth === 'bearer' && [
      '    const token = bearerToken(request)',
      '    if (token === undefined) {',
      `      return new Response('Send your API token as Authorization: Bearer <token>', {`,
      '        status: 401,',
      `        headers: { 'www-authenticate': ${quote(`Bearer realm="${name}"`)} }`,
      '      })',
      '    }',
      '    return server.fetch(request, { context: createContext().set(kApiToken, token) })'
    ],
    '  }',
    '} satisfies ExportedHandler<Env>',
    '',
    '/** MCP requires servers to refuse web pages from origins they do not expect. */',
    'function isAllowedOrigin(request: Request): boolean {',
    "  const origin = request.headers.get('origin')",
    '  return (',
    '    origin === null ||',
    '    (URL.canParse(origin) && ALLOWED_ORIGIN_HOSTS.has(new URL(origin).hostname))',
    '  )',
    '}',
    auth === 'bearer' && [
      '',
      'function bearerToken(request: Request): string | undefined {',
      "  const authorization = request.headers.get('authorization') ?? ''",
      String.raw`  return /^Bearer[\t ]+(\S+)$/i.exec(authorization)?.[1]`,
      '}'
    ]
  )
}
