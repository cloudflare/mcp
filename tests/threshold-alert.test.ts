import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CALENDAR_MONTH,
  deriveModel,
  measured,
  replayEmails,
  type Day
} from '../src/threshold-alert/model'
import {
  PRESETS,
  WORKERS_REQUESTS_BILLING,
  WORKERS_REQUESTS_MONITOR,
  billingUsagePolicyFor,
  monitorPolicy,
  recogniseAmong
} from '../src/threshold-alert/presets'
import { createPolicy, type CallTool } from '../src/threshold-alert/create'
import { historyWindows } from '../src/workers-usage-alert/history'
import { USAGE_ALERT_TOOL_CONFIG, USAGE_METRICS } from '../src/usage-alert/contract'
import { MCP_APPS } from '../src/mcp-apps/registry'
import { API_BASE, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'
import { ROUTING_PROMPTS } from './fixtures/threshold-alert-prompts'

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const TOKEN = 'threshold-alert-token'
const ALERTING = `${API_BASE}/accounts/${ACCOUNT}/alerting/v3`
const AS_OF = '2026-11-19'

const days = (values: number[], from: string): Day[] =>
  values.map((n, i) => [new Date(Date.parse(from) + i * 864e5).toISOString().slice(0, 10), n])

describe('monthly cadence', () => {
  it('measures the total since the month began, starting again each month', () => {
    const d = days([5, 5, 5, 1, 1], '2026-10-30')
    expect([...measured(d, CALENDAR_MONTH)]).toEqual([
      ['2026-10-30', 5],
      ['2026-10-31', 10],
      ['2026-11-01', 5],
      ['2026-11-02', 6],
      ['2026-11-03', 7]
    ])
  })

  it('replays one email the day a month passes the line, and none again that month', () => {
    const d = days([...Array(31).fill(10), ...Array(30).fill(2)], '2026-10-01')
    const sent = replayEmails(d, measured(d, CALENDAR_MONTH), 100, CALENDAR_MONTH)
    expect(sent).toEqual([{ date: '2026-10-10', first: true }])
  })

  it('draws calendar months, the current one estimated to its end', () => {
    const m = deriveModel(days(Array(50).fill(1000), '2026-10-01'), '2026-11-20', CALENDAR_MONTH)
    expect(m.weeks.map((w) => [w.start, w.length, w.partial])).toEqual([
      ['2026-10-01', 31, false],
      ['2026-11-01', 30, false]
    ])
    expect(m.weeks[1]).toMatchObject({ daysActual: 19, daysEstimate: 11, total: 30_000 })
    expect(m.current).toBe(19_000)
    expect(m.typical).toBeCloseTo(30_437.5)
  })

  it('suggests a tenth above the busiest month, so no month in the history would have emailed', () => {
    // 89 days from Aug 22: August is cut, September and October are whole.
    const d = days(
      [
        ...Array(10).fill(1000),
        ...Array(30).fill(1000),
        ...Array(31).fill(2000),
        ...Array(18).fill(1000)
      ],
      '2026-08-22'
    )
    const m = deriveModel(d, AS_OF, CALENDAR_MONTH)
    expect(m.weeks[0]).toMatchObject({ start: '2026-08-01', partial: true })
    expect(m.peak).toBe(62_000)
    expect(m.suggested).toBe(70_000)
    expect(replayEmails(d, m.rolling, m.suggested!, CALENDAR_MONTH)).toEqual([])
  })

  it('counts a month the window cuts as far as it was read, and this month projected to its end', () => {
    const cut = days([...Array(10).fill(9000), ...Array(79).fill(100)], '2026-08-22')
    const m = deriveModel(cut, AS_OF, CALENDAR_MONTH)
    expect(m.peak).toBe(90_000)
    expect(replayEmails(cut, m.rolling, m.suggested!, CALENDAR_MONTH)).toEqual([])

    const rising = days([...Array(71).fill(100), ...Array(18).fill(3000)], '2026-08-22')
    expect(deriveModel(rising, AS_OF, CALENDAR_MONTH).peak).toBe(90_000)
  })

  it('draws a week or month the window cuts at the days it read, never scaled to a whole one (H3-02)', () => {
    // 89 days from a Wednesday: the oldest week has 5 days of 40, the rest 7 days of 40.
    const weekly = deriveModel(days(Array(89).fill(40), '2026-08-05'), '2026-11-02')
    const [cut] = weekly.weeks
    expect(cut).toMatchObject({ partial: true, daysActual: 5, actual: 200, total: 200 })
    expect(cut.total).toBeLessThan(weekly.peak)
    // A month cut at the 22nd: 10 days of 1,000, not 31.
    const monthly = deriveModel(days(Array(89).fill(1000), '2026-08-22'), AS_OF, CALENDAR_MONTH)
    expect(monthly.weeks[0]).toMatchObject({ partial: true, daysActual: 10, total: 10_000 })
  })

  it('opens the line above every bar the chart draws, this month’s estimate included', () => {
    const m = deriveModel(
      days([...Array(61).fill(100), ...Array(19).fill(1000)], '2026-09-01'),
      '2026-11-20',
      CALENDAR_MONTH
    )
    const tallest = Math.max(...m.weeks.map((w) => w.total))
    expect(m.suggested).toBeGreaterThanOrEqual(tallest * 1.1)
  })

  it('starts this month at 0 on its first day', () => {
    const m = deriveModel(days(Array(31).fill(10), '2026-10-01'), '2026-11-01', CALENDAR_MONTH)
    expect(m.current).toBe(0)
  })
})

describe('presets', () => {
  it('builds the monitor exactly as the Workers usage alert always has', () => {
    expect(WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 5, 'a@example.com')).toEqual(
      monitorPolicy(ACCOUNT, 5, 'a@example.com', 'Workers requests over 5 in 7 days')
    )
    expect(monitorPolicy(ACCOUNT, 5, 'a@example.com', 'n')).toMatchObject({
      alert_type: 'custom_analytics',
      alert_interval: '168h',
      filters: { alert_trigger_preferences_value: ['5'], execution_interval: ['1h'] }
    })
  })

  it('builds the billing alert the dashboard’s Usage Based Billing form sends', () => {
    expect(billingUsagePolicyFor('worker_requests', 50_000_000, 'a@example.com', 'n')).toEqual({
      name: 'n',
      alert_type: 'billing_usage_alert',
      enabled: true,
      filters: { product: ['worker_requests'], limit: ['50000000'] },
      mechanisms: { email: [{ id: 'a@example.com' }] }
    })
  })

  it('recognises each preset’s policies, and nothing else', () => {
    const presets = Object.values(PRESETS)
    expect(
      recogniseAmong(presets, {
        target: 'alerting_policy',
        alert_type: 'billing_usage_alert',
        filters: { product: ['worker_requests'], limit: ['7'] }
      })
    ).toEqual({ kind: 'billing', limit: 7 })
    expect(
      recogniseAmong(presets, {
        target: 'alerting_policy',
        alert_type: 'custom_analytics',
        filters: {
          selectors: ['SELECT 1 FROM events.workersInvocations'],
          alert_trigger_preferences_value: ['9']
        }
      })
    ).toEqual({ kind: 'monitor', limit: 9 })
    // Another product's billing alert isn't a Workers one.
    expect(
      recogniseAmong([WORKERS_REQUESTS_BILLING, WORKERS_REQUESTS_MONITOR], {
        target: 'alerting_policy',
        alert_type: 'billing_usage_alert',
        filters: { product: ['r2_storage'], limit: ['7'] }
      })
    ).toBeNull()
    expect(
      recogniseAmong(presets, {
        target: 'alerting_policy',
        alert_type: 'billing_budget_alert',
        filters: { total_spend_dollars: ['5'] }
      })
    ).toBeNull()
  })

  it('builds one App over the presets, writing with its presets’ generated tools', () => {
    const tools = [...new Set(Object.values(PRESETS).map((p) => p.toolName))]
    expect(tools).toEqual(['usage_alert'])
    const app = MCP_APPS.find((a) => a.tool.name === 'usage_alert')
    const writes = Object.values(PRESETS).flatMap((p) => p.target.tools)
    expect(app?.appTools.map((t) => t.name).sort()).toEqual([...new Set(writes)].sort())
  })

  it('serves usage_alert and no spend_policy App, and nothing points at one (R1-09b)', () => {
    // Other Apps (the Worker diagram, D1 Studio) share the registry once merged: name only these.
    const names = MCP_APPS.map((a) => a.tool.name)
    expect(names).toContain('usage_alert')
    expect(names).not.toContain('spend_policy')
    expect(USAGE_ALERT_TOOL_CONFIG.description).not.toContain('spend_policy')
  })

  it('lists usage_alert with a required metric and one output schema per metric', () => {
    const app = MCP_APPS.find((a) => a.tool.name === 'usage_alert')
    expect(app?.tool.inputSchema).toMatchObject({
      type: 'object',
      required: ['metric'],
      properties: { metric: { enum: [...USAGE_METRICS] } }
    })
    const output = app?.tool.outputSchema as {
      type?: string
      anyOf?: Array<unknown>
      oneOf?: Array<unknown>
    }
    expect(output.type).toBe('object')
    expect((output.anyOf ?? output.oneOf)?.length).toBe(USAGE_METRICS.length)
  })
})

describe('routing', () => {
  const usage = USAGE_ALERT_TOOL_CONFIG.description

  it('has prompts that should and shouldn’t reach each tool and argument', () => {
    for (const metric of USAGE_METRICS) {
      expect(
        ROUTING_PROMPTS.filter((p) => p.route === `usage_alert:${metric}`).length
      ).toBeGreaterThanOrEqual(3)
    }
    expect(
      ROUTING_PROMPTS.filter((p) => p.route === 'dashboard:spending_limit').length
    ).toBeGreaterThanOrEqual(3)
    expect(ROUTING_PROMPTS.filter((p) => p.route === 'none').length).toBeGreaterThanOrEqual(2)
  })

  it('names an example prompt for each metric, next to the metric', () => {
    expect(usage).toMatch(/`workers_requests_last_7_days`:[^`]*way out of hand/)
    expect(usage).toMatch(/`workers_requests_billing_period`:[^`]*bill passes 50M requests/)
    expect(usage).toMatch(/`r2_storage_billing_period`:[^`]*R2 storage passes 1 TB/)
  })

  it('says usage_alert never blocks or measures dollars, and sends dollar limits to the dashboard (R1-09c)', () => {
    expect(usage).toMatch(/never blocks traffic/)
    expect(usage).toMatch(/not dollar cost/)
    expect(usage).toContain(
      'Don’t offer it for a bill, budget or charges without a request count or storage amount.'
    )
    expect(usage).toMatch(/Don’t call it to shut off, pause, cap/)
    expect(usage).toContain(
      'Nothing stops Workers at a request count or an amount of storage, so say that instead.'
    )
    expect(usage).toContain('the alert is for request counts and storage, not dollars')
    expect(usage).toContain('don’t turn one into requests or storage')
    expect(usage).toContain(
      'For a dollar limit, tell the user to set a spending limit in the Cloudflare dashboard.'
    )
    expect(usage).not.toMatch(/spend.policies|spendPolicies|spend_policy/i)
  })

  it('routes “is there a way to get told” questions about spikes without steering away from other tools', () => {
    expect(usage).toContain('is there a way to get told')
    expect(usage).not.toMatch(/searching the web|rather than/)
  })
})

describe.each([
  ['Code Mode', MCP_URL],
  ['direct tools', `${MCP_URL}?codemode=false`]
])('usage_alert, metric workers_requests_billing_period (%s)', (_mode, url) => {
  let graphqlCalls = 0
  beforeEach(async () => {
    graphqlCalls = 0
    await seedSpec({
      '/accounts/{account_id}/alerting/v3/available_alerts': {
        get: { 'x-api-token-group': ['Notifications Read'] }
      },
      '/accounts/{account_id}/alerting/v3/policies': {
        get: { 'x-api-token-group': ['Notifications Read'] },
        post: { 'x-api-token-group': ['Notifications Write'] }
      }
    })
    mockIdentityProbe({ accounts: [{ id: ACCOUNT, name: 'Usage Co' }] })
    const windows = historyWindows(AS_OF)
    server.use(
      http.post(`${API_BASE}/graphql`, () => {
        graphqlCalls++
        const account = Object.fromEntries(
          windows.map((w, i) => {
            const rows = []
            for (let t = Date.parse(w.start); t <= Date.parse(w.end); t += 864e5)
              rows.push({
                sum: { requests: 1_000_000 },
                dimensions: { date: new Date(t).toISOString().slice(0, 10) }
              })
            return [`w${i}`, rows]
          })
        )
        return HttpResponse.json({ data: { viewer: { accounts: [account] } } })
      }),
      http.get(`${ALERTING}/available_alerts`, () =>
        HttpResponse.json(
          cfSuccess({
            Billing: [{ type: 'billing_usage_alert' }, { type: 'billing_budget_alert' }]
          })
        )
      ),
      http.get(`${ALERTING}/policies`, () =>
        HttpResponse.json(
          cfSuccess([
            {
              id: 'p1',
              name: 'Workers above 4B',
              enabled: true,
              alert_type: 'billing_usage_alert',
              filters: { product: ['worker_requests'], limit: ['4000000000'] }
            },
            {
              id: 'p2',
              name: 'Workers spike',
              enabled: true,
              alert_type: 'custom_analytics',
              filters: {
                selectors: ['SELECT COUNT(*) AS value FROM events.workersInvocations'],
                alert_trigger_preferences_value: ['9000000']
              }
            },
            { id: 'p3', name: 'budget', enabled: true, alert_type: 'billing_budget_alert' }
          ])
        )
      )
    )
  })

  afterEach(async () => {
    await clearSpec()
    await clearKv(env.OAUTH_KV)
  })

  async function call(args: Record<string, unknown>) {
    const response = await exports.default.fetch(
      modernMcpRequest(
        TOKEN,
        'tools/call',
        {
          name: 'usage_alert',
          arguments: { metric: 'workers_requests_billing_period', ...args }
        },
        { url }
      )
    )
    return (
      (await parseMcpResult(response)) as {
        result?: { isError?: boolean; structuredContent?: Record<string, unknown> }
      }
    ).result
  }

  it('previews a monthly billing usage alert on the same 89 days', async () => {
    const result = await call({ as_of: AS_OF })

    expect(result?.isError).toBeUndefined()
    expect(graphqlCalls).toBe(1)
    expect(result?.structuredContent).toMatchObject({
      kind: 'usage_alert:workers_requests_billing_period',
      accountId: ACCOUNT,
      alertAvailable: true,
      existingAlerts: [
        { id: 'p1', kind: 'billing', limit: 4_000_000_000 },
        { id: 'p2', kind: 'monitor', limit: 9_000_000 }
      ],
      otherPolicies: { billing_budget_alert: 1 },
      // 1M a day: November so far is 18M; October is the busiest whole month, and a tenth above it rounds up to 36M on a 2M step.
      summary: { thisMonth: 18_000_000, busiestMonth: 31_000_000, suggestedLimit: 36_000_000 }
    })
    expect((result?.structuredContent?.days as unknown[]).length).toBe(89)
  })

  it('starts the threshold at a number the user named', async () => {
    const result = await call({ as_of: AS_OF, limit: 50_000_000 })
    expect(result?.structuredContent).toMatchObject({
      limitNamed: true,
      summary: { suggestedLimit: 50_000_000 }
    })
  })

  it('marks only a line at exactly the named number as named, so only it loses the card’s “~” (R-13)', async () => {
    expect((await call({ as_of: AS_OF }))?.structuredContent).toMatchObject({ limitNamed: false })
    expect((await call({ as_of: AS_OF, limit: 10_000 }))?.structuredContent).toMatchObject({
      limitNamed: false
    })
  })

  it('keeps a named number below the busiest month, such as the included requests, and says it would email', async () => {
    const result = await call({ as_of: AS_OF, limit: 10_000_000 })
    // A billing alert crosses its number once a period; October's 31M passes 10M.
    expect(result?.structuredContent).toMatchObject({ summary: { suggestedLimit: 10_000_000 } })
    expect(JSON.stringify(result?.structuredContent?.limitations)).toContain(
      'would email in a month like it'
    )
  })

  it('keeps a named number above the line’s range, with no correction to lead with (R1-03)', async () => {
    // 1M a day: the line reaches 100 times the busiest bar, about 3.1B; 50B is far above it.
    const result = await call({ as_of: AS_OF, limit: 50_000_000_000 })
    expect(result?.structuredContent).toMatchObject({
      summary: { suggestedLimit: 50_000_000_000 }
    })
    expect(JSON.stringify(result?.structuredContent?.limitations)).not.toContain(
      'not at the number named'
    )
  })

  it('says so when a named number is below the lowest the line reaches', async () => {
    const result = await call({ as_of: AS_OF, limit: 10_000 })
    const suggested = (result?.structuredContent?.summary as { suggestedLimit: number })
      .suggestedLimit
    expect(suggested).toBeGreaterThan(10_000)
    expect(JSON.stringify(result?.structuredContent?.limitations)).toContain(
      'not the number named (10,000)'
    )
  })

  it('creates exactly the billing policy the card shows, with the same generated tool', async () => {
    let sent: unknown
    server.use(
      http.post(`${ALERTING}/policies`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json(cfSuccess({ id: 'd'.repeat(32) }))
      })
    )
    const callTool: CallTool = async (c) => {
      const response = await exports.default.fetch(
        modernMcpRequest(TOKEN, 'tools/call', { ...c }, { url, mcpApps: true })
      )
      return ((await parseMcpResult(response)) as { result: Awaited<ReturnType<CallTool>> }).result
    }
    const policy = WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 50_000_000, 'me@example.com')

    const result = await createPolicy(callTool, ACCOUNT, policy)

    expect(result).toEqual({ status: 'done', ref: { id: 'd'.repeat(32) } })
    expect(sent).toEqual({
      name: 'Billed Workers requests over 50M',
      alert_type: 'billing_usage_alert',
      enabled: true,
      filters: { product: ['worker_requests'], limit: ['50000000'] },
      mechanisms: { email: [{ id: 'me@example.com' }] }
    })
  })

  it('serves the app-only writes only with a body a card builds (Code Mode); the direct tools serve any', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${ALERTING}/policies`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(cfSuccess({ id: 'e'.repeat(32) }))
      })
    )
    // Not a card's body: an account-wide budget alert, and a billing alert whose name hides its limit.
    const foreign = [
      {
        name: 'Budget',
        alert_type: 'billing_budget_alert',
        enabled: true,
        filters: { limit: ['1'] },
        mechanisms: { email: [{ id: 'me@example.com' }] }
      },
      {
        ...WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 50_000_000, 'me@example.com'),
        name: 'Billed Workers requests over 1B'
      }
    ]
    const results = []
    for (const body of foreign) {
      const response = await exports.default.fetch(
        modernMcpRequest(
          TOKEN,
          'tools/call',
          { name: 'alerting_policies_create', arguments: { path: { account_id: ACCOUNT }, body } },
          { url, mcpApps: true }
        )
      )
      results.push(((await parseMcpResult(response)) as { result: { isError?: boolean } }).result)
    }
    if (url === MCP_URL) {
      expect(results.map((r) => r.isError)).toEqual([true, true])
      expect(JSON.stringify(results[0])).toContain('only with the bodies those views send')
      expect(sent).toEqual([])
    } else {
      expect(results.map((r) => r.isError)).toEqual([undefined, undefined])
      expect(sent).toEqual(foreign)
    }
  })

  it('serves the usage_alert App resource, the shared view', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'resources/read', {
        uri: 'ui://cloudflare/usage-alert.html'
      })
    )
    expect(JSON.stringify(await parseMcpResult(response))).toContain('text/html;profile=mcp-app')
  })
})
