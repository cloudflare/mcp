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
import { CLOUDFLARE_ICONS } from '../../src/constants'
import { MCP_APP_TOOLS } from '../../src/mcp-apps/registry'
import {
  DIAGRAM_RESOURCE_URI,
  DIAGRAM_TOOL_DESCRIPTION,
  DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW,
  DIAGRAM_TOOL_TITLE,
  DIAGRAM_WHEN_SHOWN,
  WorkerDiagramSchema
} from '../../src/worker-diagram/contract'
import { workerDiagramText } from '../../src/worker-diagram/summary'

/** Wording that points a client at something drawn, which a client without MCP Apps never sees. */
const VIEW_WORDING = /\b(card|redraw|primary answer|interactive|above|shown)\b/i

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

/** The API's answers for a Worker with no bindings, routes, schedules or callers. */
function emptyWorkerResponse(request: Pick<Request, 'url'>): Response {
  const path = new URL(request.url).pathname
  const json = (result: unknown, resultInfo?: unknown) =>
    HttpResponse.json({
      success: true,
      errors: [],
      messages: [],
      result,
      ...(resultInfo !== undefined && { result_info: resultInfo })
    })
  if (path.endsWith('/settings')) return json({ bindings: [], tail_consumers: [] })
  if (path.endsWith('/deployments'))
    return json(
      {
        deployments: [
          {
            id: '10000000-0000-4000-8000-000000000001',
            created_on: '2026-11-10T00:00:00.000Z',
            source: 'api',
            strategy: 'percentage',
            versions: [{ version_id: '20000000-0000-4000-8000-000000000001', percentage: 100 }]
          }
        ]
      },
      { page: 1, per_page: 1, count: 1, total_count: 1, total_pages: 1 }
    )
  if (path.includes('/versions/'))
    return json({
      id: '20000000-0000-4000-8000-000000000001',
      number: 1,
      created_on: '2026-11-10T00:00:00.000Z',
      bindings: [],
      urls: []
    })
  if (path.endsWith('/workers/subdomain')) return json({ subdomain: 'synthetic-account' })
  if (path.endsWith('/subdomain')) return json({ enabled: false, previews_enabled: false })
  if (path.endsWith('/schedules')) return json({ schedules: [] })
  if (path === `/client/v4/accounts/${ACCOUNT_ID}`) return json({ id: ACCOUNT_ID })
  return json([], { page: 1, total_pages: 1, total_count: 0 })
}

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
        }
      })
      // None of these clients declares MCP Apps, so the tool is listed without its card.
      expect(diagram).not.toHaveProperty('_meta')
    }
  })

  it('links the card, with the Cloudflare icon and a host-drawn frame, for a client that declares MCP Apps', async () => {
    const listed = await parseMcpResult(
      await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps: true }))
    )
    expect(listed.result?.tools?.find((tool) => tool.name === 'workers_diagram')).toMatchObject({
      icons: CLOUDFLARE_ICONS,
      _meta: {
        ui: { resourceUri: DIAGRAM_RESOURCE_URI },
        'ui/resourceUri': DIAGRAM_RESOURCE_URI
      }
    })
    const read = (await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(TOKEN, 'resources/read', { uri: DIAGRAM_RESOURCE_URI }, { url })
      )
    )) as { result?: { contents?: Array<{ _meta?: unknown }> } }
    expect(read.result?.contents?.[0]?._meta).toMatchObject({ ui: { prefersBorder: false } })
  })

  it('tells a client that renders the card not to redraw it, and gives any other client the JSON', async () => {
    // Resolve the token first, so the API mock below answers only the collector's reads.
    await exports.default.fetch(new Request(url, mcpToolListRequest(TOKEN)))
    server.use(http.all(`${API_BASE}/*`, ({ request }) => emptyWorkerResponse(request)))
    const params = {
      name: 'workers_diagram',
      arguments: { account_id: ACCOUNT_ID, script_name: 'diagram-target' }
    }

    const call = async (mcpApps: boolean) =>
      (
        await parseMcpResult(
          await exports.default.fetch(
            modernMcpRequest(TOKEN, 'tools/call', params, { url, mcpApps })
          )
        )
      ).result
    const viewed = await call(true)
    const textOnly = await call(false)

    const json = JSON.stringify(viewed?.structuredContent)
    expect(viewed?.isError).not.toBe(true)
    expect(viewed?.content).toEqual([
      {
        type: 'text',
        text: `The user already sees this result as the interactive ${DIAGRAM_TOOL_TITLE} card. ${DIAGRAM_WHEN_SHOWN}\n\n${json}`
      }
    ])
    // A client without the view gets a plain summary, then the whole result as JSON (H8-01).
    const [text] = textOnly?.content ?? []
    expect(text?.type).toBe('text')
    const body = text?.type === 'text' ? text.text : ''
    const [summary, rest] = body.split('\n\nFull result as JSON:\n')
    expect(summary).toBe(workerDiagramText(WorkerDiagramSchema.parse(textOnly?.structuredContent)))
    expect(summary).not.toMatch(VIEW_WORDING)
    expect(JSON.parse(rest)).toEqual(textOnly?.structuredContent)
  })

  it('lists a description with no card wording to a client without MCP Apps', async () => {
    const list = async (mcpApps: boolean) =>
      (
        await parseMcpResult(
          await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps }))
        )
      ).result?.tools?.find((tool) => tool.name === 'workers_diagram') as
        | { description?: string }
        | undefined
    const withoutView = await list(false)
    expect(withoutView?.description).toBe(DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW)
    expect(withoutView?.description).not.toMatch(VIEW_WORDING)
    expect((await list(true))?.description).toBe(DIAGRAM_TOOL_DESCRIPTION)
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
            text: 'Cloudflare didn’t return this Worker’s settings.'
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

  it('adds the diagram to Code Mode with the other Apps', async () => {
    const body = await parseMcpResult(await exports.default.fetch(mcpToolListRequest(TOKEN)))
    const names = body.result?.tools?.map((tool) => tool.name)
    expect(names).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      ...MCP_APP_TOOLS.map((tool) => tool.name)
    ])
    // Every App on main, in registry order: the diagram, D1 Studio, DNS records and the Workers trace.
    expect(MCP_APP_TOOLS.map((tool) => tool.name)).toEqual([
      'workers_diagram',
      'd1_studio',
      'dns_records',
      'workers_trace'
    ])
    expect(names).toEqual(
      expect.arrayContaining(['workers_diagram', 'd1_studio', 'dns_records', 'workers_trace'])
    )
  })
})
