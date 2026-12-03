import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_HOST, MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'

/**
 * Once the spec pin moves, forge generates `feedback_reports_get` and
 * `feedback_reports_delete`, the names of our own feedback tools. A direct-mode
 * listing must name each once, and it must be ours: MCP forbids duplicate tool
 * names, and a call by that name never reaches forge.
 */

const URL_DIRECT = `${MCP_URL}?codemode=false`
const TOKEN = 'cfat_feedback_forge_collision'
const ACCOUNT_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const FEEDBACK_URL = 'https://feedback.example.com/v1/feedback'

const FORGE_VERSIONS = ['feedback_reports_get', 'feedback_reports_delete'].map((name) => ({
  name,
  description: 'the tool forge generated',
  inputSchema: { type: 'object', properties: { body: { type: 'object' } } }
}))

interface Listed {
  name: string
  inputSchema: { properties?: Record<string, unknown> }
}

const realForgeTools = env.FORGE_TOOLS
const planned: string[] = []

/** The forge tools service, listing the generated feedback tools too. */
function forgeWithFeedbackTools(): typeof env.FORGE_TOOLS {
  return Object.assign(Object.create(realForgeTools), {
    async listJson(options?: { outputSchema?: boolean }) {
      const tools = JSON.parse(await realForgeTools.listJson(options))
      return JSON.stringify([...tools, ...FORGE_VERSIONS])
    },
    async plan(name: string, ...rest: unknown[]) {
      planned.push(name)
      return (realForgeTools.plan as (...args: unknown[]) => unknown)(name, ...rest)
    }
  })
}

async function listedTools(request: Request): Promise<Listed[]> {
  const listed = await parseMcpResult(await exports.default.fetch(request))
  return (listed.result?.tools ?? []) as unknown as Listed[]
}

function legacyListRequest(params?: Record<string, unknown>): Request {
  return new Request(URL_DIRECT, {
    method: 'POST',
    headers: {
      Host: MCP_HOST,
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params })
  })
}

const LISTINGS = [
  ['the cached fast path', () => legacyListRequest()],
  ['the SDK, 2025 request with a cursor', () => legacyListRequest({ cursor: 'all' })],
  [
    'the SDK, 2026-07-28 request',
    () => modernMcpRequest(TOKEN, 'tools/list', {}, { url: URL_DIRECT })
  ]
] as const

beforeEach(async () => {
  Object.assign(env, { FEEDBACK_URL, FORGE_TOOLS: forgeWithFeedbackTools() })
  planned.length = 0
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
})

afterEach(async () => {
  Object.assign(env, { FEEDBACK_URL: undefined, FORGE_TOOLS: realForgeTools })
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

describe.each(LISTINGS)('direct mode tools/list through %s', (_path, request) => {
  it('lists each feedback tool name once, and it is ours', async () => {
    const tools = await listedTools(request())

    for (const [name, argument] of [
      ['feedback_reports_get', 'report_secrets'],
      ['feedback_reports_delete', 'report_secret']
    ]) {
      const named = tools.filter((tool) => tool.name === name)
      expect(named).toHaveLength(1)
      expect(named[0]?.inputSchema.properties).toHaveProperty(argument)
    }
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length)
    expect(tools.map((tool) => tool.name)).toContain('feedback_send')
  })
})

describe('direct mode tools/call', () => {
  it('never sends a feedback tool name to forge when our tool is not configured', async () => {
    Object.assign(env, { FEEDBACK_URL: undefined })

    const tools = await listedTools(legacyListRequest())
    const called = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          TOKEN,
          'tools/call',
          { name: 'feedback_reports_get', arguments: {} },
          { url: URL_DIRECT }
        )
      )
    )

    expect(tools.map((tool) => tool.name)).not.toContain('feedback_reports_get')
    expect(called.result?.isError).toBe(true)
    expect(JSON.stringify(called)).toMatch(/not found/i)
    expect(planned).not.toContain('feedback_reports_get')
  })
})
