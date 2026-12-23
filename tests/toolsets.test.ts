import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from './setup/msw'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { clearSpec, seedSpec } from './helpers/spec'
import { MCP_HOST, MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { MCP_APPS, mcpAppNamed } from '../src/mcp-apps/registry'
import {
  TOOLSET_IDS,
  TOOLSETS,
  filterToolsForToolsets,
  parseToolsetParam,
  toolsetIncludesTool
} from '../src/tools/toolsets'
import type { Tool } from '@modelcontextprotocol/server'

const ACCOUNT_ID = '00000000000000000000000000000001'
const TOKEN = 'acct-token-toolsets'

function mcpRequest(
  query: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Request {
  return new Request(`${MCP_URL}${query}`, {
    method: 'POST',
    headers: {
      Host: MCP_HOST,
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...body })
  })
}

async function listTools(query: string, params?: Record<string, unknown>) {
  const response = await exports.default.fetch(
    mcpRequest(query, { id: 1, method: 'tools/list', ...(params && { params }) })
  )
  const message = (await parseMcpResult(response)) as {
    result?: { tools: Array<{ name: string }> }
    error?: unknown
  }
  return { response, message }
}

async function callTool(query: string, name: string, args: Record<string, unknown> = {}) {
  const response = await exports.default.fetch(
    mcpRequest(query, {
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  )
  const message = (await parseMcpResult(response)) as {
    result?: {
      isError?: boolean
      content?: Array<{ type: string; text?: string }>
      _meta?: Record<string, unknown>
    }
  }
  return { response, message }
}

beforeEach(async () => {
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('parseToolsetParam', () => {
  it('returns undefined when no toolset query parameter is present', () => {
    expect(parseToolsetParam('https://mcp.cloudflare.com/mcp')).toEqual({
      ok: true,
      toolsets: undefined
    })
  })

  it('normalizes, deduplicates, and sorts comma-separated and repeated toolsets', () => {
    expect(parseToolsetParam('https://mcp.cloudflare.com/mcp?toolset=Workers, storage')).toEqual({
      ok: true,
      toolsets: ['storage', 'workers']
    })
    expect(
      parseToolsetParam('https://mcp.cloudflare.com/mcp?toolset=dns&toolset=pages,dns')
    ).toEqual({
      ok: true,
      toolsets: ['dns', 'pages']
    })
  })

  it('rejects empty values and unknown toolset names', () => {
    expect(parseToolsetParam('https://mcp.cloudflare.com/mcp?toolset=')).toEqual({
      ok: false,
      invalid: ['']
    })
    expect(parseToolsetParam('https://mcp.cloudflare.com/mcp?toolset=workers,bogus')).toEqual({
      ok: false,
      invalid: ['bogus']
    })
  })
})

describe('toolset catalog contract', () => {
  it('resolves every configured toolset cleanly against the live generated forge catalog', async () => {
    const allTools = JSON.parse(
      await env.FORGE_TOOLS.listJson({ outputSchema: false })
    ) as Array<Tool>
    const byName = new Set(allTools.map((tool) => tool.name))
    const appsByName = new Map(MCP_APPS.map((app) => [app.tool.name, app]))

    const maxToolsPerToolset = 100
    for (const id of TOOLSET_IDS) {
      const def = TOOLSETS[id]
      for (const exact of def.exact ?? []) {
        expect(
          byName.has(exact),
          `toolset "${id}" references missing exact tool "${exact}" (renamed or removed in generated catalog); update src/tools/toolsets.ts`
        ).toBe(true)
      }
      for (const prefix of def.prefixes ?? []) {
        expect(
          allTools.some((tool) => tool.name.startsWith(prefix)),
          `toolset "${id}" prefix "${prefix}" matched 0 tools in generated catalog; update src/tools/toolsets.ts`
        ).toBe(true)
      }
      for (const appName of def.apps ?? []) {
        const app = appsByName.get(appName)
        expect(app, `toolset "${id}" references unknown MCP App "${appName}"`).toBeDefined()
        for (const appTool of app?.appTools ?? []) {
          expect(
            toolsetIncludesTool([id], appTool.name),
            `toolset "${id}" includes app "${appName}" without its appTool "${appTool.name}"`
          ).toBe(true)
        }
      }

      const selected = filterToolsForToolsets(allTools, [id])
      expect(selected.length, `toolset "${id}" matched 0 tools`).toBeGreaterThan(0)
      expect(
        selected.length,
        `toolset "${id}" has ${selected.length} tools (+${selected.length - maxToolsPerToolset} over ${maxToolsPerToolset}-tool budget); tighten prefixes/exact list in src/tools/toolsets.ts`
      ).toBeLessThanOrEqual(maxToolsPerToolset)
    }

    for (const app of MCP_APPS) {
      expect(
        TOOLSET_IDS.some((id) => (TOOLSETS[id].apps ?? []).includes(app.tool.name)),
        `MCP App ${app.tool.name} is not assigned to any toolset`
      ).toBe(true)
    }
    expect(TOOLSETS.dns.apps).toContain('dns_records')
    expect(toolsetIncludesTool(['core'], 'workers_legacy_scripts_update')).toBe(false)
    expect(toolsetIncludesTool(['workers'], 'workers_legacy_scripts_update')).toBe(true)
  })
})

describe('toolsets over HTTP', () => {
  it('implies direct mode and filters tools/list to the requested toolset', async () => {
    const { response, message } = await listTools('?toolset=storage')

    expect(response.status).toBe(200)
    const names = new Set((message.result?.tools ?? []).map((tool) => tool.name))
    expect(names.has('docs')).toBe(true)
    expect(names.has('whoami')).toBe(true)
    expect(names.has('d1_studio')).toBe(true)
    expect(names.has('d1_query')).toBe(true)
    expect(names.has('kv_keys_get')).toBe(true)
    expect(names.has('r2_buckets_list')).toBe(true)
    expect(names.has('accounts_list')).toBe(true)
    expect(names.has('workers_diagram')).toBe(false)
    expect(names.has('dns_records_list')).toBe(false)
    expect(names.has('search')).toBe(false)
    expect(names.has('execute')).toBe(false)
  })

  it('matches the SDK response identically on the cached tools/list fast path', async () => {
    const fast = await listTools('?toolset=pages,storage')
    const sdk = await listTools('?toolset=storage&toolset=pages', { cursor: 'all' })

    expect(fast.response.status).toBe(200)
    expect(fast.message).toEqual(sdk.message)
    const names = new Set((fast.message.result?.tools ?? []).map((tool) => tool.name))
    expect(names.has('pages_list')).toBe(true)
    expect(names.has('d1_query')).toBe(true)
    expect(names.has('dns_records_list')).toBe(false)
  })

  it('executes tools inside the active toolset and refuses tools outside it', async () => {
    server.use(
      http.get(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database`, () =>
        HttpResponse.json({ success: true, errors: [], messages: [], result: [] })
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    const allowed = await callTool('?toolset=storage', 'd1_list')
    expect(allowed.response.status).toBe(200)
    expect(allowed.message.result?.isError).not.toBe(true)

    const refusedTool = await callTool('?toolset=storage', 'dns_records_list', {
      path: { zone_id: 'zone-1' }
    })
    expect(refusedTool.response.status).toBe(200)
    expect(refusedTool.message.result?.isError).toBe(true)
    expect(refusedTool.message.result?.content?.[0]?.text).toContain(
      'not available in toolset "storage"'
    )

    const refusedApp = await callTool('?toolset=storage', 'workers_diagram', {})
    expect(refusedApp.response.status).toBe(200)
    expect(refusedApp.message.result?.isError).toBe(true)
    expect(refusedApp.message.result?.content?.[0]?.text).toContain(
      'not available in toolset "storage"'
    )

    const toolCallPoints = writeSpy.mock.calls
      .map((call) => call[0])
      .filter((point) => point?.indexes?.[0] === 'tool_call')
    const refusedToolMetric = toolCallPoints.find(
      (point) => point?.blobs?.[3] === 'dns_records_list'
    )
    const refusedAppMetric = toolCallPoints.find((point) => point?.blobs?.[3] === 'workers_diagram')
    expect(refusedToolMetric?.blobs?.[10]).toBe('unknown_tool')
    expect(refusedAppMetric?.blobs?.[10]).toBe('unknown_tool')
  })

  it('filters App ui:// resources in resources/list by toolset while keeping resources/read working', async () => {
    const dnsApp = mcpAppNamed('dns_records')!
    const d1App = mcpAppNamed('d1_studio')!

    const pagesListResponse = await exports.default.fetch(
      modernMcpRequest(
        TOKEN,
        'resources/list',
        {},
        { id: 10, url: `${MCP_URL}?toolset=pages`, mcpApps: true }
      )
    )
    expect(pagesListResponse.status).toBe(200)
    const pagesList = (await parseMcpResult(pagesListResponse)) as {
      result?: { resources: Array<{ uri: string }> }
    }
    const pagesUiUris = (pagesList.result?.resources ?? [])
      .map((resource) => resource.uri)
      .filter((uri) => uri.startsWith('ui://'))
    expect(pagesUiUris).toEqual([])

    const dnsListResponse = await exports.default.fetch(
      modernMcpRequest(
        TOKEN,
        'resources/list',
        {},
        { id: 11, url: `${MCP_URL}?toolset=dns`, mcpApps: true }
      )
    )
    expect(dnsListResponse.status).toBe(200)
    const dnsList = (await parseMcpResult(dnsListResponse)) as {
      result?: { resources: Array<{ uri: string }> }
    }
    const dnsUiUris = (dnsList.result?.resources ?? [])
      .map((resource) => resource.uri)
      .filter((uri) => uri.startsWith('ui://'))
    expect(dnsUiUris).toEqual([dnsApp.resource.descriptor.uri])

    const readResponse = await exports.default.fetch(
      modernMcpRequest(
        TOKEN,
        'resources/read',
        { uri: d1App.resource.descriptor.uri },
        { id: 12, url: `${MCP_URL}?toolset=pages`, mcpApps: true }
      )
    )
    expect(readResponse.status).toBe(200)
    const readResult = (await parseMcpResult(readResponse)) as {
      result?: { contents: Array<{ uri: string; mimeType?: string; text?: string }> }
    }
    expect(readResult.result?.contents?.[0]?.uri).toBe(d1App.resource.descriptor.uri)
    expect(readResult.result?.contents?.[0]?.text).toMatch(/<!doctype html>/i)
  })

  it('returns 400 for unknown toolsets and invalid codemode combinations', async () => {
    const unknown = await exports.default.fetch(
      mcpRequest('?toolset=not-a-toolset', { id: 1, method: 'tools/list' })
    )
    expect(unknown.status).toBe(400)
    const unknownBody = (await unknown.json()) as { error: string }
    expect(unknownBody.error).toContain('not-a-toolset')
    expect(unknownBody.error).toContain('core')

    const conflict = await exports.default.fetch(
      mcpRequest('?toolset=storage&codemode=true', { id: 1, method: 'tools/list' })
    )
    expect(conflict.status).toBe(400)
    const conflictBody = (await conflict.json()) as { error: string }
    expect(conflictBody.error).toContain('codemode=true')
  })
})
