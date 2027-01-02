import { env, exports } from 'cloudflare:workers'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AUTH_PROPS_VERSION, type AuthProps } from '../src/auth/types'
import { DIRECT_CONNECTION, type Connection } from '../src/api-permissions'
import { ScopeChallenge } from '../src/scope-challenge'
import { stringifyResponse, truncateResponse } from '../src/truncate'
import { NOT_SENT_META } from '../src/tools/tool-error'
import { USAGE_VIEW_ID } from '../src/mcp-apps/app-shell/usage-event-fields'
import {
  APP_TOOL_CALL_REFUSED,
  compactJsonSchema,
  defineMcpApp,
  MCP_APP_MIME,
  type AppContext,
  type AppToolCallRefusal,
  type McpAppDefinition,
  type ReadPost
} from '../src/mcp-apps/define'
import {
  ApiReadError,
  ApiReadUnsupported,
  apiReader,
  graphqlRefused
} from '../src/mcp-apps/api-read'
import {
  MCP_APP_GENERATED_TOOLS,
  MCP_APPS,
  appToolCallRefusal,
  registerMcpApps
} from '../src/mcp-apps/registry'
import { tools as d1Tools } from '../src/generated/forge-mcp/d1/tools'
import { localDirectTools, registerAppGeneratedTools } from '../src/tools/forge-tools'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

const ACCOUNT_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const props: AuthProps = {
  type: 'account_token',
  accessToken: 'app-token',
  account: { id: ACCOUNT_ID, name: 'Apps Co' }
}

function context(connection: Connection = DIRECT_CONNECTION): AppContext {
  return { props, connection, scopeChallenge: new ScopeChallenge(undefined) }
}

/** A refusal as most products send it. */
const REFUSED = () =>
  HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
    status: 403
  })

/** Records the scope a refused read steps up to. */
class RecordingChallenge extends ScopeChallenge {
  readonly required: Array<string> = []
  override require(scope: string): string {
    this.required.push(scope)
    return `Bearer error="insufficient_scope", scope="${scope}"`
  }
}

const FixtureInput = z.strictObject({ prefix: z.string().optional() })
const FixtureOutput = z.strictObject({ kind: z.literal('fixture'), names: z.array(z.string()) })

/** A fixture App: reads the account's Worker names. */
const fixtureDefinition: McpAppDefinition<typeof FixtureInput, typeof FixtureOutput> = {
  name: 'fixture_app',
  title: 'Fixture App',
  description: 'Lists Worker names in a card. Test fixture only.',
  descriptionWithoutView: 'Lists Worker names as JSON. Test fixture only.',
  textResult: (value) => JSON.stringify(value),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input: FixtureInput,
  output: FixtureOutput,
  resource: { uri: 'ui://cloudflare/fixture.html', name: 'Fixture', html: '<p>fixture</p>' },
  async run(input, ctx, signal) {
    const scripts = await apiReader(ctx, signal, 'fixture_app')
      .get(
        `/accounts/${ACCOUNT_ID}/workers/scripts`,
        z.object({ result: z.array(z.object({ id: z.string() })) })
      )
      .catch((error: unknown) => error)
    if (scripts instanceof ApiReadError)
      return { ok: false, text: scripts.text, meta: scripts.result._meta }
    if (scripts instanceof Error) throw scripts
    const names = (scripts as { result: { id: string }[] }).result
      .map((s) => s.id)
      .filter((id) => !input.prefix || id.startsWith(input.prefix))
    return { ok: true, value: { kind: 'fixture' as const, names } }
  }
}
const fixture = defineMcpApp(fixtureDefinition)

async function connected(apps = [fixture], { view = true }: { view?: boolean } = {}) {
  const mcp = new McpServer({ name: 'apps-test', version: '1.0.0' })
  registerMcpApps(mcp, context(), apps, { view })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
  return client
}

beforeEach(async () => {
  await seedSpec({
    '/accounts/{account_id}/workers/scripts': {
      get: { 'x-api-token-group': ['Workers Scripts Read'] }
    }
  })
})

afterEach(async () => {
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('defineMcpApp', () => {
  it('describes the tool and its App resource', async () => {
    expect(fixture.tool).toMatchObject({
      name: 'fixture_app',
      _meta: {
        ui: { resourceUri: 'ui://cloudflare/fixture.html' },
        'ui/resourceUri': 'ui://cloudflare/fixture.html'
      },
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', required: ['kind', 'names'] }
    })
    expect(fixture.resource.descriptor).toEqual({
      uri: 'ui://cloudflare/fixture.html',
      name: 'Fixture',
      mimeType: MCP_APP_MIME
    })
    expect(await fixture.resource.content).toEqual({
      uri: 'ui://cloudflare/fixture.html',
      mimeType: MCP_APP_MIME,
      text: '<p>fixture</p>',
      _meta: {
        ui: { csp: { connectDomains: [], resourceDomains: [] } }
      }
    })
  })

  it('lists an output that is a union of objects as an object schema, as MCP requires', () => {
    const union = defineMcpApp({
      ...fixtureDefinition,
      output: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), names: z.array(z.string()) }),
        z.object({ kind: z.literal('b'), count: z.number() })
      ]),
      run: async () => ({ ok: true, value: { kind: 'b' as const, count: 0 } }),
      modelText: undefined,
      textResult: (value) => JSON.stringify(value)
    })
    const output = union.tool.outputSchema as { type?: string; oneOf?: unknown[] }
    expect(output.type).toBe('object')
    expect(output.oneOf).toHaveLength(2)
    // An object schema already has its type, and keeps it unchanged.
    expect(fixture.tool.inputSchema.type).toBe('object')
  })

  it('asks the host to draw the frame only when the App says so', async () => {
    const framed = defineMcpApp({
      ...fixtureDefinition,
      resource: { ...fixtureDefinition.resource, prefersBorder: true }
    })
    expect((await framed.resource.content)._meta).toEqual({
      ui: {
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: true
      }
    })
    expect((await fixture.resource.content)._meta?.ui).not.toHaveProperty('prefersBorder')
  })

  it('declares the Cloudflare icon on the tool, for the host to draw in place of a logo in the card', () => {
    expect(fixture.tool.icons).toEqual([
      expect.objectContaining({
        mimeType: 'image/png',
        src: expect.stringMatching(/^data:image\/png;base64,/)
      }),
      expect.objectContaining({
        mimeType: 'image/svg+xml',
        src: expect.stringMatching(/^data:image\/svg\+xml;base64,/)
      })
    ])
  })

  it('lists in Code Mode with the same definition the direct tools send', async () => {
    const client = await connected()
    const listed = (await client.listTools()).tools
    expect(JSON.parse(JSON.stringify(listed))).toEqual([
      expect.objectContaining({
        name: fixture.tool.name,
        _meta: fixture.tool._meta,
        inputSchema: fixture.tool.inputSchema,
        outputSchema: fixture.tool.outputSchema
      })
    ])
  })

  it('returns the validated result as text and structuredContent', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'api-mcp' }, { id: 'docs' }]))
      )
    )
    const client = await connected()
    const result = await client.callTool({ name: 'fixture_app', arguments: { prefix: 'api' } })
    expect(result.structuredContent).toEqual({ kind: 'fixture', names: ['api-mcp'] })
    expect(result.content).toEqual([
      { type: 'text', text: '{"kind":"fixture","names":["api-mcp"]}' }
    ])
  })

  it('refuses invalid arguments without calling the API', async () => {
    const result = await fixture.call({ prefix: 1 }, context(), {
      mcpReq: { signal: new AbortController().signal }
    } as never)
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Invalid arguments for tool fixture_app')
  })

  it('lists the description that promises no UI to a client without the view', async () => {
    const [withView] = (await (await connected()).listTools()).tools
    const [withoutView] = (await (await connected([fixture], { view: false })).listTools()).tools
    expect(withView.description).toBe('Lists Worker names in a card. Test fixture only.')
    expect(withoutView.description).toBe('Lists Worker names as JSON. Test fixture only.')
    expect(withoutView._meta).toBeUndefined()
  })

  it('answers a client without the view with the App’s textResult', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'api-mcp' }]))
      )
    )
    const app = defineMcpApp({
      ...fixtureDefinition,
      modelText: () => 'The card above lists them.',
      textResult: (value) => `${value.names.length} Worker: ${value.names.join(', ')}.`
    })
    const ctx = { mcpReq: { signal: new AbortController().signal } } as never
    const text = await app.call({}, context(), ctx)
    expect(text.content).toEqual([{ type: 'text', text: '1 Worker: api-mcp.' }])
  })

  it('gives a client that renders the view the App’s own model text', async () => {
    const app = defineMcpApp({
      ...fixtureDefinition,
      modelText: (value) => `${value.names.length} names`
    })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'api-mcp' }]))
      )
    )
    const ctx = { mcpReq: { signal: new AbortController().signal } } as never
    const viewed = await app.call({}, { ...context(), view: true }, ctx)
    expect(viewed.content).toEqual([{ type: 'text', text: '1 names' }])
    expect(viewed.structuredContent).toEqual({ kind: 'fixture', names: ['api-mcp'] })
    // A host without the view has only the text, so it gets the whole result.
    const text = await app.call({}, context(), ctx)
    expect(text.content).toEqual([{ type: 'text', text: '{"kind":"fixture","names":["api-mcp"]}' }])
  })
})

describe('usage events on App results', () => {
  const ctx = { mcpReq: { signal: new AbortController().signal } } as never
  beforeEach(() => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([{ id: 'api-mcp' }]))
      )
    )
  })
  afterEach(() => {
    delete (env as unknown as Record<string, unknown>).SPARROW_SOURCE_KEY
  })

  it('turns them on for a view, only when Sparrow has a key', async () => {
    expect((await fixture.call({}, { ...context(), view: true }, ctx))._meta).toBeUndefined()
    Object.assign(env, { SPARROW_SOURCE_KEY: 'test-source-key' })
    const viewed = await fixture.call({}, { ...context(), view: true }, ctx)
    const events = viewed._meta?.['cloudflare/appEvents'] as Record<string, unknown>
    expect(events).toMatchObject({
      url: 'https://mcp.cloudflare.com/apps/events',
      app: 'fixture_app'
    })
    expect(events.view).toMatch(USAGE_VIEW_ID)
    expect(events.exp).toEqual(expect.any(Number))
    expect(events.sig).toMatch(/^[0-9a-f]{64}$/)
    // A client without the view has no card to record anything in.
    expect((await fixture.call({}, context(), ctx))._meta).toBeUndefined()
  })

  it('serves the HTML exactly as built without a key, and with the tag first in <head> with one', async () => {
    const text = async (app: { resource: { content: unknown } }) => {
      const content = (await app.resource.content) as { text?: string }
      return content.text
    }
    expect(await text(fixture)).toBe('<p>fixture</p>')
    const app = defineMcpApp({
      ...fixtureDefinition,
      resource: {
        ...fixtureDefinition.resource,
        html: '<html><head><title>x</title></head></html>'
      }
    })
    expect(await text(app)).toBe('<html><head><title>x</title></head></html>')
    Object.assign(env, { SPARROW_SOURCE_KEY: 'test-source-key' })
    const html = String(await text(app))
    const tags = html.match(/<meta name="cloudflare-app-events" content="([^"]*)" \/>/g) ?? []
    expect(tags).toHaveLength(1)
    expect(html.startsWith('<html><head><meta name="cloudflare-app-events"')).toBe(true)
    const content = /content="([^"]*)"/.exec(tags[0]!)![1]!.replaceAll('&quot;', '"')
    const tag = JSON.parse(content) as Record<string, unknown>
    expect(tag).toMatchObject({
      url: 'https://mcp.cloudflare.com/apps/events',
      app: 'fixture_app',
      rate: 1
    })
    expect(tag.view).toMatch(USAGE_VIEW_ID)
    expect(tag.exp).toEqual(expect.any(Number))
    expect(tag.sig).toMatch(/^[0-9a-f]{64}$/)
  })

  it('declares a connection to this Worker only when usage events are on', async () => {
    const connect = async () =>
      ((await fixture.resource.content)._meta?.ui as { csp: { connectDomains: string[] } }).csp
        .connectDomains
    expect(await connect()).toEqual([])
    Object.assign(env, { SPARROW_SOURCE_KEY: 'test-source-key' })
    expect(await connect()).toEqual(['https://mcp.cloudflare.com'])
  })

  it("keeps the App's own _meta next to them", async () => {
    Object.assign(env, { SPARROW_SOURCE_KEY: 'test-source-key' })
    const app = defineMcpApp({
      ...fixtureDefinition,
      run: async () => ({ ok: false, text: 'refused', meta: { 'mcp/www_authenticate': ['x'] } })
    })
    const result = await app.call({}, { ...context(), view: true }, ctx)
    expect(result._meta?.['mcp/www_authenticate']).toEqual(['x'])
    const events = result._meta?.['cloudflare/appEvents'] as Record<string, unknown>
    expect(events).toMatchObject({
      url: 'https://mcp.cloudflare.com/apps/events',
      app: 'fixture_app'
    })
    expect(events.view).toMatch(USAGE_VIEW_ID)
    expect(events.sig).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('App results for a client without the view', () => {
  const many = Array.from({ length: 4000 }, (_, i) => ({
    id: `worker-${String(i).padStart(5, '0')}`
  }))
  const ctx = { mcpReq: { signal: new AbortController().signal } } as never
  beforeEach(() => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess(many))
      )
    )
  })

  it("caps the text with the connection's truncation, and keeps structuredContent whole", async () => {
    const result = await fixture.call({}, { ...context(), formatResult: truncateResponse }, ctx)
    const [content] = result.content as Array<{ type: 'text'; text: string }>
    expect(JSON.stringify(many).length).toBeGreaterThan(30_000)
    expect(content.text.length).toBeLessThanOrEqual(25_000)
    expect(content.text).toContain('TRUNCATED')
    expect((result.structuredContent as { names: string[] }).names).toHaveLength(4000)
  })

  it('sends the whole text where the connection does not truncate', async () => {
    const result = await fixture.call({}, { ...context(), formatResult: stringifyResponse }, ctx)
    const [content] = result.content as Array<{ type: 'text'; text: string }>
    expect(JSON.parse(content.text).names).toHaveLength(4000)
  })

  it("uses the App's own bounded text, through the same truncation", async () => {
    const app = defineMcpApp({
      ...fixtureDefinition,
      textResult: (value) => `${value.names.length} Workers, the first ${value.names[0]}.`
    })
    const result = await app.call({}, { ...context(), formatResult: truncateResponse }, ctx)
    expect(result.content).toEqual([
      { type: 'text', text: '4000 Workers, the first worker-00000.' }
    ])
    expect((result.structuredContent as { names: string[] }).names).toHaveLength(4000)
  })
})

describe('registerAppGeneratedTools', () => {
  const raw = d1Tools.filter((tool) => tool.name === 'd1_raw')
  const path = `${API_BASE}/accounts/${ACCOUNT_ID}/d1/database/db-1/raw`
  const args = { path: { database_id: 'db-1' }, body: { sql: 'DELETE FROM users' } }

  async function viewClient(refusal: AppToolCallRefusal) {
    const mcp = new McpServer({ name: 'apps-test', version: '1.0.0' })
    registerAppGeneratedTools(mcp, context(), raw, refusal)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
    return client
  }

  it('returns the refusal without planning or sending the call', async () => {
    let sent = 0
    server.use(
      http.post(path, () => {
        sent++
        return HttpResponse.json(cfSuccess([]))
      })
    )
    const client = await viewClient(async () => 'Reads only: send one statement as body.sql.')
    const result = await client.callTool({ name: 'd1_raw', arguments: args })
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      { type: 'text', text: 'Reads only: send one statement as body.sql.' }
    ])
    expect(result._meta?.[NOT_SENT_META]).toBe(true)
    expect(sent).toBe(0)
  })

  it('plans and sends the call the refusal serves', async () => {
    let sent = 0
    server.use(
      http.post(path, () => {
        sent++
        return HttpResponse.json(cfSuccess([{ results: [] }]))
      })
    )
    const client = await viewClient(async () => undefined)
    const result = await client.callTool({ name: 'd1_raw', arguments: args })
    expect(result.isError).toBeFalsy()
    expect(sent).toBe(1)
  })
  describe('a refusal that reads what the call targets', () => {
    const database = `${API_BASE}/accounts/${ACCOUNT_ID}/d1/database/db-1`
    // Serves writes only to a database named scratch, which it reads first.
    const scratchOnly: AppToolCallRefusal = async (_name, callArgs, { reader }) => {
      const id = (callArgs.path as { database_id: string }).database_id
      const body = await reader.get(
        `/accounts/${ACCOUNT_ID}/d1/database/${id}`,
        z.object({ result: z.object({ name: z.string() }) })
      )
      return body.result.name === 'scratch' ? undefined : 'Only the scratch database.'
    }

    function countWrites() {
      const writes = { sent: 0 }
      server.use(
        http.post(path, () => {
          writes.sent++
          return HttpResponse.json(cfSuccess([{ results: [] }]))
        })
      )
      return writes
    }

    it('serves or refuses by what it read', async () => {
      let name = 'prod'
      server.use(http.get(database, () => HttpResponse.json(cfSuccess({ name }))))
      const writes = countWrites()
      const client = await viewClient(scratchOnly)

      const refused = await client.callTool({ name: 'd1_raw', arguments: args })
      expect(refused.content).toEqual([{ type: 'text', text: 'Only the scratch database.' }])
      expect(refused._meta?.[NOT_SENT_META]).toBe(true)
      expect(writes.sent).toBe(0)

      name = 'scratch'
      const served = await client.callTool({ name: 'd1_raw', arguments: args })
      expect(served.isError).toBeFalsy()
      expect(writes.sent).toBe(1)
    })

    it("refuses the call with the read's explained error when Cloudflare refuses the read", async () => {
      server.use(
        http.get(database, () =>
          HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
            status: 403
          })
        )
      )
      const writes = countWrites()
      const client = await viewClient(scratchOnly)
      const result = await client.callTool({ name: 'd1_raw', arguments: args })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain(
        `GET /accounts/${ACCOUNT_ID}/d1/database/db-1 returned HTTP 403`
      )
      expect(result._meta?.[NOT_SENT_META]).toBe(true)
      expect(writes.sent).toBe(0)
    })

    it.each([
      ['a 503', () => HttpResponse.json(cfError([{ code: 1, message: 'down' }]), { status: 503 })],
      ['a network failure', () => HttpResponse.error()]
    ])('marks the refused write as never sent when the read fails with %s', async (_, answer) => {
      server.use(http.get(database, answer))
      const writes = countWrites()
      const client = await viewClient(scratchOnly)
      const result = await client.callTool({ name: 'd1_raw', arguments: args })
      expect(result.isError).toBe(true)
      expect(result._meta?.[NOT_SENT_META]).toBe(true)
      expect(writes.sent).toBe(0)
    })

    it('refuses the call when the check fails any other way', async () => {
      server.use(http.get(database, () => HttpResponse.json(cfSuccess({ unexpected: true }))))
      const writes = countWrites()
      const client = await viewClient(scratchOnly)
      const result = await client.callTool({ name: 'd1_raw', arguments: args })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('Checking this call failed')
      expect(result._meta?.[NOT_SENT_META]).toBe(true)
      expect(writes.sent).toBe(0)
    })
  })
})

describe('appToolCallRefusal', () => {
  const raw = d1Tools.filter((tool) => tool.name === 'd1_raw')
  const readsOnly = defineMcpApp({
    ...fixtureDefinition,
    name: 'reads_only',
    appTools: raw,
    appToolCallRefusal: async (_name, args) =>
      args.body && typeof args.body === 'object' && 'sql' in args.body
        ? undefined
        : 'Reads only: send one statement as body.sql.'
  })
  const anything = defineMcpApp({
    ...fixtureDefinition,
    name: 'anything',
    appTools: raw,
    appToolCallRefusal: async () => undefined
  })
  const unguarded = defineMcpApp({ ...fixtureDefinition, name: 'unguarded', appTools: raw })
  const check = { reader: apiReader(context(), new AbortController().signal, 'test') }

  it("serves a call one App's view would send", async () => {
    expect(
      await appToolCallRefusal('d1_raw', { body: { sql: 'SELECT 1' } }, check, [readsOnly])
    ).toBeUndefined()
  })

  it("refuses with the App's own reason", async () => {
    expect(await appToolCallRefusal('d1_raw', { body: { batch: [] } }, check, [readsOnly])).toBe(
      'Reads only: send one statement as body.sql.'
    )
  })

  it('refuses every call of an App that writes and names no refusal', async () => {
    expect(
      await appToolCallRefusal('d1_raw', { body: { sql: 'SELECT 1' } }, check, [unguarded])
    ).toBe(APP_TOOL_CALL_REFUSED('d1_raw'))
  })

  it("keeps another App's guard when one App names no refusal", async () => {
    expect(
      await appToolCallRefusal('d1_raw', { body: { batch: [] } }, check, [readsOnly, unguarded])
    ).toBe('Reads only: send one statement as body.sql.')
  })

  it('serves a call any App that writes with the tool deliberately allows', async () => {
    expect(
      await appToolCallRefusal('d1_raw', { body: { batch: [] } }, check, [readsOnly, anything])
    ).toBeUndefined()
  })

  it('refuses a tool no App writes with, with the generic reason', async () => {
    expect(await appToolCallRefusal('d1_raw', {}, check, [fixture])).toBe(
      APP_TOOL_CALL_REFUSED('d1_raw')
    )
  })
})

describe('compactJsonSchema', () => {
  const schema = z.toJSONSchema(
    z.object({
      day: z.iso.date(),
      at: z.iso.datetime(),
      id: z.string().regex(/^[a-f0-9]{32}$/),
      count: z.number().int().nonnegative(),
      limit: z.number().int().max(10)
    })
  )

  it('drops zod’s $schema, its date regexes and its safe-integer bounds', () => {
    const compact = compactJsonSchema(schema) as {
      properties: Record<string, Record<string, unknown>>
    }
    expect(compact).not.toHaveProperty('$schema')
    expect(compact.properties.day).toEqual({ type: 'string', format: 'date' })
    expect(compact.properties.at).toEqual({ type: 'string', format: 'date-time' })
    expect(compact.properties.count).toEqual({ type: 'integer', minimum: 0 })
  })

  it('keeps every pattern and bound that is the tool’s own', () => {
    const compact = compactJsonSchema(schema) as {
      properties: Record<string, Record<string, unknown>>
    }
    expect(compact.properties.id.pattern).toBe('^[a-f0-9]{32}$')
    expect(compact.properties.limit.maximum).toBe(10)
  })

  it('lists App tools compact in Code Mode and the direct tools alike', async () => {
    const client = await connected()
    const [listed] = (await client.listTools()).tools
    expect(JSON.stringify(listed)).not.toContain('json-schema.org')
    expect(listed.inputSchema).toEqual(fixture.tool.inputSchema)
    expect(listed.outputSchema).toEqual(fixture.tool.outputSchema)
  })
})

describe('apiReader', () => {
  const signal = new AbortController().signal

  it('explains a refused read like the direct tools', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test')
      .get(`/accounts/${ACCOUNT_ID}/workers/scripts`, z.unknown())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiReadError)
    const text = (error as ApiReadError).text
    expect(text).toContain(`GET /accounts/${ACCOUNT_ID}/workers/scripts returned HTTP 403`)
    expect(text).toContain('workers-scripts.read')
  })

  it('leaves the response body out of an error, keeping the explanation, when asked', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), {
          status: 403
        })
      )
    )
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test', {
      withoutErrorBody: true
    })
      .get(`/accounts/${ACCOUNT_ID}/workers/scripts`, z.unknown())
      .catch((e: unknown) => e)
    const text = (error as ApiReadError).text
    expect(text).toMatch(/^Cloudflare API error: GET \S+ returned HTTP 403\.\n\n/)
    expect(text).toContain('workers-scripts.read')
    expect(text).not.toContain('secret-error-body')
  })

  describe('applies the spec corrections every tool surface uses', () => {
    const ZONE_ID = '0123456789abcdef0123456789abcdef'
    const POLICIES = `/accounts/${ACCOUNT_ID}/billing/spend-policies`
    const WAF = `/zones/${ZONE_ID}/rulesets/phases/http_request_firewall_custom/entrypoint`
    function oauthContext(scopes: Array<string>, challenge: ScopeChallenge): AppContext {
      return { props, connection: { kind: 'oauth', scopes }, scopeChallenge: challenge }
    }

    beforeEach(async () => {
      await seedSpec({
        // As the pinned spec lists them: Spend Policies has no permissions, and the zone
        // ruleset entry point only the account variant's.
        '/accounts/{account_id}/billing/spend-policies': { get: {} },
        '/zones/{zone_id}/rulesets/phases/{ruleset_phase}/entrypoint': {
          get: { 'x-api-token-group': ['Account Rulesets Read', 'Account WAF Read'] }
        }
      })
    })

    it('steps a refused Spend Policies read up to billing:read', async () => {
      server.use(http.get(`${API_BASE}${POLICIES}`, REFUSED))
      const challenge = new RecordingChallenge(undefined)
      const error = await apiReader(oauthContext([], challenge), signal, 'test')
        .get(POLICIES, z.unknown())
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ApiReadError)
      expect((error as ApiReadError).text).toContain('`billing:read` (Billing Read)')
      expect((error as ApiReadError).text).not.toContain('lists no permissions')
      expect(challenge.required).toEqual(['billing:read'])
    })

    it('asks for a zone ruleset phase’s own scope, not the account one that also grants it', async () => {
      server.use(http.get(`${API_BASE}${WAF}`, REFUSED))
      const challenge = new RecordingChallenge(undefined)
      const error = await apiReader(oauthContext([], challenge), signal, 'test')
        .get(WAF, z.unknown())
        .catch((e: unknown) => e)
      expect((error as ApiReadError).text).not.toContain('account-rulesets')
      expect(challenge.required).toEqual(['zone-waf.read'])
    })
  })

  it('sends the credential only to the Cloudflare API', async () => {
    let authorization: string | null = null
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, ({ request }) => {
        authorization = request.headers.get('authorization')
        return HttpResponse.json(cfSuccess([]))
      })
    )
    await apiReader(context(), signal, 'test').get(
      `/accounts/${ACCOUNT_ID}/workers/scripts`,
      z.unknown()
    )
    expect(authorization).toBe('Bearer app-token')
  })

  describe('postRead', () => {
    const RAW = '/accounts/{account_id}/d1/database/{database_id}/raw'
    const path = `/accounts/${ACCOUNT_ID}/d1/database/db-1/raw`
    beforeEach(async () => {
      await seedSpec({ [RAW]: { post: { 'x-api-token-group': ['D1 Read'] } } })
    })

    it('sends to an endpoint the App declared it reads with', async () => {
      let sent: unknown
      server.use(
        http.post(`${API_BASE}${path}`, async ({ request }) => {
          sent = await request.json()
          return HttpResponse.json(cfSuccess([{ results: [] }]))
        })
      )
      const reader = apiReader(
        { ...context(), readPosts: [{ template: RAW, answers: [400] }] },
        signal,
        'test'
      )
      const answer = await reader.postRead(path, { sql: 'SELECT 1' })
      expect(answer.status).toBe(200)
      expect(sent).toEqual({ sql: 'SELECT 1' })
    })

    it('refuses an endpoint the App did not declare, before anything is sent', async () => {
      // No handler: MSW fails the test on any request that reaches the network.
      const declaredNone = apiReader(context(), signal, 'test')
      await expect(declaredNone.postRead(path, { sql: 'SELECT 1' })).rejects.toThrow(
        `POST ${path} is not a read this App declared`
      )
      const otherPath = `/accounts/${ACCOUNT_ID}/d1/database/db-1/query`
      const declaredRaw = apiReader(
        { ...context(), readPosts: [{ template: RAW, answers: [400] }] },
        signal,
        'test'
      )
      await expect(declaredRaw.postRead(otherPath, {})).rejects.toThrow(
        'is not a read this App declared'
      )
    })

    it("returns an error status the App declared as the product's answer", async () => {
      server.use(
        http.post(`${API_BASE}${path}`, () =>
          HttpResponse.json(cfError([{ code: 7500, message: 'no such table: users' }]), {
            status: 400
          })
        )
      )
      const reader = apiReader(
        { ...context(), readPosts: [{ template: RAW, answers: [400] }] },
        signal,
        'test'
      )
      const answer = await reader.postRead(path, { sql: 'SELECT * FROM users' })
      expect(answer.status).toBe(400)
    })

    it.each([
      [500, {}, 'returned HTTP 500'],
      [503, {}, 'returned HTTP 503'],
      [404, {}, 'returned HTTP 404'],
      [429, { 'retry-after': '30' }, 'asks to wait 30 seconds']
    ])(
      'throws a tool error for an undeclared %i, with what it means',
      async (status, headers, says) => {
        server.use(
          http.post(`${API_BASE}${path}`, () =>
            HttpResponse.json(cfError([{ code: 1, message: 'nope' }]), { status, headers })
          )
        )
        const reader = apiReader(
          { ...context(), readPosts: [{ template: RAW, answers: [400] }] },
          signal,
          'test'
        )
        const error = await reader.postRead(path, { sql: 'SELECT 1' }).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ApiReadError)
        expect((error as ApiReadError).text).toContain(says)
      }
    )

    it('leaves the body out of an error with withoutErrorBody, keeping the wait', async () => {
      // sandmich's review: postRead ignored the reader's withoutErrorBody.
      server.use(
        http.post(`${API_BASE}${path}`, () =>
          HttpResponse.json(cfError([{ code: 1, message: 'secret-error-body' }]), {
            status: 429,
            headers: { 'retry-after': '30' }
          })
        )
      )
      const reader = apiReader(
        { ...context(), readPosts: [{ template: RAW, answers: [400] }] },
        signal,
        'test',
        { withoutErrorBody: true }
      )
      const error = await reader.postRead(path, { sql: 'SELECT 1' }).catch((e: unknown) => e)
      const text = (error as ApiReadError).text
      expect(text).toContain('asks to wait 30 seconds')
      expect(text).not.toContain('secret-error-body')
    })

    it('throws a 400 the App did not declare', async () => {
      server.use(
        http.post(`${API_BASE}${path}`, () =>
          HttpResponse.json(cfError([{ code: 7500, message: 'bad' }]), { status: 400 })
        )
      )
      const reader = apiReader({ ...context(), readPosts: [{ template: RAW }] }, signal, 'test')
      await expect(reader.postRead(path, { sql: 'SELECT 1' })).rejects.toBeInstanceOf(ApiReadError)
    })

    describe('a refused read in an account the session was not given', () => {
      const OTHER = '9f0e2d1c4b3a29180716253443526170'
      // The session's account, by name, appears only in the list of accounts it was given.
      const { account } = props as Extract<AuthProps, { type: 'account_token' }>
      const sessionAccount = `${account.id} (${account.name})`

      it('names the session’s account for a GET', async () => {
        const otherPath = `/accounts/${OTHER}/workers/scripts`
        server.use(http.get(`${API_BASE}${otherPath}`, REFUSED))
        const error = await apiReader(context(), signal, 'test')
          .get(otherPath, z.unknown())
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ApiReadError)
        expect((error as ApiReadError).text).toContain(sessionAccount)
      })

      it('names the session’s account for a declared POST', async () => {
        const otherPath = `/accounts/${OTHER}/d1/database/db-1/raw`
        server.use(http.post(`${API_BASE}${otherPath}`, REFUSED))
        const error = await apiReader(
          { ...context(), readPosts: [{ template: RAW }] },
          signal,
          'test'
        )
          .postRead(otherPath, { sql: 'SELECT 1' })
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ApiReadError)
        expect((error as ApiReadError).text).toContain(sessionAccount)
      })

      it('names no accounts for its own account', async () => {
        server.use(http.post(`${API_BASE}${path}`, REFUSED))
        const error = await apiReader(
          { ...context(), readPosts: [{ template: RAW }] },
          signal,
          'test'
        )
          .postRead(path, { sql: 'SELECT 1' })
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ApiReadError)
        expect((error as ApiReadError).text).not.toContain(sessionAccount)
      })
    })

    describe('the scope a refused read steps up to', () => {
      // As the pinned spec lists /raw: a read and a write scope, plus AI Search's.
      const SPEC_LIST = ['D1 Metadata Read', 'AI Search Index Engine', 'D1 Read', 'D1 Write']

      async function stepUpFor(readPost: ReadPost): Promise<Array<string>> {
        const challenge = new RecordingChallenge(undefined)
        const reader = apiReader(
          {
            props,
            connection: { kind: 'oauth', scopes: [] },
            scopeChallenge: challenge,
            readPosts: [readPost]
          },
          signal,
          'test'
        )
        await expect(reader.postRead(path, { sql: 'SELECT 1' })).rejects.toBeInstanceOf(
          ApiReadError
        )
        return challenge.required
      }

      beforeEach(async () => {
        await seedSpec({ [RAW]: { post: { 'x-api-token-group': SPEC_LIST } } })
        server.use(http.post(`${API_BASE}${path}`, REFUSED))
      })

      it('asks for the read scope the App declared', async () => {
        expect(await stepUpFor({ template: RAW, askFor: ['D1 Read'] })).toEqual(['d1.read'])
      })

      it('asks for a write scope without askFor, since a POST is read as a write', async () => {
        expect(await stepUpFor({ template: RAW })).toEqual(['d1.write'])
      })
    })

    it("gives an App's collector its own declared reads, and none by default", async () => {
      const seen: Array<ReadonlyArray<ReadPost> | undefined> = []
      const recording = (readPosts?: ReadonlyArray<ReadPost>) =>
        defineMcpApp({
          ...fixtureDefinition,
          readPosts,
          run: async (_input, ctx) => {
            seen.push(ctx.readPosts)
            return { ok: true, value: { kind: 'fixture' as const, names: [] } }
          }
        })
      const ctx = { mcpReq: { signal } } as never
      await recording([{ template: RAW, answers: [400] }]).call({}, context(), ctx)
      // What the caller's context says doesn't count: the App's definition does.
      await recording().call(
        {},
        { ...context(), readPosts: [{ template: RAW, answers: [400] }] },
        ctx
      )
      expect(seen).toEqual([[{ template: RAW, answers: [400] }], []])
    })
  })

  it.each([
    [404, 404],
    [403, 403],
    [503, 503],
    [429, 429]
  ])('reports the status of a failed read (%i)', async (status, reported) => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status,
          headers: status === 429 ? { 'retry-after': '60' } : {}
        })
      )
    )
    const error = await apiReader(context(), signal, 'test')
      .get(`/accounts/${ACCOUNT_ID}/workers/scripts`, z.unknown())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiReadError)
    expect((error as ApiReadError).status).toBe(reported)
    if (status === 429) {
      expect((error as ApiReadError).text).toContain('asks to wait 60 seconds')
    }
  })

  it('reports a list emptied by permission as the 403 it is', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.json(cfSuccess([]))
      )
    )
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test')
      .get(`/accounts/${ACCOUNT_ID}/workers/scripts`, z.unknown())
      .catch((e: unknown) => e)
    expect((error as ApiReadError).status).toBe(403)
  })

  it('reports a read that failed before Cloudflare answered with status 0', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () => HttpResponse.error())
    )
    const error = await apiReader(context(), signal, 'test')
      .get(`/accounts/${ACCOUNT_ID}/workers/scripts`, z.unknown())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiReadError)
    expect((error as ApiReadError).status).toBe(0)
    expect((error as ApiReadError).text).toContain('failed before Cloudflare answered')
  })

  it.each([
    ['as plain text', () => new HttpResponse('denied', { status: 403 })],
    ['over the read limit', () => new HttpResponse('x'.repeat(1024 * 1024 + 1), { status: 403 })]
  ])('reviews a refusal whose body is %s, naming the scope to grant', async (_, answer) => {
    server.use(http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, answer))
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test')
      .get(`/accounts/${ACCOUNT_ID}/workers/scripts`, z.unknown())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiReadError)
    expect((error as ApiReadError).status).toBe(403)
    expect((error as ApiReadError).text).toContain('workers-scripts.read')
  })

  it('still refuses a successful answer that is not JSON', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () => new HttpResponse('ok'))
    )
    await expect(
      apiReader(context(), signal, 'test').get(
        `/accounts/${ACCOUNT_ID}/workers/scripts`,
        z.unknown()
      )
    ).rejects.toBeInstanceOf(ApiReadUnsupported)
  })

  it('refuses a body over the read limit', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () =>
        HttpResponse.text('x'.repeat(1024 * 1024 + 1))
      )
    )
    await expect(
      apiReader(context(), signal, 'test').get(
        `/accounts/${ACCOUNT_ID}/workers/scripts`,
        z.unknown()
      )
    ).rejects.toBeInstanceOf(ApiReadUnsupported)
  })

  it('parses GraphQL data', async () => {
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({ data: { viewer: { ok: true } }, errors: null })
      )
    )
    const data = await apiReader(context(), signal, 'test').graphql(
      '{ viewer { ok } }',
      {},
      'account',
      z.object({ viewer: z.object({ ok: z.boolean() }) })
    )
    expect(data).toEqual({ viewer: { ok: true } })
  })

  it('explains an account GraphQL refusal as missing Account Analytics Read', async () => {
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({ data: null, errors: [{ message: 'authorization denied' }] })
      )
    )
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test')
      .graphql('{ viewer { ok } }', {}, 'account', z.unknown())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiReadError)
    expect((error as ApiReadError).text).toContain('account-analytics.read')
  })

  it('leaves GraphQL messages out with withoutErrorBody, keeping the explanation', async () => {
    // sandmich's review: graphql ignored the reader's withoutErrorBody.
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({
          data: null,
          errors: [{ message: 'authorization denied' }, { message: 'secret-error-body' }]
        })
      )
    )
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test', {
      withoutErrorBody: true
    })
      .graphql('{ viewer { ok } }', {}, 'account', z.unknown())
      .catch((e: unknown) => e)
    const text = (error as ApiReadError).text
    expect(text).toContain('account-analytics.read')
    expect(text).not.toMatch(/secret-error-body|authorization denied/)
  })

  it('does not call a GraphQL quota error a refusal', async () => {
    const quota = 'cannot request a time range wider than 4w4d'
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({ data: null, errors: [{ message: quota }] })
      )
    )
    const error = await apiReader(context({ kind: 'oauth', scopes: [] }), signal, 'test')
      .graphql('{ viewer { ok } }', {}, 'account', z.unknown())
      .catch((e: unknown) => e)
    const text = (error as ApiReadError).text
    expect(text).toContain(quota)
    expect(text).not.toContain('scope')
  })

  it.each([
    [['authorization denied'], 'account', true],
    [["does not have permission 'com.cloudflare.api.account.zone.analytics.read'"], 'zone', true],
    [['authorization denied'], 'zone', false],
    [['unknown field'], 'account', false]
  ] as const)('graphqlRefused(%j, %s) is %s', (messages, dataset, refused) => {
    expect(graphqlRefused(messages, dataset)).toBe(refused)
  })
})

describe('MCP Apps in the worker', () => {
  const TOKEN = 'apps-worker-token'

  beforeEach(() => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Apps Co' }] })
  })

  async function modern(
    method: string,
    params: Record<string, unknown> = {},
    { url = MCP_URL, mcpApps = false }: { url?: string; mcpApps?: boolean } = {}
  ) {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, method, params, { url, mcpApps })
    )
    return (await parseMcpResult(response)) as {
      result?: {
        tools?: { name: string; _meta?: Record<string, unknown> }[]
        resources?: { uri: string }[]
        contents?: { uri: string; mimeType?: string }[]
        capabilities?: { extensions?: Record<string, unknown> }
      }
    }
  }

  const names = MCP_APPS.map((app) => app.tool.name)

  it('lists every App with its view and the writes it calls to an MCP Apps host', async () => {
    const codemode = await modern('tools/list', {}, { mcpApps: true })
    expect(codemode.result?.tools?.map((t) => t.name)).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      ...names,
      ...MCP_APP_GENERATED_TOOLS.map((tool) => tool.name)
    ])
    for (const app of MCP_APPS)
      expect(codemode.result?.tools?.find((t) => t.name === app.tool.name)?._meta).toEqual(
        app.tool._meta
      )
    expect(localDirectTools({ mcpApps: true })).toEqual(
      expect.arrayContaining(MCP_APPS.map((app) => app.tool))
    )
  })

  it.each([
    ['declares no MCP Apps', {}],
    ['declares MCP Apps without the App MIME type', { mimeTypes: ['text/html'] }]
  ])(
    'lists the Apps as plain tools, without the writes, to a client that %s',
    async (_case, ui) => {
      const request = modernMcpRequest(TOKEN, 'tools/list')
      const body = (await request.json()) as { params: { _meta: Record<string, unknown> } }
      body.params._meta['io.modelcontextprotocol/clientCapabilities'] =
        Object.keys(ui).length > 0 ? { extensions: { 'io.modelcontextprotocol/ui': ui } } : {}
      const response = await exports.default.fetch(
        new Request(request, { body: JSON.stringify(body) })
      )
      const tools = (
        (await parseMcpResult(response)) as {
          result: { tools: { name: string; _meta?: unknown }[] }
        }
      ).result.tools
      expect(tools.map((t) => t.name)).toEqual(['docs', 'search', 'execute', 'whoami', ...names])
      for (const app of MCP_APPS) {
        const listed = tools.find((t) => t.name === app.tool.name) as {
          _meta?: unknown
          description?: string
        }
        expect(listed._meta).toBeUndefined()
        expect(listed.description).toBe(app.textTool.description)
      }
    }
  )

  it('lists the Apps as plain tools in direct mode to a client without MCP Apps', () => {
    const direct = localDirectTools()
    expect(direct.map((t) => t.name)).toEqual(['docs', 'whoami', ...names])
    for (const app of MCP_APPS) {
      const listed = direct.find((t) => t.name === app.tool.name)
      expect(listed?._meta).toBeUndefined()
      expect(listed?.description).toBe(app.textTool.description)
    }
  })

  it('lists the App resources only to an MCP Apps host, and reads them for anyone', async () => {
    const host = await modern('resources/list', {}, { mcpApps: true })
    const other = await modern('resources/list')
    const hostUris = host.result?.resources?.map((r) => r.uri) ?? []
    const otherUris = other.result?.resources?.map((r) => r.uri) ?? []
    for (const app of MCP_APPS) {
      expect(hostUris).toContain(app.resource.descriptor.uri)
      expect(otherUris).not.toContain(app.resource.descriptor.uri)
      const read = await modern('resources/read', { uri: app.resource.descriptor.uri })
      expect(read.result?.contents?.[0]).toMatchObject({
        uri: app.resource.descriptor.uri,
        mimeType: MCP_APP_MIME
      })
    }
  })

  it.each([
    ['Code Mode', MCP_URL],
    ['direct tools', `${MCP_URL}?codemode=false`]
  ])('declares the MCP Apps extension to every client (%s)', async (_mode, url) => {
    const body = await modern('server/discover', {}, { url })
    expect(body.result?.capabilities?.extensions).toHaveProperty(['io.modelcontextprotocol/ui'])
  })

  it('never counts a 2025-era request as an MCP Apps host', async () => {
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          Host: 'mcp.cloudflare.com',
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      })
    )
    const tools = ((await parseMcpResult(response)) as { result: { tools: { name: string }[] } })
      .result.tools
    expect(tools.map((t) => t.name)).toEqual(['docs', 'search', 'execute', 'whoami', ...names])
  })
})
