import type { Project } from '../project.js'
import { SAMPLE_TOOL } from '../tool-names.js'
import { lines, quote } from './text.js'

/** `src/server.ts`: the MCP server, with its tools and sources. */
export function renderServer({ options, document }: Project): string {
  const { auth, name } = options
  const coreImports = [...(auth === 'bearer' ? ['createContextKey'] : []), 'createServer', 'tool']
  return lines(
    `import { ${coreImports.join(', ')} } from '@cloudflare/mcp'`,
    document && auth === 'oauth' && `import { authorizedFetch } from '@cloudflare/mcp/oauth'`,
    document && `import { env } from 'cloudflare:workers'`,
    `import { z } from 'zod'`,
    document && [
      `import { callApi } from './api.ts'`,
      `import openapi from './${document.fileName}?source=openapi'`
    ],
    '',
    auth === 'bearer' && [
      '/** The API token the MCP client sent. src/index.ts sets it for each request. */',
      `export const kApiToken = createContextKey<string | undefined>(undefined, { description: 'API token' })`,
      ''
    ],
    document && [
      `// One tool per operation in src/${document.fileName}, each calling API_BASE_URL.`,
      'const api = openapi({',
      '  baseUrl: env.API_BASE_URL,',
      auth === 'none' && '  fetch: (request) => callApi(request)',
      auth === 'oauth' && [
        "  // Sends the signed-in user's token from your OAuth provider.",
        '  fetch: authorizedFetch({ fetch: callApi })'
      ],
      auth === 'bearer' && [
        '  fetch: (request, context) => {',
        "    request.headers.set('authorization', `Bearer ${context.get(kApiToken)}`)",
        '    return callApi(request)',
        '  }'
      ],
      '})',
      ''
    ],
    '// A hand-written tool, to show the shape. Replace it with your own, or remove it.',
    `const ${SAMPLE_TOOL} = tool({`,
    `  name: '${SAMPLE_TOOL}',`,
    `  description: 'Greets someone by name',`,
    `  inputSchema: z.object({ name: z.string().max(100).describe('Who to greet') }),`,
    '  annotations: { readOnlyHint: true, openWorldHint: false },',
    "  handle: ({ name }) => ({ content: [{ type: 'text', text: `Hello, ${name}!` }] })",
    '})',
    '',
    '/** Built once per isolate, and reused by every request it serves. */',
    'export const server = createServer({',
    `  name: ${quote(name)},`,
    `  version: '0.1.0',`,
    document ? [`  tools: [${SAMPLE_TOOL}],`, '  sources: [api]'] : `  tools: [${SAMPLE_TOOL}]`,
    '})'
  )
}
