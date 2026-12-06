import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { historyWindows } from '../src/threshold-alert/history'
import { ALIAS_LIMIT, MAX_STORAGE_QUERIES } from '../src/r2-storage-alert/read'
import { recogniseAmong, R2_STORAGE_BILLING, PRESETS } from '../src/threshold-alert/presets'
import { exactNumber, policyNumber } from '../src/threshold-alert/units'
import { createPolicy, type CallTool } from '../src/threshold-alert/create'
import { API_BASE, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const TOKEN = 'r2-storage-alert-token'
const ALERTING = `${API_BASE}/accounts/${ACCOUNT}/alerting/v3`
const AS_OF = '2026-11-19'
const TB = 1e12

describe('units', () => {
  it('names a byte threshold in decimal units, as R2 bills, never localized', () => {
    expect(policyNumber(1.5 * TB, 'bytes')).toBe('1.5 TB')
    expect(policyNumber(250e9, 'bytes')).toBe('250 GB')
    expect(policyNumber(1_350_000_000, 'count')).toBe('1.35B')
    expect(exactNumber(2 * TB, 'bytes')).toBe('2,000,000,000,000 bytes (2 TB)')
  })
})

describe('r2-storage-billing preset', () => {
  it('builds the billing alert the dashboard sends for R2 storage, its limit in bytes', () => {
    expect(R2_STORAGE_BILLING.policy(ACCOUNT, 2 * TB, 'a@example.com')).toEqual({
      name: 'Billed R2 storage over 2 TB',
      alert_type: 'billing_usage_alert',
      enabled: true,
      filters: { product: ['r2_storage'], limit: ['2000000000000'] },
      mechanisms: { email: [{ id: 'a@example.com' }] }
    })
    expect(R2_STORAGE_BILLING.name(policyNumber(2 * TB, 'bytes'))).toBe(
      'Billed R2 storage over 2 TB'
    )
  })

  it('recognises R2 storage policies, and not Workers ones', () => {
    expect(
      recogniseAmong(Object.values(PRESETS), {
        target: 'alerting_policy',
        alert_type: 'billing_usage_alert',
        filters: { product: ['r2_storage'], limit: ['5000000000000'] }
      })
    ).toEqual({ kind: 'billing', limit: 5 * TB })
    expect(
      recogniseAmong([R2_STORAGE_BILLING], {
        target: 'alerting_policy',
        alert_type: 'billing_usage_alert',
        filters: { product: ['worker_requests'], limit: ['1'] }
      })
    ).toBeNull()
  })
})

type Row = {
  max: { payloadSize: number; metadataSize: number }
  dimensions: { date: string; bucketName: string }
}

/** Two buckets, each day: 600 GB + 300 GB stored, metadata included. */
const twoBuckets = (date: string): Row[] => [
  { max: { payloadSize: 600e9, metadataSize: 0 }, dimensions: { date, bucketName: 'a' } },
  { max: { payloadSize: 299e9, metadataSize: 1e9 }, dimensions: { date, bucketName: 'b' } }
]

/** Every day of each window the query asks for, as GraphQL returns it: one alias per window. */
const answer = (
  rows: (date: string) => Row[] = twoBuckets,
  variables: Record<string, unknown> = Object.fromEntries(
    historyWindows(AS_OF).flatMap((w, i) => [
      [`s${i}`, w.start],
      [`e${i}`, w.end]
    ])
  )
) => {
  const out: Record<string, Row[]> = {}
  for (let i = 0; typeof variables[`s${i}`] === 'string'; i++) {
    const got: Row[] = []
    for (
      let t = Date.parse(variables[`s${i}`] as string);
      t <= Date.parse(variables[`e${i}`] as string);
      t += 864e5
    )
      got.push(...rows(new Date(t).toISOString().slice(0, 10)))
    // As the API does: rows sorted by date, no more than the alias's limit, so the last days go.
    out[`w${i}`] = got.slice(0, ALIAS_LIMIT)
  }
  return out
}

/** `n` buckets of 1 GB each, every day. */
const buckets = (n: number) => (date: string) =>
  Array.from({ length: n }, (_, b) => ({
    max: { payloadSize: 1e9, metadataSize: 0 },
    dimensions: { date, bucketName: `b${b}` }
  }))

describe.each([
  ['Code Mode', MCP_URL],
  ['direct tools', `${MCP_URL}?codemode=false`]
])('usage_alert, metric r2_storage_billing_period (%s)', (_mode, url) => {
  let graphql: { query?: string; variables?: Record<string, unknown> } | undefined
  let queries: Array<string> = []

  beforeEach(async () => {
    graphql = undefined
    queries = []
    await seedSpec({
      '/accounts/{account_id}/alerting/v3/available_alerts': {
        get: { 'x-api-token-group': ['Notifications Read'] }
      },
      '/accounts/{account_id}/alerting/v3/policies': {
        get: { 'x-api-token-group': ['Notifications Read'] },
        post: { 'x-api-token-group': ['Notifications Write'] }
      }
    })
    mockIdentityProbe({ accounts: [{ id: ACCOUNT, name: 'Storage Co' }] })
    server.use(
      http.post(`${API_BASE}/graphql`, async ({ request }) => {
        graphql = (await request.json()) as typeof graphql
        queries.push(graphql?.query ?? '')
        return HttpResponse.json({
          data: { viewer: { accounts: [answer(twoBuckets, graphql?.variables)] } }
        })
      }),
      http.get(`${ALERTING}/available_alerts`, () =>
        HttpResponse.json(cfSuccess({ Billing: [{ type: 'billing_usage_alert' }] }))
      ),
      http.get(`${ALERTING}/policies`, () =>
        HttpResponse.json(
          cfSuccess([
            {
              id: 'p1',
              name: 'R2 over 5 TB',
              enabled: true,
              alert_type: 'billing_usage_alert',
              filters: { product: ['r2_storage'], limit: ['5000000000000'] }
            },
            {
              id: 'p2',
              name: 'Workers above 4B',
              enabled: true,
              alert_type: 'billing_usage_alert',
              filters: { product: ['worker_requests'], limit: ['4000000000'] }
            }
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
          arguments: { metric: 'r2_storage_billing_period', ...args }
        },
        { url }
      )
    )
    return (
      (await parseMcpResult(response)) as {
        result?: {
          isError?: boolean
          content?: { text?: string }[]
          structuredContent?: Record<string, unknown>
        }
      }
    ).result
  }

  it('reads Standard storage per bucket per day, one alias per range the dataset accepts', async () => {
    await call({ as_of: AS_OF })
    expect(graphql?.query).toContain('r2StorageAdaptiveGroups')
    expect(graphql?.query).toContain('storageClass: "Standard"')
    expect(graphql?.query).toContain('dimensions { date bucketName }')
    expect(graphql?.query).toContain(`limit: ${ALIAS_LIMIT}`)
    // Across its queries, two aliases at most in each.
    const aliases = queries.map((q) => q.match(/r2StorageAdaptiveGroups/g)?.length ?? 0)
    expect(aliases.every((n) => n <= 2)).toBe(true)
    expect(aliases.reduce((a, b) => a + b, 0)).toBe(historyWindows(AS_OF).length)
  })

  it('previews a monthly billing alert on storage averaged as billing averages it', async () => {
    const result = await call({ as_of: AS_OF })

    expect(result?.isError).toBeUndefined()
    // 900 GB stored every day: each day counts 30 GB, so a 31-day October averages 930 GB, and
    // November's 18 days so far 540 GB.
    expect(result?.structuredContent).toMatchObject({
      kind: 'usage_alert:r2_storage_billing_period',
      alertAvailable: true,
      existingAlerts: [{ id: 'p1', kind: 'billing', limit: 5 * TB }],
      otherPolicies: { billing_usage_alert: 1 },
      summary: { storedNow: 900e9, thisMonth: 540e9, busiestMonth: 930e9 }
    })
    const days = result?.structuredContent?.days as [string, number][]
    expect(days).toHaveLength(89)
    expect(days[0][1]).toBe(30e9)
    const { suggestedLimit } = result?.structuredContent?.summary as { suggestedLimit: number }
    expect(suggestedLimit).toBeGreaterThanOrEqual(930e9 * 1.1)
  })

  it('tells the model the card’s name for each amount, so its reply and the card agree (R-13)', async () => {
    const result = await call({ as_of: AS_OF })
    const nextStep = result?.structuredContent?.nextStep as string
    expect(nextStep).toContain('summary.thisMonth is “billed so far”')
    expect(nextStep).toContain('summary.storedNow is “stored now”')
  })

  it('names a replaced amount in bytes and TB for the model', async () => {
    const result = await call({ as_of: AS_OF, limit: 1 })
    expect(JSON.stringify(result?.structuredContent?.limitations)).toContain(
      'not the number named (1 bytes'
    )
  })

  it('reads every day on an account with many buckets, splitting a window whose alias came back full', async () => {
    // The reviewer's case: 100 buckets of 1 GB. A 30-day alias holds 20 days of them, so the last 10 used to read 0.
    let queries = 0
    server.use(
      http.post(`${API_BASE}/graphql`, async ({ request }) => {
        queries += 1
        const { variables } = (await request.json()) as { variables: Record<string, unknown> }
        return HttpResponse.json({
          data: { viewer: { accounts: [answer(buckets(100), variables)] } }
        })
      })
    )
    const result = await call({ as_of: AS_OF })
    expect(result?.isError).toBeUndefined()
    const days = result?.structuredContent?.days as [string, number][]
    expect(days).toHaveLength(89)
    // Each day: 100 GB ÷ 30.
    expect(new Set(days.map(([, n]) => n))).toEqual(new Set([Math.round(100e9 / 30)]))
    // Yesterday's peak, back from the rounded ÷ 30: 100 GB to within 30 bytes.
    const { storedNow } = result?.structuredContent?.summary as { storedNow: number }
    expect(Math.abs(storedNow - 100e9)).toBeLessThan(30)
    expect(JSON.stringify(result?.structuredContent?.limitations)).not.toContain('buckets')
    expect(queries).toBeGreaterThan(1)
  })

  it('reads every day up to 999 buckets, each query moving the read on, and fails at 1,000 after one round (review, rounds 2 and 3)', async () => {
    const read = async (n: number) => {
      let queries = 0
      server.use(
        http.post(`${API_BASE}/graphql`, async ({ request }) => {
          queries += 1
          const { variables } = (await request.json()) as { variables: Record<string, unknown> }
          return HttpResponse.json({
            data: { viewer: { accounts: [answer(buckets(n), variables)] } }
          })
        })
      )
      return { result: await call({ as_of: AS_OF }), queries: () => queries }
    }
    const many = await read(999)
    const days = many.result?.structuredContent?.days as [string, number][]
    expect(days).toHaveLength(89)
    expect(new Set(days.map(([, n]) => n))).toEqual(new Set([Math.round(999e9 / 30)]))
    expect(many.queries()).toBeLessThanOrEqual(MAX_STORAGE_QUERIES)
    // From 1,000 it fails after the first round, at the pace that round shows (review, round 3).
    for (const n of [1000, 1500, 1999]) {
      const tooMany = await read(n)
      expect(tooMany.result?.isError).toBe(true)
      expect(tooMany.result?.content?.[0]?.text).toContain(
        'more R2 buckets than the storage history can be read for'
      )
      expect(tooMany.queries()).toBe(2)
    }
  })

  it('fails the read, rather than reading days as zero, when one day has more buckets than an alias holds', async () => {
    server.use(
      http.post(`${API_BASE}/graphql`, async ({ request }) => {
        const { variables } = (await request.json()) as { variables: Record<string, unknown> }
        return HttpResponse.json({
          data: { viewer: { accounts: [answer(buckets(ALIAS_LIMIT + 1), variables)] } }
        })
      })
    )
    const result = await call({ as_of: AS_OF })
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0]?.text).toContain(
      'more R2 buckets than the storage history can be read for'
    )
  })

  it('is an error, naming the missing analytics permission, when storage cannot be read', async () => {
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({ data: null, errors: [{ message: 'authorization denied' }] })
      )
    )
    const result = await call({ as_of: AS_OF })
    expect(result?.isError).toBe(true)
    expect(result?.content?.[0]?.text).toContain('Account Analytics Read')
  })

  it('creates exactly the R2 storage policy the card shows, with the same generated tool', async () => {
    let sent: unknown
    server.use(
      http.post(`${ALERTING}/policies`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json(cfSuccess({ id: 'e'.repeat(32) }))
      })
    )
    const callTool: CallTool = async (c) => {
      const response = await exports.default.fetch(
        modernMcpRequest(TOKEN, 'tools/call', { ...c }, { url, mcpApps: true })
      )
      return ((await parseMcpResult(response)) as { result: Awaited<ReturnType<CallTool>> }).result
    }
    const policy = R2_STORAGE_BILLING.policy(ACCOUNT, 2 * TB, 'me@example.com')
    expect(await createPolicy(callTool, ACCOUNT, policy)).toEqual({
      status: 'done',
      ref: { id: 'e'.repeat(32) }
    })
    expect(sent).toMatchObject({
      name: 'Billed R2 storage over 2 TB',
      filters: { product: ['r2_storage'], limit: ['2000000000000'] }
    })
  })

  it('serves the usage_alert App resource, the shared view', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'resources/read', { uri: 'ui://cloudflare/usage-alert.html' })
    )
    expect(JSON.stringify(await parseMcpResult(response))).toContain('text/html;profile=mcp-app')
  })
})
