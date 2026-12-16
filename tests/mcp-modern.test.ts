import { env, exports } from 'cloudflare:workers'
import { SERVER_INFO_META_KEY } from '@modelcontextprotocol/server'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  API_BASE,
  cfAccountsSuccess,
  cfError,
  cfSuccess,
  mockIdentityProbe
} from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import {
  MCP_HOST,
  MCP_URL,
  mcpToolListRequest,
  modernMcpRequest,
  parseMcpResult
} from './helpers/mcp'
import { CODE_MODE_INSTRUCTIONS, DIRECT_TOOLS_INSTRUCTIONS, SERVER_SCOPE } from '../src/constants'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'
import { MCP_APP_TOOLS } from '../src/mcp-apps/registry'

const API_TOKEN = 'modern-mcp-token'
const ACCOUNT_ID = '00000000000000000000000000000001'

const SPEC_PATHS = {
  '/accounts/{account_id}/workers/scripts': {
    get: {
      summary: 'List Workers',
      tags: ['Workers'],
      parameters: [{ name: 'account_id', in: 'path', required: true }],
      responses: {}
    }
  }
}

/** A 2025-era `initialize` request, which the SDK answers on its stateless compatibility path. */
function legacyInitializeRequest(url = MCP_URL): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Host: MCP_HOST,
      Authorization: `Bearer ${API_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'cloudflare-mcp-tests', version: '1.0.0' }
      }
    })
  })
}

beforeEach(async () => {
  await seedSpec(SPEC_PATHS)
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Modern MCP' }] })
})

afterEach(async () => {
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

describe('MCP 2026-07-28 stateless handler', () => {
  it('serves server/discover without creating a protocol session', async () => {
    const response = await exports.default.fetch(modernMcpRequest(API_TOKEN, 'server/discover'))
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('mcp-session-id')).toBeNull()
    expect(body).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        _meta: {
          [SERVER_INFO_META_KEY]: { name: 'cloudflare-api', version: '0.1.0' }
        }
      }
    })
    expect(body.result).not.toHaveProperty('serverInfo')
  })

  it.each([
    ['Code Mode', MCP_URL],
    ['non-Code-Mode', `${MCP_URL}?codemode=false`]
  ])('advertises no tool list change notifications in %s', async (_mode, url) => {
    const response = await exports.default.fetch(
      modernMcpRequest(API_TOKEN, 'server/discover', {}, { url })
    )
    const body = (await parseMcpResult(response)) as {
      result?: { capabilities?: { tools?: { listChanged?: boolean } } }
    }

    expect(response.status).toBe(200)
    expect(body.result?.capabilities?.tools).toBeDefined()
    expect(body.result?.capabilities?.tools?.listChanged).not.toBe(true)
  })

  // Hosts that defer tools (Codex) describe the server by its instructions, from server/discover
  // on 2026-07-28 and initialize on 2025-era connections, so both carry the mode's wording.
  describe('server instructions', () => {
    const modes = [
      {
        mode: 'Code Mode',
        url: MCP_URL,
        instructions: CODE_MODE_INSTRUCTIONS,
        tools: /`search`.*`execute`/
      },
      {
        mode: 'non-Code-Mode',
        url: `${MCP_URL}?codemode=false`,
        instructions: DIRECT_TOOLS_INSTRUCTIONS,
        tools: /one tool per API operation/i
      }
    ]

    it.each(modes)('are in the server/discover result in $mode', async ({ url, instructions }) => {
      const response = await exports.default.fetch(
        modernMcpRequest(API_TOKEN, 'server/discover', {}, { url })
      )
      const body = (await parseMcpResult(response)) as { result?: { instructions?: string } }

      expect(response.status).toBe(200)
      expect(body.result?.instructions).toBe(instructions)
    })

    it.each(modes)('are in the 2025 initialize result in $mode', async ({ url, instructions }) => {
      const response = await exports.default.fetch(legacyInitializeRequest(url))
      const body = (await parseMcpResult(response)) as { result?: { instructions?: string } }

      expect(response.status).toBe(200)
      expect(body.result?.instructions).toBe(instructions)
    })

    it.each(modes)(
      'describe Cloudflare resources and only the $mode tools',
      ({ instructions, tools }) => {
        expect(instructions).toMatch(/Cloudflare resources/)
        expect(instructions).toMatch(tools)
        expect(instructions).toContain('`docs` searches the documentation.')
        expect(instructions).not.toMatch(/\bUse `docs`|\blook here\b/)
        expect(instructions).not.toMatch(/\bapps?\b/i)
        expect(instructions.length).toBeLessThanOrEqual(500)
        // A `missing` refusal tells the agent to reconnect, so the instructions must not
        // discourage it.
        expect(instructions).toContain(
          'A refused call explains why and names the scope or permission to grant.'
        )
        expect(instructions).not.toMatch(/reconnect/i)
      }
    )

    // Codex shows the model only about the first 250 characters of the description.
    it.each(modes)(
      'say in the first 200 characters that this is what is deployed in $mode',
      ({ instructions }) => {
        // The routing lead opens the string and ends within 200 characters; how the tools work
        // only follows it.
        expect(instructions.startsWith(SERVER_SCOPE)).toBe(true)
        expect(SERVER_SCOPE.length).toBeLessThanOrEqual(200)
        expect(SERVER_SCOPE).toMatch(/deployed Cloudflare resources/)
        expect(SERVER_SCOPE).toMatch(/what is deployed, how it's set up and what it's connected to/)
        // Local files stay in play: the Worker's repo shows what's intended.
        expect(SERVER_SCOPE).toMatch(/Local files show what's intended/)
        expect(SERVER_SCOPE).not.toMatch(/not in local files/)
        // C-26: ChatGPT flags instructions to the model as suspicious, so the lead states facts.
        expect(SERVER_SCOPE).not.toMatch(/\blook here\b|\buse\b/i)
        expect(SERVER_SCOPE).not.toMatch(/`search`|`execute`|`docs`|one tool per API operation/i)
      }
    )

    it('name neither mode in the other', () => {
      expect(CODE_MODE_INSTRUCTIONS).not.toMatch(/one tool per API operation/i)
      expect(DIRECT_TOOLS_INSTRUCTIONS).not.toMatch(/`search`|`execute`/)
    })
  })

  it('advertises no tool list change notifications to 2025 clients', async () => {
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          Host: MCP_HOST,
          Authorization: `Bearer ${API_TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'cloudflare-mcp-tests', version: '1.0.0' }
          }
        })
      })
    )
    const body = (await parseMcpResult(response)) as {
      result?: { capabilities?: { tools?: { listChanged?: boolean } } }
    }

    expect(response.status).toBe(200)
    expect(body.result?.capabilities?.tools).toBeDefined()
    expect(body.result?.capabilities?.tools?.listChanged).not.toBe(true)
  })

  // The server declares no list-changed or subscribe capability, so the SDK honours none of
  // these and ends the stream itself (SDK 2.2+). An open stream would hang the read below.
  it.each([
    { toolsListChanged: true },
    { promptsListChanged: true },
    { resourcesListChanged: true },
    { resourceSubscriptions: ['file:///a'] },
    {}
  ])('acknowledges an empty subscription for %j and ends it gracefully', async (notifications) => {
    const response = await exports.default.fetch(
      modernMcpRequest(API_TOKEN, 'subscriptions/listen', { notifications }, { id: 7 })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')

    // The stream must end on its own; an open stream would hang this read.
    const frames = (await response.text())
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice('data:'.length).trim()))

    expect(frames).toHaveLength(2)
    expect(frames[0]).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: {
        notifications: {},
        _meta: { 'io.modelcontextprotocol/subscriptionId': 7 }
      }
    })
    expect(frames[1]).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      result: {
        resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/subscriptionId': 7 }
      }
    })
    expect(frames[1]).not.toHaveProperty('error')
  })

  it('serves modern tools/list with a complete result', async () => {
    const response = await exports.default.fetch(modernMcpRequest(API_TOKEN, 'tools/list'))
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(body.result?.resultType).toBe('complete')
    expect(body.result?.tools?.map((tool) => tool.name)).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      ...MCP_APP_TOOLS.map((tool) => tool.name)
    ])
  })

  it.each([
    { method: 'tools/list', url: MCP_URL },
    { method: 'tools/list', url: `${MCP_URL}?codemode=false` },
    { method: 'server/discover', url: MCP_URL },
    { method: 'server/discover', url: `${MCP_URL}?codemode=false` }
  ])('lets one client reuse $method for five minutes ($url)', async ({ method, url }) => {
    const response = await exports.default.fetch(modernMcpRequest(API_TOKEN, method, {}, { url }))
    const body = (await response.json()) as { result?: Record<string, unknown> }

    expect(body.result).toMatchObject({ ttlMs: 300_000, cacheScope: 'private' })
  })

  it('sends no cache fields to a 2025-era tools/list', async () => {
    const response = await exports.default.fetch(mcpToolListRequest(API_TOKEN))
    const body = (await response.json()) as { result?: Record<string, unknown> }

    expect(body.result).toHaveProperty('tools')
    expect(body.result).not.toHaveProperty('ttlMs')
    expect(body.result).not.toHaveProperty('cacheScope')
  })

  it('serves a modern Code Mode tools/call', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/tokens/verify`, () =>
        HttpResponse.json(cfSuccess({ id: 'token-1', status: 'active' }))
      )
    )
    const code = `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/tokens/verify" })`

    const response = await exports.default.fetch(
      modernMcpRequest(API_TOKEN, 'tools/call', {
        name: 'execute',
        arguments: { code }
      })
    )
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(body.result?.resultType).toBe('complete')
    expect(body.result?.isError).toBeFalsy()
    expect(body.result?.content?.[0]?.text).toContain('"status": "active"')
  })

  it('serves a modern non-Code-Mode tools/call', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'worker-a' }]))
      )
    )

    const response = await exports.default.fetch(
      modernMcpRequest(
        API_TOKEN,
        'tools/call',
        {
          name: 'workers_legacy_scripts_list',
          arguments: {}
        },
        { url: `${MCP_URL}?codemode=false` }
      )
    )
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(body.result?.resultType).toBe('complete')
    expect(body.result?.isError).toBeFalsy()
    expect(body.result?.content?.[0]?.text).toContain('worker-a')
  })

  it('isolates authenticated props across concurrent requests', async () => {
    const firstAccount = '00000000000000000000000000000002'
    const secondAccount = '00000000000000000000000000000003'
    server.use(
      http.get(`${API_BASE}/user`, () => HttpResponse.json(cfError([], null))),
      http.get(`${API_BASE}/accounts`, ({ request }) => {
        const account =
          request.headers.get('Authorization') === 'Bearer token-a'
            ? { id: firstAccount, name: 'First' }
            : { id: secondAccount, name: 'Second' }
        return HttpResponse.json(cfAccountsSuccess([account]))
      }),
      http.get(`${API_BASE}/accounts/${firstAccount}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'first-worker' }]))
      ),
      http.get(`${API_BASE}/accounts/${secondAccount}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'second-worker' }]))
      )
    )
    const request = (token: string, id: number) =>
      modernMcpRequest(
        token,
        'tools/call',
        { name: 'workers_legacy_scripts_list', arguments: {} },
        { id, url: `${MCP_URL}?codemode=false` }
      )

    const [firstResponse, secondResponse] = await Promise.all([
      exports.default.fetch(request('token-a', 1)),
      exports.default.fetch(request('token-b', 2))
    ])
    const [first, second] = await Promise.all([
      parseMcpResult(firstResponse),
      parseMcpResult(secondResponse)
    ])

    expect(first.result?.content?.[0]?.text).toContain('first-worker')
    expect(first.result?.content?.[0]?.text).not.toContain('second-worker')
    expect(second.result?.content?.[0]?.text).toContain('second-worker')
    expect(second.result?.content?.[0]?.text).not.toContain('first-worker')
  })

  it('isolates concurrent factories with different requested tool surfaces', async () => {
    const [codemodeResponse, endpointResponse] = await Promise.all([
      exports.default.fetch(modernMcpRequest(API_TOKEN, 'tools/list', {}, { id: 1 })),
      exports.default.fetch(
        modernMcpRequest(
          API_TOKEN,
          'tools/list',
          {},
          {
            id: 2,
            url: `${MCP_URL}?codemode=false`
          }
        )
      )
    ])
    const [codemode, endpoints] = await Promise.all([
      parseMcpResult(codemodeResponse),
      parseMcpResult(endpointResponse)
    ])

    expect(codemodeResponse.status).toBe(200)
    expect(endpointResponse.status).toBe(200)
    expect(codemode.result?.tools?.map((tool) => tool.name)).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      ...MCP_APP_TOOLS.map((tool) => tool.name)
    ])
    const direct = endpoints.result?.tools?.map((tool) => tool.name) ?? []
    expect(direct.slice(0, 2 + MCP_APP_TOOLS.length)).toEqual([
      'docs',
      'whoami',
      ...MCP_APP_TOOLS.map((tool) => tool.name)
    ])
    expect(direct).toContain('workers_legacy_scripts_list')
    expect(codemodeResponse.headers.get('mcp-session-id')).toBeNull()
    expect(endpointResponse.headers.get('mcp-session-id')).toBeNull()
  })

  it('rejects a mismatched modern method header', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(
        API_TOKEN,
        'tools/list',
        {},
        {
          headers: { 'Mcp-Method': 'tools/call' }
        }
      )
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringContaining('Mcp-Method') },
      id: 1,
      jsonrpc: '2.0'
    })
  })

  it('serves 2025-era requests statelessly, as one JSON response', async () => {
    const response = await exports.default.fetch(mcpToolListRequest(API_TOKEN))
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('mcp-session-id')).toBeNull()
    expect(body.result?.tools?.map((tool) => tool.name)).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      ...MCP_APP_TOOLS.map((tool) => tool.name)
    ])
  })

  it.each(['GET', 'DELETE'])('rejects session-only %s requests', async (method) => {
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method,
        headers: {
          Host: MCP_HOST,
          Authorization: `Bearer ${API_TOKEN}`,
          Accept: 'application/json, text/event-stream'
        }
      })
    )

    expect(response.status).toBe(405)
    expect(await response.json()).toMatchObject({
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
      jsonrpc: '2.0'
    })
  })

  it('keeps session-only methods behind bearer authentication', async () => {
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'GET',
        headers: { Host: MCP_HOST, Accept: 'application/json, text/event-stream' }
      })
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toMatch(
      /^Bearer .*resource_metadata="https:\/\/mcp\.cloudflare\.com\/\.well-known\/oauth-protected-resource\/mcp"/
    )
    expect(await response.text()).toBe('')
  })
})

describe('tool result truncation', () => {
  // ~94K characters as pretty JSON, well past the ~24K-character cap.
  const ROWS = Array.from({ length: 2_000 }, (_, i) => ({ id: `worker-${i}`, i }))
  const ROWS_CODE = `async () => Array.from({ length: 2000 }, (_, i) => ({ id: "worker-" + i, i }))`

  async function callToolText(
    name: string,
    args: Record<string, unknown>,
    url = MCP_URL
  ): Promise<string> {
    const response = await exports.default.fetch(
      modernMcpRequest(API_TOKEN, 'tools/call', { name, arguments: args }, { url })
    )
    const body = await parseMcpResult(response)
    expect(body.result?.isError).toBeFalsy()
    return body.result?.content?.[0]?.text ?? ''
  }

  it('truncates an oversized result to valid JSON by default', async () => {
    const text = await callToolText('execute', { code: ROWS_CODE })
    const rows = JSON.parse(text)

    expect(text.length).toBeLessThanOrEqual(24_000)
    expect(rows.at(-1)).toMatch(/^--- TRUNCATED --- [\d,]+ more items$/)
    expect(rows.slice(0, -1)).toEqual(ROWS.slice(0, rows.length - 1))
  })

  it('truncates an oversized direct tool response with ?codemode=false&truncateToolResult=true', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess(ROWS))
      )
    )

    const text = await callToolText(
      'workers_legacy_scripts_list',
      {},
      `${MCP_URL}?codemode=false&truncateToolResult=true`
    )
    const body = JSON.parse(text)

    expect(text.length).toBeLessThanOrEqual(24_000)
    expect(body.success).toBe(true)
    expect(body.result.at(-1)).toMatch(/^--- TRUNCATED --- [\d,]+ more items$/)
  })

  it('returns the whole execute result with ?truncateToolResult=false', async () => {
    const text = await callToolText(
      'execute',
      { code: ROWS_CODE },
      `${MCP_URL}?truncateToolResult=false`
    )

    expect(JSON.parse(text)).toEqual(ROWS)
  })

  it('returns the whole search result with ?truncateToolResult=false', async () => {
    const text = await callToolText(
      'search',
      { code: ROWS_CODE },
      `${MCP_URL}?truncateToolResult=false`
    )

    expect(JSON.parse(text)).toEqual(ROWS)
  })

  it('returns the whole execute result with truncate: false', async () => {
    const text = await callToolText('execute', { code: ROWS_CODE, truncate: false })

    expect(JSON.parse(text)).toEqual(ROWS)
  })

  it('returns the whole search result with truncate: false', async () => {
    const text = await callToolText('search', { code: ROWS_CODE, truncate: false })

    expect(JSON.parse(text)).toEqual(ROWS)
  })

  it('lets truncate: true override ?truncateToolResult=false', async () => {
    const execute = await callToolText(
      'execute',
      { code: ROWS_CODE, truncate: true },
      `${MCP_URL}?truncateToolResult=false`
    )
    const search = await callToolText(
      'search',
      { code: ROWS_CODE, truncate: true },
      `${MCP_URL}?truncateToolResult=false`
    )

    expect(execute.length).toBeLessThanOrEqual(24_000)
    expect(execute).toContain('--- TRUNCATED ---')
    expect(search.length).toBeLessThanOrEqual(24_000)
    expect(search).toContain('--- TRUNCATED ---')
  })

  it('offers the truncate argument on search and execute', async () => {
    const response = await exports.default.fetch(modernMcpRequest(API_TOKEN, 'tools/list', {}))
    const { result } = await parseMcpResult(response)

    for (const name of ['search', 'execute']) {
      expect(result?.tools?.find((tool) => tool.name === name)).toMatchObject({
        inputSchema: { properties: { truncate: { type: 'boolean' } } }
      })
    }
  })

  it('returns the whole direct tool response by default with ?codemode=false', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess(ROWS))
      )
    )

    const text = await callToolText('workers_legacy_scripts_list', {}, `${MCP_URL}?codemode=false`)

    expect(JSON.parse(text)).toEqual(cfSuccess(ROWS))
  })

  it('keeps truncating for any value other than false', async () => {
    const text = await callToolText(
      'execute',
      { code: ROWS_CODE },
      `${MCP_URL}?truncateToolResult=0`
    )

    expect(text).toContain('--- TRUNCATED ---')
  })

  it('returns text for code that returns nothing', async () => {
    const text = await callToolText('execute', { code: 'async () => {}' })

    expect(text).toBe('undefined')
  })
})

describe('MCP deployment boundary', () => {
  it('does not treat longer path prefixes as the MCP endpoint', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(API_TOKEN, 'server/discover', {}, { url: `${MCP_URL}/other` })
    )

    expect(response.status).toBe(404)
  })

  it('allows the production Host and same-host browser Origin', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(API_TOKEN, 'server/discover', {}, { origin: `https://${MCP_HOST}` })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe(`https://${MCP_HOST}`)
    expect(response.headers.get('vary')).toContain('Origin')
  })

  it('rejects an unlisted browser Origin before probing the bearer token', async () => {
    let identityProbeCalls = 0
    server.use(
      http.get(`${API_BASE}/user`, () => {
        identityProbeCalls++
        return HttpResponse.json(cfSuccess(null))
      }),
      http.get(`${API_BASE}/accounts`, () => {
        identityProbeCalls++
        return HttpResponse.json(cfSuccess([]))
      })
    )

    const response = await exports.default.fetch(
      modernMcpRequest(
        API_TOKEN,
        'server/discover',
        {},
        {
          origin: 'https://attacker.example'
        }
      )
    )

    expect(response.status).toBe(403)
    expect(identityProbeCalls).toBe(0)
  })

  it('does not derive trust from an attacker-controlled matching Host and Origin', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(
        API_TOKEN,
        'server/discover',
        {},
        {
          url: 'https://attacker.example/mcp',
          host: 'attacker.example',
          origin: 'https://attacker.example'
        }
      )
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringContaining('Invalid Host') }
    })
  })

  it('serves modern CORS preflight headers without authentication', async () => {
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'OPTIONS',
        headers: {
          Host: MCP_HOST,
          Origin: `https://${MCP_HOST}`,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers':
            'authorization, content-type, mcp-method, mcp-name, mcp-param-account-id'
        }
      })
    )

    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe(`https://${MCP_HOST}`)
    expect(response.headers.get('access-control-allow-headers')).toBe(
      'authorization, content-type, mcp-method, mcp-name, mcp-param-account-id'
    )
  })
})
