import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkerDiagramSchema } from '../src/worker-diagram/contract'
import { buildCompactModel } from '../src/worker-diagram/app/model'
import { InlineFlow } from '../src/worker-diagram/app/InlineFlow'
import { InlineReceipt } from '../src/worker-diagram/app/Diagram'
import type { HostBridge } from '../src/worker-diagram/app/Diagram'

// AX-183: the inline card's count of the ways in must be the full map's Domains count.

const WORKER = 'count-worker'
const VERSION = '20000000-0000-4000-8000-000000000001'
const AREAS = [
  'workerSettings',
  'logs',
  'traces',
  'deployment',
  'deployedBindings',
  'previews',
  'd1Names',
  'kvNames',
  'durableObjectNames',
  'deadLetters',
  'workersDev',
  'customDomains',
  'routes',
  'schedules',
  'incomingServices',
  'queues',
  'incomingTails',
  'outgoingTails',
  'resourceBindings',
  'emailTriggers'
]

/** A fully read Worker whose only way in is workers.dev, with a preview URL when previews are on. */
function workersDevDiagram(enabled: boolean, previews: boolean) {
  return WorkerDiagramSchema.parse({
    version: 1,
    source: 'cloudflare-api',
    requestId: '30000000-0000-4000-8000-000000000001',
    fetchedAt: '2026-11-10T00:00:00.000Z',
    accountId: '00000000000000000000000000000001',
    worker: {
      name: WORKER,
      logs: 'disabled',
      traces: 'disabled',
      previews: previews ? 'enabled' : 'disabled',
      deployment: {
        id: '10000000-0000-4000-8000-000000000001',
        createdOn: '2026-11-10T00:00:00.000Z',
        versions: [{ id: VERSION, percentage: 100 }],
        omittedVersions: 0
      }
    },
    relationships: [
      {
        kind: 'workersDev',
        endpoint: { kind: 'workersDev', hostname: `${WORKER}.example.workers.dev` },
        enabled
      },
      ...(previews
        ? [
            {
              kind: 'preview',
              endpoint: { kind: 'preview', url: `https://20000000-${WORKER}.example.workers.dev` },
              enabled: 'enabled',
              deployedVersion: { id: VERSION, percentage: 100 }
            }
          ]
        : [])
    ],
    coverage: Object.fromEntries(AREAS.map((area) => [area, { state: 'complete', reads: 1 }])),
    reads: { operations: AREAS.length }
  })
}

const host: HostBridge = {
  canCallTools: false,
  canSendMessage: false,
  canOpenLinks: false,
  canFullscreen: false,
  openLink: async () => {},
  sendMessage: async () => {},
  requestDisplayMode: async () => {}
}

/** The full map's Domains count, the wide card's and the narrow card's badges, and whether workers.dev is listed. */
function counts(enabled: boolean, previews: boolean) {
  const model = buildCompactModel(workersDevDiagram(enabled, previews))
  const wide = renderToStaticMarkup(createElement(InlineFlow, { model, host }))
  const narrow = renderToStaticMarkup(createElement(InlineReceipt, { model, host }))
  return {
    map: model.inputs[0].badgeText,
    wide: /<span>Domains &amp; routes<\/span><span class="wd-badge"[^>]*>([^<]*)</.exec(wide)?.[1],
    narrow: /Traffic in<\/span><span class="wd-badge"[^>]*>([^<]*)</.exec(narrow)?.[1],
    listed: wide.replaceAll('<wbr/>', '').includes(`${WORKER}.example.workers.dev`)
  }
}

describe("the inline card's Domains & routes count", () => {
  it('counts workers.dev once with its preview URL, as the full map does', () => {
    expect(counts(true, true)).toEqual({ map: '1', wide: '1', narrow: '1', listed: true })
  })

  it('lists a workers.dev that is off but does not count it, as the full map does', () => {
    expect(counts(false, false)).toEqual({ map: '0', wide: '0', narrow: '0', listed: true })
  })
})
