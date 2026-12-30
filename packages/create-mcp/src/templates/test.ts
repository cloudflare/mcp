import type { Project } from '../project.js'
import { SAMPLE_TOOL } from '../tool-names.js'
import { MCP_PATH } from '../versions.js'
import { lines, quote } from './text.js'

const ORIGIN = 'https://example.com'

/** `test/index.test.ts`: the Worker over HTTP, in the Workers runtime. */
export function renderWorkerTest({ options }: Project): string {
  const { auth, name } = options
  return lines(
    `import { exports } from 'cloudflare:workers'`,
    `import { describe, expect, it } from 'vitest'`,
    '',
    `const MCP_URL = '${ORIGIN}${MCP_PATH}'`,
    '',
    '/** Sends one JSON-RPC request to the MCP endpoint and returns its response. */',
    'function rpc(method: string, params: object = {}, headers: Record<string, string> = {}) {',
    '  return exports.default.fetch(MCP_URL, {',
    `    method: 'POST',`,
    '    headers: {',
    `      'content-type': 'application/json',`,
    `      accept: 'application/json, text/event-stream',`,
    `      'mcp-protocol-version': '2025-06-18',`,
    auth === 'bearer' && `      authorization: 'Bearer test-token',`,
    '      ...headers',
    '    },',
    `    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })`,
    '  })',
    '}',
    '',
    `describe('the MCP endpoint', () => {`,
    auth === 'oauth'
      ? [
          `  it('asks clients without a token to sign in', async () => {`,
          `    const response = await rpc('tools/list')`,
          '    expect(response.status).toBe(401)',
          `    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=')`,
          '  })',
          '',
          `  it('publishes its protected resource metadata', async () => {`,
          '    const response = await exports.default.fetch(',
          `      '${ORIGIN}/.well-known/oauth-protected-resource${MCP_PATH}'`,
          '    )',
          '    expect(response.status).toBe(200)',
          `    expect(await response.json()).toMatchObject({ resource: MCP_URL })`,
          '  })'
        ]
      : [
          auth === 'bearer' && [
            `  it('asks for an API token', async () => {`,
            `    const response = await rpc('tools/list', {}, { authorization: '' })`,
            '    expect(response.status).toBe(401)',
            '  })',
            ''
          ],
          `  it('initializes', async () => {`,
          `    const response = await rpc('initialize', {`,
          `      protocolVersion: '2025-06-18',`,
          '      capabilities: {},',
          `      clientInfo: { name: 'test', version: '1.0.0' }`,
          '    })',
          '    expect(response.status).toBe(200)',
          '    expect(await response.json()).toMatchObject({',
          `      result: { serverInfo: { name: ${quote(name)} } }`,
          '    })',
          '  })'
        ],
    '',
    `  it('refuses web pages from other origins', async () => {`,
    `    const response = await rpc('tools/list', {}, { origin: 'https://attacker.example' })`,
    '    expect(response.status).toBe(403)',
    '  })',
    '})'
  )
}

/** `test/server.test.ts`: the server's tools, without the Worker's authentication. */
export function renderServerTest({ options }: Project): string {
  const { auth } = options
  return lines(
    auth !== 'none' && `import { createContext } from '@cloudflare/mcp'`,
    auth === 'oauth' && `import { withAuth } from '@cloudflare/mcp/oauth'`,
    `import { describe, expect, it } from 'vitest'`,
    `import { ${auth === 'bearer' ? 'kApiToken, ' : ''}server } from '../src/server.ts'`,
    '',
    'interface Tool {',
    '  name: string',
    '  description?: string',
    '  annotations?: { readOnlyHint?: boolean }',
    '}',
    '',
    auth === 'none'
      ? '/** Sends the server one JSON-RPC request, and returns the result. */'
      : '/** Sends the server one JSON-RPC request as a signed-in user, and returns the result. */',
    'async function rpc<Result>(method: string, params: object = {}): Promise<Result> {',
    auth === 'bearer' && `  const context = createContext().set(kApiToken, 'test-token')`,
    auth === 'oauth' && [
      '  const context = withAuth(createContext(), {',
      `    auth: { scopes: [${(options.oauth?.scopes ?? []).map(quote).join(', ')}] },`,
      `    token: { accessToken: 'test-token' }`,
      '  })'
    ],
    `  const request = new Request('${ORIGIN}${MCP_PATH}', {`,
    `    method: 'POST',`,
    '    headers: {',
    `      'content-type': 'application/json',`,
    `      accept: 'application/json, text/event-stream',`,
    `      'mcp-protocol-version': '2025-06-18'`,
    '    },',
    `    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })`,
    '  })',
    `  const response = await server.fetch(request${auth === 'none' ? '' : ', { context }'})`,
    '  const { result } = (await response.json()) as { result: Result }',
    '  return result',
    '}',
    '',
    `describe('tools', () => {`,
    `  it('have what clients and models need to call them', async () => {`,
    `    const { tools } = await rpc<{ tools: Array<Tool> }>('tools/list')`,
    '    expect(tools.length).toBeGreaterThan(0)',
    '    for (const tool of tools) {',
    '      // MCP allows other names, but some model APIs refuse them.',
    '      expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/)',
    '      expect(tool.description, tool.name).toBeTruthy()',
    `      expect(tool.annotations?.readOnlyHint, tool.name).toBeTypeOf('boolean')`,
    '    }',
    '  })',
    '',
    `  it('greets by name', async () => {`,
    `    const params = { name: '${SAMPLE_TOOL}', arguments: { name: 'Ada' } }`,
    `    expect(await rpc('tools/call', params)).toMatchObject({`,
    `      content: [{ type: 'text', text: 'Hello, Ada!' }]`,
    '    })',
    '  })',
    '})'
  )
}
