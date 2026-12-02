/**
 * Every combination of tool mode × how the client declares MCP Apps × request,
 * on the real worker (exports.default.fetch), checked against one table of
 * what each combination must serve. See SKILL.md for the rules.
 *
 *   npx vitest run --config .agents/skills/verify-mcp-apps-serving/vitest.config.ts
 */
import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MCP_APP_MIME } from '../../../src/mcp-apps/define'
import { MCP_APP_GENERATED_TOOLS, MCP_APPS } from '../../../src/mcp-apps/registry'
import { createSetting } from '../../../src/threshold-alert/create'
import type { CallTool } from '../../../src/threshold-alert/create'
import { WORKERS_REQUESTS_MONITOR } from '../../../src/threshold-alert/presets'
import { API_BASE, cfSuccess, mockIdentityProbe } from '../../../tests/helpers/cloudflare-api'
import { clearKv } from '../../../tests/helpers/kv'
import { MCP_HOST, MCP_URL, MODERN_MCP_VERSION } from '../../../tests/helpers/mcp'
import { server } from '../../../tests/setup/msw'

const TOKEN = 'serving-matrix-token'
const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'

/** How a client says it renders MCP Apps, and whether that counts as declaring them. */
const CLIENTS = {
  'apps host': { modern: true, ui: { mimeTypes: [MCP_APP_MIME] }, declares: true },
  'apps host, MIME type spaced and capitalised': {
    modern: true,
    ui: { mimeTypes: ['Text/HTML; profile=mcp-app'] },
    declares: true
  },
  'apps host listing other MIME types too': {
    modern: true,
    ui: { mimeTypes: ['text/plain', MCP_APP_MIME] },
    declares: true
  },
  'modern client, no extension': { modern: true, ui: undefined, declares: false },
  'modern client, extension without the App MIME type': {
    modern: true,
    ui: { mimeTypes: ['text/html'] },
    declares: false
  },
  'modern client, mimeTypes not a list': {
    modern: true,
    ui: { mimeTypes: MCP_APP_MIME },
    declares: false
  },
  '2025-era client': { modern: false, ui: undefined, declares: false }
} as const
type Client = (typeof CLIENTS)[keyof typeof CLIENTS]

const MODES = { 'Code Mode': MCP_URL, 'direct tools': `${MCP_URL}?codemode=false` } as const

function rpc(url: string, client: Client, method: string, params: Record<string, unknown> = {}) {
  const name =
    typeof params.name === 'string'
      ? params.name
      : typeof params.uri === 'string'
        ? params.uri
        : undefined
  const modern = client.modern
  return new Request(url, {
    method: 'POST',
    headers: {
      Host: MCP_HOST,
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(modern && { 'MCP-Protocol-Version': MODERN_MCP_VERSION, 'Mcp-Method': method }),
      ...(modern && name && { 'Mcp-Name': name })
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: modern
        ? {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_MCP_VERSION,
              'io.modelcontextprotocol/clientInfo': { name: 'serving-matrix', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': client.ui
                ? { extensions: { 'io.modelcontextprotocol/ui': client.ui } }
                : {}
            }
          }
        : params
    })
  })
}

type Rpc = { result?: any; error?: { code: number; message: string } }
async function send(
  url: string,
  client: Client,
  method: string,
  params?: Record<string, unknown>
): Promise<Rpc> {
  const res = await exports.default.fetch(rpc(url, client, method, params))
  const text = await res.text()
  const data = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text
        .split('\n')
        .find((l) => l.startsWith('data:'))!
        .slice(5)
    : text
  return JSON.parse(data) as Rpc
}

/** The view's write through the host, as ext-apps' callServerTool behaves: a JSON-RPC error rejects. */
const viaHost =
  (url: string, client: Client): CallTool =>
  async (call) => {
    const r = await send(url, client, 'tools/call', call)
    if (r.error) {
      throw new Error(`MCP error ${r.error.code}: ${r.error.message}`)
    }
    return r.result
  }

/**
 * Rules known to break, by id. A cell for one runs as `it.fails`: it passes
 * while the code still breaks the rule, and fails once it's fixed, so the
 * finding is removed here on purpose.
 *   S5: the write guard's refusal (registerAppGeneratedTools) isn't a
 *   "Cloudflare API error:" line, so create.ts reads it as `unknown` and the
 *   card says the setting may have been created, though nothing was sent.
 */
const FINDINGS = new Set(['S5'])

/** Record what reaches Cloudflare's create endpoint. */
function capture(): Array<unknown> {
  const sent: Array<unknown> = []
  server.use(
    http.post(`${API_BASE}/accounts/${ACCOUNT}/alerting/v3/policies`, async ({ request }) => {
      sent.push(await request.json())
      return HttpResponse.json(cfSuccess({ id: 'e'.repeat(32) }))
    })
  )
  return sent
}

const appWrites = MCP_APP_GENERATED_TOOLS.map((t) => t.name)
const cardBody = WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 1_000_000, 'me@example.com', 'alert')
const foreignBody = { ...cardBody, name: 'Anything at all' }

beforeEach(() => {
  mockIdentityProbe({ accounts: [{ id: ACCOUNT, name: 'Matrix Co' }] })
})
afterEach(async () => {
  await clearKv(env.OAUTH_KV)
})

for (const [mode, url] of Object.entries(MODES)) {
  const codemode = mode === 'Code Mode'
  for (const [clientName, client] of Object.entries(CLIENTS)) {
    const declared = client.declares
    describe(`${mode}, ${clientName}`, () => {
      it(`S1 lists every App tool${declared ? ' linked to its view' : ' as a plain tool'}`, async () => {
        const tools: Array<{ name: string; _meta?: any }> = (await send(url, client, 'tools/list'))
          .result.tools
        for (const app of MCP_APPS) {
          const listed = tools.find((t) => t.name === app.tool.name)
          expect(listed, app.tool.name).toBeDefined()
          expect(listed?._meta?.ui?.resourceUri, app.tool.name).toBe(
            declared ? app.resource.descriptor.uri : undefined
          )
          expect(listed?._meta?.['ui/resourceUri'], app.tool.name).toBe(
            declared ? app.resource.descriptor.uri : undefined
          )
        }
        // S2: Code Mode lists the writes the views make only to a host that declared Apps, and only app-only.
        const writes = tools.filter((t) => appWrites.includes(t.name))
        if (codemode) {
          expect(writes.map((t) => t.name).sort()).toEqual(declared ? [...appWrites].sort() : [])
          for (const t of writes) expect(t._meta?.ui?.visibility, t.name).toEqual(['app'])
        } else {
          expect(writes.map((t) => t.name).sort()).toEqual([...appWrites].sort())
        }
      })

      it(`S3 ${declared ? 'lists' : 'leaves out'} the ui:// pages, and reads them either way`, async () => {
        const uris: Array<string> = (
          await send(url, client, 'resources/list')
        ).result.resources.map((r: any) => r.uri)
        for (const app of MCP_APPS) {
          const uri = app.resource.descriptor.uri
          expect(uris.includes(uri), uri).toBe(declared)
          const read = await send(url, client, 'resources/read', { uri })
          expect(read.result?.contents?.[0]?.mimeType, uri).toBe(MCP_APP_MIME)
        }
      })

      it(`S4 the card's Create is ${codemode && !declared ? 'handed off (unavailable), never sent' : 'sent'}`, async () => {
        const sent = capture()
        const card = await createSetting(
          viaHost(url, client),
          WORKERS_REQUESTS_MONITOR.target,
          ACCOUNT,
          cardBody
        )
        // Not "unknown" when undeclared: the card would say the alert may have been created.
        expect(card).toEqual(
          codemode && !declared
            ? { status: 'unavailable' }
            : { status: 'done', ref: { id: 'e'.repeat(32) } }
        )
        expect(sent).toEqual(codemode && !declared ? [] : [cardBody])
      })

      // S5: a body no card builds. Code Mode never sends it; the direct tools are unguarded and send it.
      const guarded = codemode && declared
      const s5 = FINDINGS.has('S5') && guarded ? it.fails : it
      s5(
        `S5 another body is ${codemode ? 'never sent' : 'sent (direct tools are unguarded)'}${guarded ? ', and the card reads the refusal as refused' : ''}${guarded && FINDINGS.has('S5') ? ' [known finding]' : ''}`,
        async () => {
          const sent = capture()
          const foreign = await createSetting(
            viaHost(url, client),
            WORKERS_REQUESTS_MONITOR.target,
            ACCOUNT,
            foreignBody
          )
          expect(sent).toEqual(codemode ? [] : [foreignBody])
          expect(foreign.status).toBe(!codemode ? 'done' : declared ? 'refused' : 'unavailable')
        }
      )
    })
  }
}

describe('S6 every client is told the server has MCP Apps', () => {
  for (const [mode, url] of Object.entries(MODES)) {
    it(mode, async () => {
      const body = await send(url, CLIENTS['modern client, no extension'], 'server/discover')
      expect(body.result?.capabilities?.extensions).toHaveProperty(['io.modelcontextprotocol/ui'])
    })
  }
})
