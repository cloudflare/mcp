import type { Project } from '../project.js'
import { MCP_PATH } from '../versions.js'
import { lines, quote } from './text.js'

/** `src/index.ts`: the MCP server and the Worker that serves it. */
export function renderWorker({ options, document }: Project): string {
  const { auth, oauth, name } = options
  const coreImports = [
    ...(auth === 'bearer' ? ['createContext', 'createContextKey'] : []),
    'createServer',
    'tool'
  ]
  const scopes = oauth?.scopes ?? []
  return lines(
    `import { ${coreImports.join(', ')} } from '@cloudflare/mcp'`,
    auth === 'oauth' &&
      `import { ${document ? 'authorizedFetch, ' : ''}createOAuth } from '@cloudflare/mcp/oauth'`,
    document && `import { env } from 'cloudflare:workers'`,
    `import { z } from 'zod'`,
    document && `import openapi from './${document.fileName}?source=openapi'`,
    '',
    auth === 'bearer' && [
      '// The API token the MCP client sent. The Worker sets it for each request,',
      '// and every API call forwards it.',
      `const kApiToken = createContextKey<string | undefined>(undefined, { description: 'API token' })`,
      ''
    ],
    document && [
      `// One tool per operation in src/${document.fileName}, each calling API_BASE_URL.`,
      'const api = openapi({',
      auth === 'none' && '  baseUrl: env.API_BASE_URL',
      auth === 'oauth' && [
        '  baseUrl: env.API_BASE_URL,',
        "  // Sends the signed-in user's token from your OAuth provider.",
        '  fetch: authorizedFetch()'
      ],
      auth === 'bearer' && [
        '  baseUrl: env.API_BASE_URL,',
        '  fetch: (request, context) => {',
        "    request.headers.set('authorization', `Bearer ${context.get(kApiToken)}`)",
        '    return fetch(request)',
        '  }'
      ],
      '})',
      ''
    ],
    '// A hand-written tool, to show the shape. Replace it with your own, or remove it.',
    'const hello = tool({',
    `  name: 'hello',`,
    `  description: 'Greets someone by name',`,
    `  inputSchema: z.object({ name: z.string().describe('Who to greet') }),`,
    '  annotations: { readOnlyHint: true },',
    "  handle: ({ name }) => ({ content: [{ type: 'text', text: `Hello, ${name}!` }] })",
    '})',
    '',
    '// Built once per isolate, and reused by every request it serves.',
    'const server = createServer({',
    `  name: ${quote(name)},`,
    `  version: '0.1.0',`,
    document ? ['  tools: [hello],', '  sources: [api]'] : '  tools: [hello]',
    '})',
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
    auth === 'bearer' && [
      '',
      'function bearerToken(request: Request): string | undefined {',
      "  const authorization = request.headers.get('authorization') ?? ''",
      String.raw`  return /^Bearer[\t ]+(\S+)$/i.exec(authorization)?.[1]`,
      '}'
    ]
  )
}
