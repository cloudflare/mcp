import { env, exports } from 'cloudflare:workers'
import { Validator } from '@cfworker/json-schema'
import type { Schema } from '@cfworker/json-schema'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fillDays, historyWindows } from '../src/workers-usage-alert/history'
import {
  CREATE_POLICY_TOOL,
  POLICY_WRITE_TOOLS,
  createPolicy,
  deletePolicy,
  updatePolicy,
  type CallTool
} from '../src/threshold-alert/create'
import type { Tool } from '@modelcontextprotocol/server'
import { deriveModel, fitTop, replayEmails, rolling7, type Day } from '../src/threshold-alert/model'
import { monitorPolicy, WORKERS_REQUESTS_MONITOR } from '../src/threshold-alert/presets'
import { writeFailureReason } from '../src/threshold-alert/form'
import { WITH_VIEW_ENDING, WITHOUT_VIEW_ENDING } from '../src/threshold-alert/define'
import { USAGE_ALERT_TOOL_CONFIG } from '../src/usage-alert/contract'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'
import { appHtml } from '../src/workers-usage-alert/app-html.generated'
import released from './fixtures/usage-alert-output-schema.json'

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const TOKEN = 'usage-alert-token'
const ALERTING = `${API_BASE}/accounts/${ACCOUNT}/alerting/v3`
const ALERTING_PERMISSIONS = { 'x-api-token-group': ['Notifications Read'] }

const AS_OF = '2026-11-19'
/** What only a view can show: none of it may reach a client without one (H8-01). */
const CARD_WORDS =
  /\b(card|chart|charted)\b|Create alert|App shows|\bdrag|\bthe line\b|(shown|card|table|diagram) above/i
const WINDOWS = historyWindows(AS_OF)
const row = (date: string, requests: number) => ({ sum: { requests }, dimensions: { date } })
/** Every day of each window at `requests`, as GraphQL returns it: one alias per window. */
const steady = (requests = 100_000_000) =>
  Object.fromEntries(
    WINDOWS.map((w, i) => {
      const rows = []
      for (let t = Date.parse(w.start); t <= Date.parse(w.end); t += 864e5)
        rows.push(row(new Date(t).toISOString().slice(0, 10), requests))
      return [`w${i}`, rows]
    })
  )

let graphqlBody: { query?: string; variables?: Record<string, unknown> } | undefined

function mockApi({
  graphql = () =>
    HttpResponse.json({
      data: { viewer: { accounts: [steady()] } },
      errors: null
    }),
  policies = () =>
    HttpResponse.json(
      cfSuccess([
        {
          id: 'p1',
          name: 'Workers above 4B',
          enabled: true,
          alert_type: 'billing_usage_alert',
          filters: { product: ['worker_requests'], limit: ['4000000000'] },
          mechanisms: { email: [{ id: 'private@example.com' }] }
        },
        {
          id: 'p4',
          name: 'Workers requests over 1B in 7 days',
          enabled: false,
          alert_type: 'custom_analytics',
          filters: {
            selectors: ['SELECT COUNT(*) AS value FROM events.workersInvocations WHERE 1'],
            alert_trigger_preferences_value: ['1000000000']
          }
        },
        {
          id: 'p5',
          name: 'error anomaly',
          enabled: true,
          alert_type: 'custom_analytics',
          filters: { selectors: ['SELECT COUNT(*) AS value FROM logs.workersLogs'] }
        },
        { id: 'p2', name: 'errors', enabled: true, alert_type: 'workers_observability_alert' },
        { id: 'p3', name: 'errors 2', enabled: true, alert_type: 'workers_observability_alert' }
      ])
    )
}: {
  graphql?: () => Response
  policies?: () => Response
} = {}) {
  server.use(
    http.post(`${API_BASE}/graphql`, async ({ request }) => {
      graphqlBody = (await request.json()) as typeof graphqlBody
      return graphql()
    }),
    http.get(`${ALERTING}/available_alerts`, () =>
      HttpResponse.json(
        cfSuccess({
          'Custom Analytics': [{ type: 'custom_analytics', display_name: 'Custom Alert' }]
        })
      )
    ),
    http.get(`${ALERTING}/policies`, policies)
  )
}

async function call(
  args: Record<string, unknown> = { as_of: AS_OF },
  url = MCP_URL,
  { mcpApps = false }: { mcpApps?: boolean } = {}
) {
  const response = await exports.default.fetch(
    modernMcpRequest(
      TOKEN,
      'tools/call',
      { name: 'usage_alert', arguments: { metric: 'workers_requests_last_7_days', ...args } },
      { url, mcpApps }
    )
  )
  return (
    (await parseMcpResult(response)) as {
      result?: {
        isError?: boolean
        structuredContent?: Record<string, unknown>
        content?: { text: string }[]
      }
    }
  ).result
}

beforeEach(async () => {
  graphqlBody = undefined
  await seedSpec({
    '/accounts/{account_id}/alerting/v3/available_alerts': { get: ALERTING_PERMISSIONS },
    '/accounts/{account_id}/alerting/v3/policies': { get: ALERTING_PERMISSIONS }
  })
  mockIdentityProbe({ accounts: [{ id: ACCOUNT, name: 'Usage Co' }] })
})

afterEach(async () => {
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('history', () => {
  it('reads the 89 complete days analytics keep, in ranges one alias accepts', () => {
    expect(historyWindows('2026-11-19')).toEqual([
      { start: '2026-08-22', end: '2026-09-20' },
      { start: '2026-09-21', end: '2026-10-20' },
      { start: '2026-10-21', end: '2026-11-18' }
    ])
  })

  it('starts at the first day with traffic and fills quiet days with 0', () => {
    const windows = [{ start: '2026-11-01', end: '2026-11-06' }]
    expect(
      fillDays(
        [
          ['2026-11-03', 5],
          ['2026-11-05', 7],
          ['2026-11-05', 1]
        ],
        windows
      )
    ).toEqual([
      ['2026-11-03', 5],
      ['2026-11-04', 0],
      ['2026-11-05', 8],
      ['2026-11-06', 0]
    ])
    expect(fillDays([['2026-11-02', 0]], windows)).toEqual([])
  })
})

describe('model', () => {
  const days = (values: number[], from = '2026-11-01'): Day[] =>
    values.map((n, i) => [new Date(Date.parse(from) + i * 864e5).toISOString().slice(0, 10), n])

  it('sums each 7 days, from the seventh day on', () => {
    expect([...rolling7(days([1, 1, 1, 1, 1, 1, 1, 10, 1])).values()]).toEqual([7, 16, 16])
  })

  it('replays the monitor: an email on first passing the line, then every 7 days while over', () => {
    const d = days([
      ...Array(7).fill(1),
      ...Array(16).fill(10),
      ...Array(7).fill(0),
      ...Array(7).fill(10)
    ])
    const sent = replayEmails(d, rolling7(d), 50)
    expect(sent.map((e) => [e.date, e.first])).toEqual([
      ['2026-11-12', true],
      ['2026-11-19', false],
      ['2026-12-05', true]
    ])
  })

  it('has no typical week under a week of history, or with no traffic', () => {
    expect(deriveModel(days([5, 5, 5]), '2026-11-04').typical).toBeNull()
    expect(deriveModel(days(Array(10).fill(0)), '2026-11-11').typical).toBeNull()
  })

  it('takes the mean for an account idle most days', () => {
    expect(deriveModel(days([0, 0, 0, 0, 0, 0, 70]), '2026-11-08').typical).toBe(70)
  })

  it('suggests a tenth above the busiest week, so no past week would have emailed', () => {
    const m = deriveModel(
      days([...Array(21).fill(100_000_000), ...Array(7).fill(300_000_000)]),
      '2026-11-29'
    )
    expect(m.typical).toBe(700_000_000)
    expect(m.peak).toBe(2_100_000_000)
    expect(m.suggested).toBe(2_400_000_000)
    expect(replayEmails(m.days, m.rolling, m.suggested!)).toEqual([])
  })

  it('suggests above a lone spike too, and the axis grows to show it', () => {
    const m = deriveModel(
      days([...Array(28).fill(10), ...Array(7).fill(1000), ...Array(7).fill(10)]),
      '2026-10-05'
    )
    expect(m.peak).toBe(7000)
    expect(m.suggested).toBe(8000)
    expect(replayEmails(m.days, m.rolling, m.suggested!)).toEqual([])
    expect(fitTop(m, m.suggested!)).toBeGreaterThan(m.suggested!)
  })

  it('fits the axis to normal weeks, not one far above the rest', () => {
    const d = days(
      [...Array(28).fill(10), ...Array(7).fill(1000), ...Array(7).fill(10)],
      '2026-10-05'
    )
    const m = deriveModel(d, '2026-11-16')
    expect(m.peak).toBe(7000)
    expect(m.base).toBeLessThan(1000)
  })
})

describe.each([
  ['Code Mode', MCP_URL],
  ['direct tools', `${MCP_URL}?codemode=false`]
])('usage_alert, metric workers_requests_last_7_days (%s)', (_mode, url) => {
  it('previews usage, existing alerts and a suggested limit', async () => {
    mockApi()
    const result = await call({ as_of: AS_OF }, url)

    expect(result?.isError).toBeUndefined()
    expect(result?.structuredContent).toMatchObject({
      kind: 'usage_alert:workers_requests_last_7_days',
      accountId: ACCOUNT,
      today: AS_OF,
      alertAvailable: true,
      existingAlerts: [
        {
          id: 'p1',
          name: 'Workers above 4B',
          enabled: true,
          kind: 'billing',
          limit: 4_000_000_000
        },
        { id: 'p4', enabled: false, kind: 'monitor', limit: 1_000_000_000 }
      ],
      otherPolicies: { workers_observability_alert: 2, custom_analytics: 1 },
      // 100M a day: a 700M week, and a tenth above it, rounded up.
      summary: {
        typicalWeek: 700_000_000,
        last7Days: 700_000_000,
        busiestWeek: 700_000_000,
        suggestedLimit: 800_000_000
      }
    })
    const days = result?.structuredContent?.days as [string, number][]
    expect(days).toHaveLength(89)
    expect([days[0][0], days.at(-1)?.[0]]).toEqual(['2026-08-22', '2026-11-18'])
    expect(JSON.stringify(result)).not.toContain('private@example.com')
    // An account token has no user, so the view has no default recipient.
    expect(result?.structuredContent).not.toHaveProperty('userEmail')
  })

  it('offers a user credential’s own email as the default recipient', async () => {
    mockIdentityProbe({
      user: { id: 'u1', email: 'me@example.com' },
      accounts: [{ id: ACCOUNT, name: 'Usage Co' }]
    })
    mockApi()
    const result = await call({ as_of: AS_OF }, url)
    expect(result?.structuredContent).toMatchObject({ userEmail: 'me@example.com' })
  })

  it('names the account the card writes to, from the session’s account list (review, acoyfellow)', async () => {
    mockApi()
    const named = await call({ as_of: AS_OF }, url)
    expect(named?.structuredContent).toMatchObject({ accountId: ACCOUNT, accountName: 'Usage Co' })
  })

  it('starts the threshold at a limit the user named', async () => {
    mockApi()
    const result = await call({ as_of: AS_OF, limit: 2_000_000_000 }, url)
    expect(result?.structuredContent).toMatchObject({ summary: { suggestedLimit: 2_000_000_000 } })
  })

  it('gives a host that renders the card every day, and its model the rest without the series', async () => {
    mockApi()
    const result = await call({ as_of: AS_OF }, url, { mcpApps: true })
    const card = result?.structuredContent as Record<string, unknown>
    expect(card.days).toHaveLength(89)
    const text = JSON.parse(result?.content?.[0].text ?? '{}') as Record<string, unknown>
    // Everything the model uses is there, the same as on the card, and only here the card's ending.
    const { days: _days, nextStep, ...rest } = card
    expect(text).toMatchObject(rest)
    expect(text.nextStep).toBe(`${String(nextStep)} ${WITH_VIEW_ENDING}`)
    expect(text.days).toEqual({ from: '2026-08-22', to: '2026-11-18', count: 89 })
    expect(text).not.toHaveProperty('createRequest')
    expect(result?.content?.[0].text.length).toBeLessThan(JSON.stringify(card).length / 2)
  })

  it('gives a client without Apps the chat flow and the request to send, and no card (H8-01)', async () => {
    mockApi()
    const result = await call({ as_of: AS_OF }, url)
    const value = result?.structuredContent as Record<string, unknown>
    const textContent = result?.content?.[0].text ?? ''
    const text = JSON.parse(textContent) as Record<string, unknown>

    const { days: _days, nextStep, ...rest } = value
    expect(text).toMatchObject(rest)
    expect(text.nextStep).toBe(`${String(nextStep)} ${WITHOUT_VIEW_ENDING}`)
    // The suggested threshold, an email notification with EMAIL to fill in, never a block.
    expect(text.createRequest).toEqual({
      method: 'POST',
      path: `/accounts/${ACCOUNT}/alerting/v3/policies`,
      body: WORKERS_REQUESTS_MONITOR.policy(
        ACCOUNT,
        (value.summary as { suggestedLimit: number }).suggestedLimit,
        'EMAIL'
      )
    })
    const body = (text.createRequest as { body: Record<string, unknown> }).body
    expect(body.mechanisms).toEqual({ email: [{ id: 'EMAIL' }] })
    expect(body.alert_type).not.toBe('usage_block')
    // Neither the text nor the value the client also gets talks about a card.
    for (const said of [textContent, JSON.stringify(value)]) expect(said).not.toMatch(CARD_WORDS)
  })

  it('lists a client without Apps a description with no card in it (H8-01)', async () => {
    const response = await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url }))
    const tools = ((await parseMcpResult(response)) as { result: { tools: Tool[] } }).result.tools
    const tool = tools.find((t) => t.name === 'usage_alert')
    expect(tool?.description).toBe(USAGE_ALERT_TOOL_CONFIG.descriptionWithoutView)
    expect(tool?.description).not.toMatch(CARD_WORDS)
    expect(tool?.description).toContain('createRequest')
    const listed = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps: true })
    )
    const withApps = ((await parseMcpResult(listed)) as { result: { tools: Tool[] } }).result.tools
    expect(withApps.find((t) => t.name === 'usage_alert')?.description).toBe(
      USAGE_ALERT_TOOL_CONFIG.description
    )
  })
})

describe('usage_alert reads', () => {
  it('reads 89 days in one query, one alias per range the dataset accepts', async () => {
    mockApi()
    await call()
    expect(graphqlBody?.variables).toEqual({
      account: ACCOUNT,
      s0: '2026-08-22',
      e0: '2026-09-20',
      s1: '2026-09-21',
      e1: '2026-10-20',
      s2: '2026-10-21',
      e2: '2026-11-18'
    })
    expect(graphqlBody?.query).toContain('w2: workersInvocationsAdaptive')
  })

  it('sends the history and both alerting reads together, not one after another', async () => {
    // Each read answers only once all three have arrived: a collector that waited
    // for the history before the alerting reads would never see them and time out.
    let arrived = 0
    let release!: () => void
    const together = new Promise<void>((resolve) => (release = resolve))
    const meet = async () => {
      if (++arrived === 3) release()
      await together
    }
    mockApi()
    server.use(
      http.post(`${API_BASE}/graphql`, async ({ request }) => {
        graphqlBody = (await request.json()) as typeof graphqlBody
        await meet()
        return HttpResponse.json({ data: { viewer: { accounts: [steady()] } } })
      }),
      http.get(`${ALERTING}/available_alerts`, async () => {
        await meet()
        return HttpResponse.json(cfSuccess({ 'Custom Analytics': [{ type: 'custom_analytics' }] }))
      }),
      http.get(`${ALERTING}/policies`, async () => {
        await meet()
        return HttpResponse.json(cfSuccess([]))
      })
    )
    const result = await call()
    expect(arrived).toBe(3)
    expect(result?.isError).toBeUndefined()
    expect(result?.structuredContent).toMatchObject({ alertAvailable: true, existingAlerts: [] })
  })

  it.each([
    ['the history', 'policies'],
    ['the policies', 'graphql']
  ] as const)('lists the notes in the same order when %s answers first', async (_first, slow) => {
    const later = () => new Promise((resolve) => setTimeout(resolve, 30))
    mockApi({
      graphql: () =>
        HttpResponse.json({
          data: {
            viewer: {
              accounts: [{ w0: [], w1: [], w2: [row('2026-11-16', 40), row('2026-11-18', 2)] }]
            }
          }
        }),
      policies: () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
    })
    server.use(
      slow === 'graphql'
        ? http.post(`${API_BASE}/graphql`, async () => {
            await later()
            return HttpResponse.json({
              data: {
                viewer: {
                  accounts: [{ w0: [], w1: [], w2: [row('2026-11-16', 40), row('2026-11-18', 2)] }]
                }
              }
            })
          })
        : http.get(`${ALERTING}/policies`, async () => {
            await later()
            return HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
              status: 403
            })
          })
    )
    const limitations = (await call())?.structuredContent?.limitations as string[]
    expect(limitations.map((l) => l.split(':')[0].split(' of history')[0])).toEqual([
      'Request counts come from Workers analytics, not billing. They are not dollar cost.',
      'Workers analytics keep 89 complete days; older traffic cannot be read.',
      'Existing notification policies could not be read',
      'Only 3 days'
    ])
  })

  it('is an error when usage cannot be read, naming the missing analytics permission', async () => {
    mockApi({
      graphql: () =>
        HttpResponse.json({ data: null, errors: [{ message: 'authorization denied' }] })
    })
    const result = await call()
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0].text).toContain('Account Analytics Read')
  })

  it('passes a GraphQL quota error through as Cloudflare’s message', async () => {
    mockApi({
      graphql: () =>
        HttpResponse.json({
          data: null,
          errors: [{ message: 'cannot request a time range wider than 4w4d' }]
        })
    })
    const result = await call()
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0].text).toContain('4w4d')
  })

  it('never reports a refused policy read as no existing alerts', async () => {
    mockApi({
      policies: () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
    })
    const result = await call()
    expect(result?.isError).toBeUndefined()
    expect(result?.structuredContent).toMatchObject({ existingAlerts: null, alertAvailable: true })
    expect(JSON.stringify(result?.structuredContent?.limitations)).toContain(
      'Existing notification policies could not be read'
    )
  })

  it('is an error, not quiet days, when GraphQL returns partial data with errors', async () => {
    mockApi({
      graphql: () =>
        HttpResponse.json({
          data: { viewer: { accounts: [{ ...steady(), w1: null }] } },
          errors: [{ message: 'query timed out', path: ['viewer', 'accounts', 0, 'w1'] }]
        })
    })
    const result = await call()
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0].text).toContain('partial data')
    expect(result?.content?.[0].text).toContain('query timed out')
  })

  it('is an error, not quiet days, when a window is missing from the answer', async () => {
    const { w1: _missing, ...rest } = steady()
    mockApi({
      graphql: () => HttpResponse.json({ data: { viewer: { accounts: [rest] } } })
    })
    const result = await call()
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0].text).toContain('unsupported analytics response')
  })

  it('returns the preview, not a step-up, when an OAuth connection cannot read notifications', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read', 'account-analytics.read'], {
      id: ACCOUNT,
      name: 'Usage Co'
    })
    const refused = () =>
      HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
        status: 403
      })
    mockApi({ policies: refused })
    server.use(http.get(`${ALERTING}/available_alerts`, refused))

    const response = await exports.default.fetch(
      modernMcpRequest(token, 'tools/call', {
        name: 'usage_alert',
        arguments: { metric: 'workers_requests_last_7_days', as_of: AS_OF }
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('WWW-Authenticate')).toBeNull()
    const result = (await parseMcpResult(response)).result as {
      isError?: boolean
      structuredContent?: Record<string, unknown>
      _meta?: Record<string, unknown>
    }
    expect(result.isError).toBeUndefined()
    expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
    expect(result.structuredContent).toMatchObject({ existingAlerts: null, alertAvailable: null })
  })

  it('has no typical week or suggestion with under a week of traffic', async () => {
    mockApi({
      graphql: () =>
        HttpResponse.json({
          data: {
            viewer: {
              accounts: [{ w0: [], w1: [], w2: [row('2026-11-16', 40), row('2026-11-18', 2)] }]
            }
          }
        })
    })
    const result = await call()
    expect(result?.structuredContent).toMatchObject({
      days: [
        ['2026-11-16', 40],
        ['2026-11-17', 0],
        ['2026-11-18', 2]
      ],
      summary: { typicalWeek: null, suggestedLimit: null }
    })
    expect(JSON.stringify(result?.structuredContent?.limitations)).toContain('Only 3 days')
  })

  it('is no traffic, not an error, for an account with no Workers requests', async () => {
    mockApi({
      graphql: () =>
        HttpResponse.json({ data: { viewer: { accounts: [{ w0: [], w1: [], w2: [] }] } } })
    })
    const result = await call()
    expect(result?.isError).toBeUndefined()
    expect(result?.structuredContent).toMatchObject({ days: [], summary: { typicalWeek: null } })
  })

  it('is an error when the account returns no analytics', async () => {
    mockApi({ graphql: () => HttpResponse.json({ data: { viewer: { accounts: [] } } }) })
    const result = await call()
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0].text).toContain('No Workers analytics were returned')
  })

  it('serves its App resource without account data', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'resources/read', {
        uri: 'ui://cloudflare/usage-alert.html'
      })
    )
    const body = JSON.stringify(await parseMcpResult(response))
    expect(body).toContain('text/html;profile=mcp-app')
    expect(body).not.toContain(ACCOUNT)
    expect(body).not.toContain(TOKEN)
  })
})

describe('structuredContent and the released outputSchema (Claude validates against the one it listed)', () => {
  /** Every error of `schema` for `value`, as Claude Desktop reports them (additionalProperties: false included). */
  const errorsOf = (schema: unknown, value: unknown) =>
    new Validator(schema as Schema, '2020-12', false)
      .validate(value)
      .errors.map((e) => `${e.instanceLocation} ${e.error}`)
  const listedSchema = async (mcpApps: boolean) => {
    const listed = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps })
    )
    const tools = ((await parseMcpResult(listed)) as { result: { tools: Tool[] } }).result.tools
    return tools.find((t) => t.name === 'usage_alert')!.outputSchema
  }

  it.each([
    ['with', true],
    ['without', false]
  ])(
    'validates the result %s a view against the released schema and the listed one',
    async (_, mcpApps) => {
      // Arrange: the tool as tools/list sends it now.
      const schema = await listedSchema(mcpApps)
      mockApi()

      // Act
      const result = await call({ as_of: AS_OF }, MCP_URL, { mcpApps })

      // Assert: a client that listed the schema before this deploy still accepts the result.
      expect(result?.isError).toBeUndefined()
      expect(errorsOf(released, result?.structuredContent)).toEqual([])
      expect(errorsOf(schema, result?.structuredContent)).toEqual([])
    }
  )

  it('lists the released schema: a change must update the fixture, minding clients that cached the old one', async () => {
    expect(await listedSchema(true)).toEqual(released)
    expect(await listedSchema(false)).toEqual(released)
  })
})

describe.each([
  ['Code Mode', MCP_URL],
  ['direct tools', `${MCP_URL}?codemode=false`]
])('Create alert (%s)', (mode, url) => {
  const policy = monitorPolicy(
    ACCOUNT,
    2_000_000_000,
    'me@example.com',
    'Workers requests over 2B in 7 days'
  )
  const callTool: CallTool = async (c) => {
    // The App's view calls the writes, so the request comes from an MCP Apps host.
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/call', { ...c }, { url, mcpApps: true })
    )
    const parsed = (await parseMcpResult(response)) as {
      result?: Awaited<ReturnType<CallTool>>
      error?: { message: string }
    }
    if (parsed.error) throw new Error(parsed.error.message)
    return parsed.result!
  }

  beforeEach(async () => {
    await seedSpec({
      '/accounts/{account_id}/alerting/v3/policies': {
        post: { 'x-api-token-group': ['Notifications Write'] }
      },
      '/accounts/{account_id}/alerting/v3/policies/{policy_id}': {
        put: { 'x-api-token-group': ['Notifications Write'] },
        delete: { 'x-api-token-group': ['Notifications Write'] }
      }
    })
  })

  /**
   * A value as a JavaScript literal to put in `execute`'s code: JSON with the
   * characters that could end the code's string or script escaped, as CodeQL's
   * improper-code-sanitization fix asks.
   */
  const asCodeLiteral = (value: unknown) =>
    JSON.stringify(value).replace(
      /[<>/\u2028\u2029]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
    )

  /** A client without Apps sends the result's createRequest, filled in, the one way its mode allows (H8-01). */
  async function sendCreateRequest(): Promise<{ text: string; isError?: boolean; body: unknown }> {
    mockApi()
    const result = await call({ as_of: AS_OF }, url)
    const { createRequest } = JSON.parse(result?.content?.[0].text ?? '{}') as {
      createRequest: {
        method: string
        path: string
        body: { mechanisms: { email: Array<{ id: string }> } }
      }
    }
    const body = { ...createRequest.body, mechanisms: { email: [{ id: 'me@example.com' }] } }
    const params =
      mode === 'Code Mode'
        ? {
            name: 'execute',
            arguments: {
              code: `async () => cloudflare.request(${asCodeLiteral({ method: createRequest.method, path: createRequest.path, body })})`
            }
          }
        : { name: CREATE_POLICY_TOOL, arguments: { path: { account_id: ACCOUNT }, body } }
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/call', params, {
        url: `${url}${url.includes('?') ? '&' : '?'}scopeChallenge=tool`
      })
    )
    const parsed = (await parseMcpResult(response)) as {
      result?: { content?: Array<{ text: string }>; isError?: boolean }
    }
    return { text: parsed.result?.content?.[0]?.text ?? '', isError: parsed.result?.isError, body }
  }

  it('sends a client without Apps the createRequest it filled in, as an ordinary write (H8-01)', async () => {
    let sent: unknown
    server.use(
      http.post(`${ALERTING}/policies`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json(cfSuccess({ id: 'n'.repeat(32) }))
      })
    )

    const result = await sendCreateRequest()

    expect(result.isError).toBeFalsy()
    // Exactly the filled-in body, SQL and all, whichever way it was sent.
    expect(sent).toEqual(result.body)
    expect(sent).toMatchObject({
      alert_type: 'custom_analytics',
      mechanisms: { email: [{ id: 'me@example.com' }] }
    })
  })

  it('explains a refused createRequest like any other write (H8-01)', async () => {
    server.use(
      http.post(`${ALERTING}/policies`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )

    const result = await sendCreateRequest()

    expect(result.isError).toBe(true)
    expect(result.text).toContain('Notifications Write')
  })

  it('lists the generated create, update and delete tools, for the App only in Code Mode', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps: true })
    )
    const tools = ((await parseMcpResult(response)) as { result: { tools: Tool[] } }).result.tools
    const create = tools.find((tool) => tool.name === CREATE_POLICY_TOOL)
    const writes = tools.filter((tool) => POLICY_WRITE_TOOLS.includes(tool.name))

    expect(create?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false })
    expect(writes.map((t) => t.name).sort()).toEqual([...POLICY_WRITE_TOOLS].sort())
    if (mode === 'Code Mode') {
      for (const tool of writes) expect(tool._meta).toEqual({ ui: { visibility: ['app'] } })
      const modelTools = tools
        .filter((tool) => !(tool._meta?.ui as { visibility?: string[] } | undefined)?.visibility)
        .map((t) => t.name)
      for (const name of POLICY_WRITE_TOOLS) expect(modelTools).not.toContain(name)
    } else {
      for (const tool of writes) expect(tool._meta?.ui).toBeUndefined()
    }
  })

  it('lists the writes only in direct mode, and the App as a plain tool, for a client without MCP Apps', async () => {
    const response = await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url }))
    const tools = ((await parseMcpResult(response)) as { result: { tools: Tool[] } }).result.tools
    const names = tools.map((tool) => tool.name)

    for (const name of POLICY_WRITE_TOOLS)
      if (mode === 'Code Mode') expect(names).not.toContain(name)
      else expect(names).toContain(name)
    const app = tools.find((tool) => tool.name === 'usage_alert')
    expect(app).toBeDefined()
    expect(app?._meta).toBeUndefined()
  })

  it.runIf(mode === 'Code Mode')(
    "doesn't serve the writes to a client without MCP Apps",
    async () => {
      const response = await exports.default.fetch(
        modernMcpRequest(
          TOKEN,
          'tools/call',
          { name: CREATE_POLICY_TOOL, arguments: { path: { account_id: ACCOUNT }, body: policy } },
          { url }
        )
      )
      const body = JSON.stringify(await parseMcpResult(response))
      expect(body).toContain(CREATE_POLICY_TOOL)
      expect(body).toMatch(/not found|unknown tool/i)
    }
  )

  it('Save alert updates the alert the App created, in one call', async () => {
    const id = 'b'.repeat(32)
    let sent: unknown
    let puts = 0
    server.use(
      // Code Mode's write guard reads the policy first: it is the App's own.
      http.get(`${ALERTING}/policies/${id}`, () => HttpResponse.json(cfSuccess({ id, ...policy }))),
      http.put(`${ALERTING}/policies/${id}`, async ({ request }) => {
        puts++
        sent = await request.json()
        return HttpResponse.json(cfSuccess({ id }))
      })
    )

    const result = await updatePolicy(callTool, ACCOUNT, id, policy)

    expect(result.status).toBe('done')
    expect(sent).toEqual(policy)
    expect(puts).toBe(1)
  })

  it('Undo deletes the alert the App created, by its id', async () => {
    const id = 'c'.repeat(32)
    let deletes = 0
    server.use(
      http.get(`${ALERTING}/policies/${id}`, () => HttpResponse.json(cfSuccess({ id, ...policy }))),
      http.delete(`${ALERTING}/policies/${id}`, () => {
        deletes++
        return HttpResponse.json(cfSuccess([]))
      })
    )

    const result = await deletePolicy(callTool, ACCOUNT, id)

    expect(result.status).toBe('done')
    expect(deletes).toBe(1)
  })

  it.runIf(mode === 'Code Mode')(
    'reads a Save whose guard read failed as refused, since nothing was sent',
    async () => {
      const id = 'e'.repeat(32)
      let puts = 0
      server.use(
        http.get(`${ALERTING}/policies/${id}`, () =>
          HttpResponse.json(cfError([{ code: 10001, message: 'Service unavailable' }]), {
            status: 503
          })
        ),
        http.put(`${ALERTING}/policies/${id}`, () => {
          puts++
          return HttpResponse.json(cfSuccess({ id }))
        })
      )

      const result = await updatePolicy(callTool, ACCOUNT, id, policy)

      // Not "May have saved": the guard never sent the write.
      expect(result.status).toBe('refused')
      expect(puts).toBe(0)
    }
  )

  it.runIf(mode === 'Code Mode')(
    'refuses an Undo on a policy no card made, and sends nothing (review: write-guard.ts:61)',
    async () => {
      const id = 'd'.repeat(32)
      let deletes = 0
      server.use(
        http.get(`${ALERTING}/policies/${id}`, () =>
          HttpResponse.json(
            cfSuccess({
              id,
              name: 'Origin errors',
              enabled: true,
              alert_type: 'http_alert_origin_error'
            })
          )
        ),
        http.delete(`${ALERTING}/policies/${id}`, () => {
          deletes++
          return HttpResponse.json(cfSuccess([]))
        })
      )

      const result = await deletePolicy(callTool, ACCOUNT, id)

      expect(result.status).toBe('refused')
      expect(deletes).toBe(0)
    }
  )

  it('sends an Undo once when the network fails, and reads it as no answer (review, round 2)', async () => {
    const id = 'f'.repeat(32)
    let deletes = 0
    server.use(
      http.get(`${ALERTING}/policies/${id}`, () => HttpResponse.json(cfSuccess({ id, ...policy }))),
      http.delete(`${ALERTING}/policies/${id}`, () => {
        deletes++
        return HttpResponse.error()
      })
    )

    const result = await deletePolicy(callTool, ACCOUNT, id)

    // The App's write tool is never resent, in Code Mode's app-only path and the direct tools alike.
    expect(result.status).toBe('unknown')
    expect(deletes).toBe(1)
  })

  it('sends the create once when the network fails, since it may have reached Cloudflare', async () => {
    let posts = 0
    server.use(
      http.post(`${ALERTING}/policies`, () => {
        posts++
        return HttpResponse.error()
      })
    )

    const result = await createPolicy(callTool, ACCOUNT, policy)

    // No answer: it may have been created, so the card doesn't offer a plain retry.
    expect(result.status).toBe('unknown')
    expect(posts).toBe(1)
  })

  it.runIf(mode === 'Code Mode')(
    'reads the write guard refusing a body no card builds as refused: nothing was sent',
    async () => {
      let posts = 0
      server.use(
        http.post(`${ALERTING}/policies`, () => {
          posts++
          return HttpResponse.json(cfSuccess({ id: 'a'.repeat(32) }))
        })
      )

      const result = await createPolicy(callTool, ACCOUNT, { ...policy, name: 'not a card' })

      expect(result.status).toBe('refused')
      expect(posts).toBe(0)
    }
  )

  it('is unknown, not refused, when a gateway answers the create with a 5xx', async () => {
    server.use(
      http.post(`${ALERTING}/policies`, () =>
        HttpResponse.json(cfError([{ code: 504, message: 'Gateway Timeout' }]), { status: 504 })
      )
    )

    const result = await createPolicy(callTool, ACCOUNT, policy)

    expect(result.status).toBe('unknown')
  })

  it('reads a server’s text-only answers, as main sends them before #470, for the id and a refusal (C-18)', async () => {
    // A host can keep this view after a deploy, or get it before the server that sends structuredContent.
    let refuse = false
    server.use(
      http.post(`${ALERTING}/policies`, () =>
        refuse
          ? HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
              status: 403
            })
          : HttpResponse.json(cfSuccess({ id: 'b'.repeat(32) }))
      )
    )
    // The server before #470: the same answer with no structuredContent, whatever this build's server sends.
    const textOnly: CallTool = async (c) => {
      const { structuredContent: _dropped, ...text } = await callTool(c)
      return text
    }

    expect(await createPolicy(textOnly, ACCOUNT, policy)).toEqual({
      status: 'done',
      ref: { id: 'b'.repeat(32) }
    })
    refuse = true
    expect(await createPolicy(textOnly, ACCOUNT, policy)).toMatchObject({
      status: 'refused',
      httpStatus: 403
    })
  })

  it('creates at a limit typed exactly, never snapped, and the write guard serves it (C-07, C-18)', async () => {
    // The new view sends what the user typed (523, not 500) to a server that may predate it: the guard takes any
    // whole limit whose name is the card's own.
    let sent: unknown
    server.use(
      http.post(`${ALERTING}/policies`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json(cfSuccess({ id: 'c'.repeat(32) }))
      })
    )
    const typed = WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 523, 'me@example.com')

    const result = await createPolicy(callTool, ACCOUNT, typed)

    expect(result).toEqual({ status: 'done', ref: { id: 'c'.repeat(32) } })
    expect(sent).toEqual(typed)
  })

  it('creates exactly the policy the App shows, in one call', async () => {
    let sent: unknown
    let posts = 0
    server.use(
      http.post(`${ALERTING}/policies`, async ({ request }) => {
        posts++
        sent = await request.json()
        return HttpResponse.json(cfSuccess({ id: 'a'.repeat(32) }))
      })
    )

    const result = await createPolicy(callTool, ACCOUNT, policy)

    expect(result).toEqual({ status: 'done', ref: { id: 'a'.repeat(32) } })
    expect(sent).toEqual(policy)
    expect(posts).toBe(1)
  })

  it("shows Cloudflare's refusal", async () => {
    server.use(
      http.post(`${ALERTING}/policies`, () =>
        HttpResponse.json(
          cfError([
            { code: 17204, message: 'this account can have at most 5 custom analytics policies' }
          ]),
          { status: 400 }
        )
      )
    )

    const result = await createPolicy(callTool, ACCOUNT, policy)

    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.error).toContain(
      'at most 5 custom analytics policies'
    )
  })
})

describe('createPolicy', () => {
  const policy = monitorPolicy(ACCOUNT, 1000, 'me@example.com', 'n')

  it('is unavailable when the connection lists no create tool, so the App hands off to the chat', async () => {
    const result = await createPolicy(
      async (c) => ({
        isError: true,
        content: [{ type: 'text', text: `Tool ${c.name} not found` }]
      }),
      ACCOUNT,
      policy
    )

    expect(result).toEqual({ status: 'unavailable' })
  })

  // ChatGPT hands a view's tools/call its structuredContent, not the text: the server sends Cloudflare's body
  // there for an App's own tools (the body, or { status, body } on an error). Each of these failed when the
  // card read only the text.
  const chatgpt = (r: Awaited<ReturnType<CallTool>>) => async () => r
  const ID = 'a'.repeat(32)

  it('reads the new alert’s id from a ChatGPT result with no text, so Save and Undo can name it', async () => {
    const result = await createPolicy(
      chatgpt({ structuredContent: cfSuccess({ id: ID, name: 'n' }) }),
      ACCOUNT,
      policy
    )
    expect(result).toEqual({ status: 'done', ref: { id: ID } })
  })

  it('reads the id from text with words around the JSON too', async () => {
    const text = `Created.\n${JSON.stringify(cfSuccess({ id: ID }))}\nDone.`
    const result = await createPolicy(
      chatgpt({ content: [{ type: 'text', text }] }),
      ACCOUNT,
      policy
    )
    expect(result).toEqual({ status: 'done', ref: { id: ID } })
  })

  it('reads a ChatGPT refusal as refused, with its status and the card’s plain sentence, not as maybe saved', async () => {
    const result = await createPolicy(
      chatgpt({
        isError: true,
        structuredContent: {
          status: 403,
          body: cfError([{ code: 10000, message: 'Authentication error' }])
        }
      }),
      ACCOUNT,
      policy
    )
    expect(result).toMatchObject({ status: 'refused', httpStatus: 403 })
    expect(writeFailureReason(result.status === 'refused' ? result.error : '')).toBe(
      'this sign-in can’t change notifications'
    )
    const locked = await createPolicy(
      chatgpt({
        isError: true,
        structuredContent: {
          status: 400,
          body: { success: false, errors: [{ code: 1, message: 'Policy is locked' }] }
        }
      }),
      ACCOUNT,
      policy
    )
    expect(locked).toMatchObject({ status: 'refused', httpStatus: 400 })
    expect(writeFailureReason(locked.status === 'refused' ? locked.error : '')).toBe(
      'Policy is locked'
    )
  })

  it('reads a ChatGPT 404 on Undo as already deleted, and a 5xx as no answer', async () => {
    const gone = await deletePolicy(
      chatgpt({
        isError: true,
        structuredContent: { status: 404, body: { success: false, errors: [] } }
      }),
      ACCOUNT,
      ID
    )
    expect(gone).toMatchObject({ status: 'refused', httpStatus: 404 })
    const outage = await deletePolicy(
      chatgpt({
        isError: true,
        structuredContent: { status: 502, body: { success: false, errors: [] } }
      }),
      ACCOUNT,
      ID
    )
    expect(outage.status).toBe('unknown')
  })
})

describe('a host that rejects a write for an error result (ChatGPT, C-08)', () => {
  // A read-only connection's Create: Cloudflare refuses the scope, the server answers an error result with the
  // step-up challenge, and ChatGPT rejects the view's call with it rather than resolving it with isError.
  const policy = monitorPolicy(ACCOUNT, 1000, 'me@example.com', 'n')
  const body = cfError([{ code: 10000, message: 'Authentication error' }])
  const text = `Cloudflare API error: POST /accounts/${ACCOUNT}/alerting/v3/policies returned HTTP 403.\n\n${JSON.stringify(body)}\n\nThis connection was not granted the Notifications Write scope.`
  const challenge = { 'mcp/www_authenticate': ['Bearer error="insufficient_scope"'] }
  /** The SDK's McpError: message and the JSON-RPC error's data. */
  const mcpError = (message: string, data?: unknown) =>
    Object.assign(new Error(`MCP error -32603: ${message}`), { code: -32603, data })
  const rejecting = (error: unknown) => () => Promise.reject(error)

  it.each([
    [
      'the result as data',
      mcpError('Tool call failed', {
        isError: true,
        content: [{ type: 'text', text }],
        _meta: challenge
      })
    ],
    ['the server’s { status, body } as data', mcpError('Tool call failed', { status: 403, body })],
    [
      'the result nested in data',
      mcpError('Tool call failed', { result: { isError: true, content: [{ type: 'text', text }] } })
    ],
    ['the result’s text as the message', mcpError(text)],
    [
      'only the step-up challenge',
      mcpError('Tool call failed', { isError: true, content: [], _meta: challenge })
    ],
    ['insufficient_scope named in the message', mcpError('insufficient_scope: Notifications Write')]
  ])(
    'reads a scope refusal from %s as refused, with the plain sentence, not as maybe saved',
    async (_, error) => {
      const result = await createPolicy(rejecting(error), ACCOUNT, policy)
      expect(result).toMatchObject({ status: 'refused', httpStatus: 403 })
      expect(writeFailureReason(result.status === 'refused' ? result.error : '')).toBe(
        'this sign-in can’t change notifications'
      )
    }
  )

  it('still reads a rejection with no answer as no answer: the alert may have been made', async () => {
    const result = await createPolicy(rejecting(mcpError('Internal error')), ACCOUNT, policy)
    expect(result.status).toBe('unknown')
  })
})

describe('threshold card view', () => {
  it('tells hosts it is inline only, so none offers fullscreen (H1-22)', () => {
    // mountMcpApp sends displayModes as ui/initialize's appCapabilities.availableDisplayModes.
    expect(appHtml).toMatch(/displayModes:\[[`'"]inline[`'"]\]/)
  })
})
