import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { collectWorkerDiagram } from '../../src/worker-diagram/collect'
import { WorkerDiagramSchema } from '../../src/worker-diagram/contract'
import { buildCompactModel, formatBadgeCount } from '../../src/worker-diagram/app/model'
import { ScopeChallenge } from '../../src/scope-challenge'
import { server } from '../setup/msw'
import { API_BASE, cfSuccess } from '../helpers/cloudflare-api'

const ACCOUNT = '00000000000000000000000000000001'
const WORKER = 'split-worker'
const STABLE = '20000000-0000-4000-8000-000000000001'
const CANARY = '20000000-0000-4000-8000-000000000002'
const DATE = '2026-11-10T00:00:00.000Z'
const account = `/accounts/${ACCOUNT}`
const script = `${account}/workers/scripts/${WORKER}`
const shared = { type: 'service', name: 'AUTH', service: 'auth-worker' }
const canaryOnly = { type: 'r2_bucket', name: 'ASSETS', bucket_name: 'next-assets' }

/** A Worker split 90/10 whose versions share AUTH, and whose canary alone binds ASSETS. */
async function splitDiagram() {
  const version = (id: string, bindings: unknown[]) => ({
    id,
    created_on: DATE,
    number: 1,
    bindings,
    urls: []
  })
  const fixtures = new Map<string, unknown>([
    [`${script}/settings`, { bindings: [shared], tail_consumers: [] }],
    [
      `${script}/deployments`,
      {
        deployments: [
          {
            id: '10000000-0000-4000-8000-000000000001',
            created_on: DATE,
            source: 'api',
            strategy: 'percentage',
            versions: [
              { version_id: STABLE, percentage: 90 },
              { version_id: CANARY, percentage: 10 }
            ]
          }
        ]
      }
    ],
    [`${account}/workers/workers/${WORKER}/versions/${STABLE}`, version(STABLE, [shared])],
    [
      `${account}/workers/workers/${WORKER}/versions/${CANARY}`,
      version(CANARY, [shared, canaryOnly])
    ]
  ])
  server.use(
    http.get(`${API_BASE}/*`, ({ request }) => {
      const value = fixtures.get(new URL(request.url).pathname.replace('/client/v4', '')) ?? []
      const count = Array.isArray(value) ? value.length : 1
      return HttpResponse.json({
        ...cfSuccess(value),
        result_info: { page: 1, total_pages: 1, count, total_count: count }
      })
    })
  )
  const result = await collectWorkerDiagram(
    { account_id: ACCOUNT, script_name: WORKER },
    {
      props: {
        type: 'account_token',
        account: { id: ACCOUNT, name: 'Synthetic' },
        accessToken: 'synthetic-data-token'
      },
      connection: { kind: 'direct' },
      scopeChallenge: new ScopeChallenge(undefined),
      signal: new AbortController().signal
    }
  )
  return WorkerDiagramSchema.parse(result.structuredContent)
}

afterEach(() => server.resetHandlers())

describe('the view model of a gradual deployment', () => {
  it('draws a binding every deployed version carries once, and keeps a version-only one with its share', async () => {
    const diagram = await splitDiagram()

    const { bindings } = buildCompactModel(diagram)

    const auth = bindings.items.filter((item) => item.bindingName === 'AUTH')
    expect(auth).toHaveLength(1)
    expect(auth[0]?.qualifiers.some((q) => q.includes('% · version'))).toBe(false)
    const assets = bindings.items.filter((item) => item.bindingName === 'ASSETS')
    expect(assets).toHaveLength(1)
    expect(assets[0]?.qualifiers).toContain('10% · version 20000000')
  })
})

describe('a node count badge', () => {
  it('shows a known count as it is, a lower bound with +, and nothing read as ?, never 0+', () => {
    expect(formatBadgeCount(0, false)).toBe('0')
    expect(formatBadgeCount(3, false)).toBe('3')
    expect(formatBadgeCount(3, true)).toBe('3+')
    expect(formatBadgeCount(0, true)).toBe('?')
  })
})
