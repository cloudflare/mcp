import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_BASE, mockIdentityProbe } from '../helpers/cloudflare-api'
import { clearKv } from '../helpers/kv'
import { clearSpec, seedSpec } from '../helpers/spec'
import {
  MCP_URL,
  mcpToolCallRequest,
  mcpToolListRequest,
  modernMcpRequest,
  parseMcpResult
} from '../helpers/mcp'
import { server } from '../setup/msw'

const TOKEN = 'acct-token-diagram'
const ACCOUNT_ID = '00000000000000000000000000000001'
const DIRECT_URL = `${MCP_URL}?codemode=false`

beforeEach(async () => {
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Diagram tests' }] })
})

afterEach(async () => {
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

it('publishes identical widget metadata in both modes and protocol envelopes', async () => {
  const definitions = []
  for (const url of [DIRECT_URL, MCP_URL]) {
    for (const modern of [false, true]) {
      const request = modern
        ? modernMcpRequest(TOKEN, 'tools/list', {}, { url })
        : new Request(url, mcpToolListRequest(TOKEN))
      const body = await parseMcpResult(await exports.default.fetch(request))
      definitions.push(body.result?.tools?.find((tool) => tool.name === 'workers_diagram'))
    }
  }
  expect(definitions[0]).toBeDefined()
  for (const definition of definitions) expect(definition).toEqual(definitions[0])
})

describe.each([DIRECT_URL, MCP_URL])('Worker diagram integration at %s', (url) => {
  it('publishes the same strict diagram contract through legacy, SDK and modern discovery', async () => {
    const requests = [
      new Request(url, mcpToolListRequest(TOKEN)),
      new Request(url, {
        method: 'POST',
        headers: mcpToolListRequest(TOKEN).headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { cursor: 'all' }
        })
      }),
      modernMcpRequest(TOKEN, 'tools/list', {}, { url }),
      modernMcpRequest(
        TOKEN,
        'tools/list',
        {},
        {
          url: `${url}${url.includes('?') ? '&' : '?'}experimentalOutputSchema=true`
        }
      )
    ]
    let firstDiagram: unknown
    for (const request of requests) {
      const body = await parseMcpResult(await exports.default.fetch(request))
      const diagram = body.result?.tools?.find((tool) => tool.name === 'workers_diagram')
      expect(diagram).toBeDefined()
      if (firstDiagram === undefined) firstDiagram = diagram
      else expect(diagram).toEqual(firstDiagram)
      expect(
        body.result?.tools?.slice(0, url === DIRECT_URL ? 3 : 5).map((tool) => tool.name)
      ).toEqual(
        url === DIRECT_URL
          ? ['docs', 'whoami', 'workers_diagram']
          : ['docs', 'search', 'execute', 'whoami', 'workers_diagram']
      )
      expect(body.result?.tools?.find((tool) => tool.name === 'workers_diagram')).toMatchObject({
        name: 'workers_diagram',
        inputSchema: {
          type: 'object',
          properties: {
            account_id: { type: 'string', pattern: '^[a-fA-F0-9]{32}$' },
            script_name: { type: 'string', minLength: 1, maxLength: 256 }
          },
          required: ['script_name'],
          additionalProperties: false
        },
        outputSchema: {
          type: 'object',
          properties: {
            version: { const: 1 },
            relationships: { type: 'array', maxItems: 200 },
            coverage: { type: 'object', additionalProperties: false }
          },
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        },
        _meta: {
          ui: { resourceUri: 'ui://cloudflare/worker-diagram.html' },
          'ui/resourceUri': 'ui://cloudflare/worker-diagram.html'
        }
      })
    }
  })

  it('returns a safe root failure without a fabricated graph', async () => {
    await exports.default.fetch(new Request(url, mcpToolListRequest(TOKEN)))
    const requests: string[] = []
    server.use(
      http.all(`${API_BASE}/*`, ({ request }) => {
        requests.push(request.url)
        return HttpResponse.json({ error: 'Unexpected collection request' }, { status: 500 })
      })
    )

    for (const modern of [false, true]) {
      const params = {
        name: 'workers_diagram',
        arguments: { account_id: ACCOUNT_ID, script_name: 'diagram-target' }
      }
      const request = modern
        ? modernMcpRequest(TOKEN, 'tools/call', params, { url })
        : new Request(url, mcpToolCallRequest(TOKEN, params.name, params.arguments))
      const body = await parseMcpResult(await exports.default.fetch(request))
      expect(body.result).toMatchObject({
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Worker diagram unavailable. Verify the account and Worker and their read permissions.'
          }
        ]
      })
      expect(body.result).not.toHaveProperty('structuredContent')
    }
    expect(requests).toEqual([
      `${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts/diagram-target/settings`,
      `${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts/diagram-target/settings`
    ])
  })

  it.each([
    {},
    { account_id: ACCOUNT_ID },
    { account_id: 'not-an-account', script_name: 'worker' },
    { account_id: ACCOUNT_ID, script_name: '' },
    { account_id: ACCOUNT_ID, script_name: '   ' },
    { account_id: ACCOUNT_ID, script_name: 42 },
    { account_id: ACCOUNT_ID, script_name: 'worker', url: 'https://example.com' }
  ])('rejects malformed arguments %j', async (args) => {
    const body = await parseMcpResult(
      await exports.default.fetch(
        new Request(url, mcpToolCallRequest(TOKEN, 'workers_diagram', args))
      )
    )
    expect(body.result?.isError).toBe(true)
    expect(body.result?.content?.[0]?.text).toMatch(/Invalid (arguments|input).*workers_diagram/i)
    expect(body.result).not.toHaveProperty('structuredContent')
  })

  it('adds only the diagram to Code Mode', async () => {
    const body = await parseMcpResult(await exports.default.fetch(mcpToolListRequest(TOKEN)))
    expect(body.result?.tools?.map((tool) => tool.name)).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      'workers_diagram'
    ])
  })
})
