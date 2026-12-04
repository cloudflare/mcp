import { describe, expect, it } from 'vitest'
import {
  DIAGRAM_TOOL_DESCRIPTION,
  DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW,
  WorkerDiagramSchema
} from '../../src/worker-diagram/contract'
import { workerDiagramText } from '../../src/worker-diagram/summary'

/** Words that promise a client something it draws no view for (H8-01). */
const PICTURE_WORDING = /\b(card|diagram|redraw|interactive|shown|above)\b/i

const V1 = '20000000-0000-4000-8000-000000000001'
const V2 = '20000000-0000-4000-8000-000000000002'

function coverage(overrides: Record<string, unknown> = {}) {
  const keys = Object.keys(WorkerDiagramSchema.shape.coverage.shape)
  return Object.fromEntries(
    keys.map((key) => [
      key,
      overrides[key] ??
        (key === 'emailTriggers'
          ? { state: 'unsupported', reads: 0 }
          : { state: 'complete', reads: 1 })
    ])
  )
}

function diagram(overrides: { coverage?: Record<string, unknown> } = {}) {
  return WorkerDiagramSchema.parse({
    version: 1,
    source: 'cloudflare-api',
    requestId: '30000000-0000-4000-8000-000000000001',
    fetchedAt: '2026-12-03T00:00:00.000Z',
    accountId: '0123456789abcdef0123456789abcdef',
    worker: {
      name: 'checkout-api',
      logs: 'enabled',
      traces: 'disabled',
      deployment: {
        id: '10000000-0000-4000-8000-000000000001',
        createdOn: '2026-12-01T00:00:00.000Z',
        versions: [
          { id: V1, percentage: 90 },
          { id: V2, percentage: 10 }
        ],
        omittedVersions: 0
      }
    },
    relationships: [
      {
        kind: 'customDomain',
        endpoint: { kind: 'customDomain', hostname: 'checkout.acme.example' },
        enabled: true
      },
      { kind: 'schedule', endpoint: { kind: 'schedule', cron: '*/15 * * * *' } },
      {
        kind: 'serviceBinding',
        direction: 'incoming',
        endpoint: { kind: 'worker', name: 'storefront' },
        bindingName: 'CHECKOUT'
      },
      {
        kind: 'serviceBinding',
        direction: 'outgoing',
        endpoint: { kind: 'worker', name: 'payments' },
        bindingName: 'PAYMENTS',
        deployedVersion: { id: V2, percentage: 10 }
      },
      {
        kind: 'resourceBinding',
        endpoint: { kind: 'resource', resourceType: 'd1', id: 'db-id', name: 'acme-shop' },
        bindingName: 'DB'
      },
      {
        kind: 'deadLetter',
        source: { id: 'q1', name: 'refunds' },
        endpoint: { kind: 'queue', id: 'q2', name: 'refunds-dlq' }
      }
    ],
    coverage: coverage(overrides.coverage),
    reads: { operations: 9, attempts: 9 }
  })
}

describe('workers_diagram for a client that draws no view', () => {
  it('keeps every routing sentence and promises no picture', () => {
    expect(DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW).not.toBe(DIAGRAM_TOOL_DESCRIPTION)
    expect(DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW).not.toMatch(/primary answer|do not redraw|card/i)
    expect(DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW).toMatch(/^Use this when the user names a Worker/)
    for (const sentence of [
      'Call it even when the Worker',
      'If the user names a D1 database, R2 bucket or KV namespace',
      'Call it directly with the Worker name; account_id is optional.'
    ]) {
      expect(DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW).toContain(sentence)
    }
  })

  it('summarizes the Worker, its entry points, bindings and gaps in plain lines', () => {
    const text = workerDiagramText(diagram({ coverage: { routes: { state: 'denied', reads: 1 } } }))
    expect(text.split('\n')[0]).toBe(
      'Worker checkout-api in account 0123456789abcdef0123456789abcdef: gradual deployment 20000000 90%, 20000000 10%; Logs on; Traces off.'
    )
    expect(text).toContain(
      'Entry points: custom domain checkout.acme.example (on); cron */15 * * * *; called by Worker storefront (CHECKOUT).'
    )
    expect(text).toContain(
      'Bindings: service PAYMENTS → payments (10% version 20000000); D1 DB → acme-shop.'
    )
    expect(text).toContain('Also: dead letters refunds → refunds-dlq.')
    expect(text).toContain('routes not readable with this sign-in')
    expect(text).not.toMatch(PICTURE_WORDING)
  })

  it('says which scope to grant for a refused category', () => {
    const text = workerDiagramText(
      diagram({ coverage: { d1Names: { state: 'denied', reads: 1, scope: 'd1.read' } } })
    )
    expect(text).toContain('not readable with this sign-in; grant d1.read')
  })

  it('says when everything was read in full', () => {
    const text = workerDiagramText(diagram())
    expect(text).toContain('Every category was read in full.')
    expect(text).not.toMatch(PICTURE_WORDING)
  })
})
