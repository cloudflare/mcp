import type { Project } from '../project.js'
import { MCP_PATH } from '../versions.js'
import { lines, quote } from './text.js'

/** `test/index.test.ts`: the Worker, called in the Workers runtime. */
export function renderTest({ options }: Project): string {
  const { auth, name } = options
  const origin = 'https://example.com'
  return lines(
    `import { exports } from 'cloudflare:workers'`,
    `import { describe, expect, it } from 'vitest'`,
    '',
    `const MCP_URL = '${origin}${MCP_PATH}'`,
    auth === 'bearer' && `const TOKEN = 'test-token'`,
    '',
    '/** Sends one JSON-RPC request to the MCP endpoint and returns its response. */',
    'function rpc(method: string, params: object = {}, headers: Record<string, string> = {}) {',
    '  return exports.default.fetch(MCP_URL, {',
    `    method: 'POST',`,
    '    headers: {',
    `      'content-type': 'application/json',`,
    `      accept: 'application/json, text/event-stream',`,
    `      'mcp-protocol-version': '2025-06-18',`,
    auth === 'bearer' && '      authorization: `Bearer ${TOKEN}`,',
    '      ...headers',
    '    },',
    `    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })`,
    '  })',
    '}',
    '',
    `describe('MCP server', () => {`,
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
          `      '${origin}/.well-known/oauth-protected-resource${MCP_PATH}'`,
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
          '  })',
          '',
          `  it('lists its tools', async () => {`,
          `    const response = await rpc('tools/list')`,
          '    const body = (await response.json()) as { result: { tools: Array<{ name: string }> } }',
          "    expect(body.result.tools.map((tool) => tool.name)).toContain('hello')",
          '  })',
          '',
          `  it('calls a tool', async () => {`,
          `    const response = await rpc('tools/call', { name: 'hello', arguments: { name: 'Ada' } })`,
          '    expect(await response.json()).toMatchObject({',
          `      result: { content: [{ type: 'text', text: 'Hello, Ada!' }] }`,
          '    })',
          '  })'
        ],
    '})'
  )
}
