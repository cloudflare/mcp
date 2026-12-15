import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { collectWorkerDiagram } from '../../src/worker-diagram/collect'
import { WorkerDiagramSchema } from '../../src/worker-diagram/contract'
import {
  buildCompactModel,
  coverageTone,
  formatBadgeCount,
  formatDeployedOn,
  inputGroupsToDraw
} from '../../src/worker-diagram/app/model'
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
const workflow = { type: 'workflow', name: 'FLOW', workflow_name: 'checkout-flow' }
// Durable Object bindings whose namespace the account's namespace list (served empty) doesn't have.
const gone = {
  type: 'durable_object_namespace',
  name: 'GONE',
  class_name: 'Gone',
  namespace_id: 'gone-ns'
}
const goneElsewhere = {
  ...gone,
  name: 'ELSEWHERE',
  namespace_id: 'other-ns',
  script_name: 'other-worker'
}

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
      version(CANARY, [shared, canaryOnly, workflow, gone, goneElsewhere])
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
    expect(auth[0]?.qualifiers.some((q) => q.label === 'Version')).toBe(false)
    const assets = bindings.items.filter((item) => item.bindingName === 'ASSETS')
    expect(assets).toHaveLength(1)
    expect(assets[0]?.qualifiers).toContainEqual({ label: 'Version', value: '20000000 · 10%' })
  })

  it('splits traffic across versions, so the card keeps its split bar', async () => {
    const { deployment } = buildCompactModel(await splitDiagram())

    expect(deployment).toMatchObject({ isGradual: true, splitLabel: '90/10' })
  })
})

describe('a single-version deployment', () => {
  it('reads as one line: the version and the day, with the year only when it is not this year', () => {
    const now = new Date('2026-12-14T12:00:00.000Z')

    expect(formatDeployedOn('2026-12-11T12:00:00.000Z', now)).toBe('Dec 11')
    expect(formatDeployedOn('2025-12-11T12:00:00.000Z', now)).toBe('Dec 11, 2025')
    expect(formatDeployedOn('not a date', now)).toBe('not a date')
  })

  it('marks one version at 100% not gradual, which the views draw as one Deployed line, not the split bar', async () => {
    const diagram = await fullyReadDiagram()
    const [stable] = diagram.worker.deployment?.versions ?? []
    const single = {
      ...diagram,
      worker: {
        ...diagram.worker,
        deployment: diagram.worker.deployment && {
          ...diagram.worker.deployment,
          versions: [{ ...stable, percentage: 100 }]
        }
      }
    }

    expect(buildCompactModel(single).deployment).toMatchObject({
      isGradual: false,
      splitLabel: null,
      versions: [{ shortId: '20000000', percentage: 100 }]
    })
  })
})

describe('what the inspector lists for an item', () => {
  it('labels each detail by what it is, not "Detail", with no prefix on the value', async () => {
    const diagram = await fullyReadDiagram()
    const withObject = {
      ...diagram,
      relationships: [
        {
          kind: 'resourceBinding' as const,
          endpoint: {
            kind: 'resource' as const,
            resourceType: 'durableObject' as const,
            id: 'queue-ns',
            name: 'vidgrid2-worker_DOQueueHandler',
            className: 'DOQueueHandler',
            scriptName: 'vidgrid2-worker'
          },
          bindingName: 'NEXT_CACHE_DO_QUEUE'
        }
      ]
    }

    const [item] = buildCompactModel(withObject).bindings.items

    expect(item?.qualifiers).toEqual([
      { label: 'Script', value: 'vidgrid2-worker' },
      { label: 'Class', value: 'DOQueueHandler' },
      { label: 'ID', value: 'queue-ns' }
    ])
  })

  it('gives the Worker’s links a verb: Open Observability, Open Deployments', async () => {
    const { workerActions } = buildCompactModel(await splitDiagram())

    expect(workerActions.slice(0, 2).map((action) => action.label)).toEqual([
      'Open Observability',
      'Open Deployments'
    ])
    expect(workerActions.filter((action) => !/^(Open|Turn on|Add) /.test(action.label))).toEqual([])
  })
})

describe('the full map’s input groups', () => {
  const relationship = {
    workersDev: (enabled: boolean) => ({
      kind: 'workersDev' as const,
      endpoint: { kind: 'workersDev' as const, hostname: 'vidgrid2.tk.workers.dev' },
      enabled
    }),
    customDomain: {
      kind: 'customDomain' as const,
      endpoint: { kind: 'customDomain' as const, hostname: 'vidgrid.tk.gg' },
      enabled: true
    }
  }

  it('draws only the groups with something in them, so empty Workers, Queues and Triggers go', async () => {
    const diagram = await fullyReadDiagram()
    const domainsOnly = {
      ...diagram,
      relationships: [relationship.workersDev(false), relationship.customDomain]
    }

    const drawn = inputGroupsToDraw(buildCompactModel(domainsOnly).inputs)

    expect(drawn.map((group) => group.id)).toEqual(['domains'])
  })

  it('draws an empty group whose read was not complete, since unread is not none', async () => {
    const diagram = await fullyReadDiagram()
    const unread = {
      ...diagram,
      relationships: [],
      coverage: { ...diagram.coverage, queues: { state: 'denied' as const, reads: 1 } }
    }

    const drawn = inputGroupsToDraw(buildCompactModel(unread).inputs)

    expect(drawn.map((group) => [group.id, group.coverageNote])).toEqual([
      ['queues', 'Queues: no access']
    ])
  })

  it('draws a Worker with only an off workers.dev URL, and names workers.dev in full', async () => {
    const diagram = await fullyReadDiagram()
    const offOnly = { ...diagram, relationships: [relationship.workersDev(false)] }
    const withDomain = {
      ...diagram,
      relationships: [relationship.workersDev(false), relationship.customDomain]
    }

    expect(inputGroupsToDraw(buildCompactModel(offOnly).inputs).map((g) => g.id)).toEqual([
      'domains'
    ])
    expect(buildCompactModel(withDomain).inputs[0].preview).toBe('workers.dev off · vidgrid.tk.gg')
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

/** The split diagram with every area read in full, as a start for one gap at a time. */
async function fullyReadDiagram() {
  const diagram = await splitDiagram()
  const coverage = Object.fromEntries(
    Object.entries(diagram.coverage).map(([key, entry]) => [
      key,
      entry.state === 'unsupported' ? entry : { state: 'complete' as const, reads: 1 }
    ])
  ) as typeof diagram.coverage
  return { ...diagram, coverage }
}

describe('the coverage banner and gap notes', () => {
  it('names what was not read and why, and says everything else was read in full', async () => {
    const diagram = await fullyReadDiagram()
    const denied = {
      ...diagram,
      coverage: {
        ...diagram.coverage,
        queues: { state: 'denied' as const, reads: 1 },
        deadLetters: { state: 'denied' as const, reads: 1 }
      }
    }

    const model = buildCompactModel(denied)

    expect(model.coverage.bannerText).toBe(
      'Queues and dead-letter queues aren’t shown: this sign-in can’t read them. Everything else was read in full.'
    )
    expect(model.traffic.incomingQueuesCoverageNote).toBe('Queues: no access')
    expect(model.outputs.coverageNote).toBe('Dead-letter queues: no access')
  })

  it('says which scope to grant for a refused category that names one', async () => {
    const diagram = await fullyReadDiagram()
    const denied = {
      ...diagram,
      coverage: {
        ...diagram.coverage,
        queues: { state: 'denied' as const, reads: 1, scope: 'queues.read' },
        d1Names: { state: 'denied' as const, reads: 1, scope: 'd1.read' },
        deadLetters: { state: 'denied' as const, reads: 1, scope: 'queues.read' }
      }
    }

    const model = buildCompactModel(denied)

    expect(model.coverage.bannerText).toBe(
      'Queues, dead-letter queues and D1 names aren’t shown: this sign-in can’t read them. Grant queues.read to see queues and dead-letter queues. Grant d1.read to see D1 names. Everything else was read in full.'
    )
  })

  it('never says a scope shows a category refused for another reason', async () => {
    // sandmich's review: KV refused despite a held scope (the role) isn't shown by d1.read.
    const diagram = await fullyReadDiagram()
    const mixed = {
      ...diagram,
      coverage: {
        ...diagram.coverage,
        d1Names: { state: 'denied' as const, reads: 1, scope: 'd1.read' },
        kvNames: { state: 'denied' as const, reads: 1 }
      }
    }
    const onlyD1 = {
      ...diagram,
      coverage: {
        ...diagram.coverage,
        d1Names: { state: 'denied' as const, reads: 1, scope: 'd1.read' }
      }
    }

    expect(buildCompactModel(mixed).coverage.bannerText).toBe(
      'D1 names and KV names aren’t shown: this sign-in can’t read them. Grant d1.read to see D1 names. Everything else was read in full.'
    )
    expect(buildCompactModel(onlyD1).coverage.bannerText).toBe(
      'D1 names aren’t shown: this sign-in can’t read them. Grant d1.read to see them. Everything else was read in full.'
    )
  })

  it('puts each cause in its own sentence: no access, couldn’t read, stopped early', async () => {
    const diagram = await fullyReadDiagram()
    const mixed = {
      ...diagram,
      coverage: {
        ...diagram.coverage,
        routes: { state: 'denied' as const, reads: 1 },
        customDomains: { state: 'failed' as const, reads: 1 },
        incomingServices: {
          state: 'notAttempted' as const,
          reads: 0 as const,
          reason: 'budget' as const
        }
      }
    }

    const model = buildCompactModel(mixed)

    expect(model.coverage.bannerText).toBe(
      'Routes aren’t shown: this sign-in can’t read them. Couldn’t read custom domains. Stopped early: part of calling Workers wasn’t read. Everything else was read in full.'
    )
    expect(model.traffic.customDomainsCoverageNote).toBe('Custom domains: couldn’t read')
  })

  it('says a partly read area had failed reads, as its row says it was not fully read', async () => {
    const diagram = await fullyReadDiagram()
    const coverage = {
      ...diagram.coverage,
      deployedBindings: { state: 'partial' as const, reads: 2, reasons: ['readFailure' as const] }
    }

    const model = buildCompactModel({ ...diagram, coverage })

    expect(model.coverage.bannerText).toBe(
      'Some reads failed: part of bindings wasn’t read. Everything else was read in full.'
    )
    expect(model.bindings.coverageNote).toBe('Bindings: not fully read')
  })

  it('names three areas at most, and claims nothing else was read only when something was', async () => {
    const diagram = await splitDiagram()
    const coverage = Object.fromEntries(
      Object.entries(diagram.coverage).map(([key, entry]) => [
        key,
        entry.state === 'unsupported' ? entry : { state: 'denied' as const, reads: 1 }
      ])
    ) as typeof diagram.coverage

    const model = buildCompactModel({ ...diagram, coverage })

    expect(model.coverage.bannerText).toBe(
      'Worker settings, Workers Logs and 15 more aren’t shown: this sign-in can’t read them.'
    )
  })

  it('says a singular area isn’t shown, and lists a resource before its sub-resources', async () => {
    const diagram = await fullyReadDiagram()
    const one = {
      ...diagram,
      coverage: { ...diagram.coverage, workersDev: { state: 'denied' as const, reads: 1 } }
    }

    expect(buildCompactModel(one).coverage.bannerText).toBe(
      'workers.dev isn’t shown: this sign-in can’t read it. Everything else was read in full.'
    )
  })

  it('shows no banner when everything was read', async () => {
    const diagram = await fullyReadDiagram()

    expect(buildCompactModel(diagram).coverage.bannerText).toBeNull()
  })
})

describe('how loudly the card shows its gaps', () => {
  it('is a calm notice for limits retrying cannot change, and warm for failed or stopped reads', async () => {
    const diagram = await fullyReadDiagram()
    const withGap = (
      key: keyof typeof diagram.coverage,
      entry: (typeof diagram.coverage)[typeof key]
    ) => coverageTone({ ...diagram, coverage: { ...diagram.coverage, [key]: entry } })

    expect(coverageTone(diagram)).toBeNull()
    expect(withGap('queues', { state: 'denied', reads: 1 })).toBe('notice')
    expect(withGap('logs', { state: 'partial', reads: 1, reasons: ['unprovenEnumeration'] })).toBe(
      'notice'
    )
    expect(withGap('queues', { state: 'failed', reads: 1 })).toBe('warn')
    expect(
      withGap('deployedBindings', { state: 'partial', reads: 2, reasons: ['readFailure'] })
    ).toBe('warn')
    expect(withGap('routes', { state: 'notAttempted', reads: 0, reason: 'deadline' })).toBe('warn')
  })

  it('stays warm when a refusal and a failed read are on the same card', async () => {
    const diagram = await fullyReadDiagram()
    const coverage = {
      ...diagram.coverage,
      queues: { state: 'denied' as const, reads: 1 },
      routes: { state: 'failed' as const, reads: 1 }
    }

    expect(coverageTone({ ...diagram, coverage })).toBe('warn')
  })
})

describe('a resource binding’s dashboard link, from what the collector sends', () => {
  it('opens an R2 binding’s bucket, named by the binding’s bucket_name', async () => {
    const diagram = await splitDiagram()

    const assets = buildCompactModel(diagram).bindings.items.find(
      (item) => item.bindingName === 'ASSETS'
    )

    expect(assets?.actions[0]).toMatchObject({
      label: 'Open R2 bucket',
      url: `https://dash.cloudflare.com/${ACCOUNT}/r2/default/buckets/next-assets`
    })
  })

  it('opens a Workflow binding’s workflow, named by the binding’s workflow_name', async () => {
    const diagram = await splitDiagram()

    const flow = buildCompactModel(diagram).bindings.items.find(
      (item) => item.bindingName === 'FLOW'
    )

    expect(flow?.actions[0]).toMatchObject({
      label: 'Open Workflow',
      url: `https://dash.cloudflare.com/${ACCOUNT}/workers/workflows/checkout-flow`
    })
  })

  it('opens the Worker’s Trigger events (crons, queues) and Observability settings', async () => {
    const diagram = await splitDiagram()
    const base = `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/${WORKER}/production`

    const model = buildCompactModel(diagram)

    expect(model.inputs.find((group) => group.id === 'triggers')?.dashboardAction?.url).toBe(
      `${base}/settings#trigger-events`
    )
    expect(model.outputs.dashboardAction.url).toBe(`${base}/settings#observability`)
    expect(model.inputs.find((group) => group.id === 'queues')?.dashboardAction?.url).toBe(
      `${base}/settings#trigger-events`
    )
  })

  it('gives the Workers node no node-level link, as no dashboard page lists a Worker’s callers', async () => {
    const diagram = await splitDiagram()

    const workers = buildCompactModel(diagram).inputs.find((group) => group.id === 'workers')

    expect(workers?.dashboardAction).toBeUndefined()
  })

  it('links no 404 for a Durable Object namespace that isn’t in the account', async () => {
    const diagram = await splitDiagram()

    const items = buildCompactModel(diagram).bindings.items
    const byName = (name: string) => items.find((item) => item.bindingName === name)

    expect(diagram.coverage.durableObjectNames).toEqual({ state: 'complete', reads: 1 })
    expect(byName('GONE')).toMatchObject({ secondaryText: 'not in this account', actions: [] })
    expect(byName('ELSEWHERE')?.actions).toEqual([
      expect.objectContaining({
        label: 'Open Worker',
        url: `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/other-worker/production`
      })
    ])
  })

  it('links a bound Worker only in production, as the dashboard serves no other environment', async () => {
    const diagram = await fullyReadDiagram()
    const binding = (bindingName: string, environment?: string) => ({
      kind: 'serviceBinding' as const,
      direction: 'outgoing' as const,
      endpoint: { kind: 'worker' as const, name: 'payments' },
      bindingName,
      ...(environment && { environment })
    })
    const withBindings = {
      ...diagram,
      relationships: [
        binding('PROD'),
        binding('PROD_NAMED', 'production'),
        binding('STAGE', 'staging')
      ]
    }

    const items = buildCompactModel(withBindings).bindings.items
    const openWorker = (name: string) =>
      items
        .find((item) => item.bindingName === name)
        ?.actions.find((action) => action.label === 'Open Worker')

    const production = `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/payments/production`
    expect(openWorker('PROD')?.url).toBe(production)
    expect(openWorker('PROD_NAMED')?.url).toBe(production)
    expect(openWorker('STAGE')).toBeUndefined()
    expect(items.find((item) => item.bindingName === 'STAGE')?.secondaryText).toBe('staging')
  })

  it('links a Durable Object’s page only when the namespace list named it', async () => {
    const diagram = await fullyReadDiagram()
    const namespace = (bindingName: string, name?: string) => ({
      kind: 'resourceBinding' as const,
      endpoint: {
        kind: 'resource' as const,
        resourceType: 'durableObject' as const,
        id: `${bindingName.toLowerCase()}-ns`,
        ...(name && { name })
      },
      bindingName
    })
    // A partial version read leaves the name list unproven, as for a Worker with a failed read.
    const withNamespaces = {
      ...diagram,
      relationships: [namespace('NAMED', 'Rooms'), namespace('UNNAMED')],
      coverage: {
        ...diagram.coverage,
        durableObjectNames: {
          state: 'partial' as const,
          reads: 1,
          reasons: ['unprovenEnumeration' as const]
        }
      }
    }

    const items = buildCompactModel(withNamespaces).bindings.items
    const link = (name: string) => items.find((item) => item.bindingName === name)?.actions[0]

    expect(link('NAMED')).toMatchObject({
      label: 'Open Durable Object',
      url: `https://dash.cloudflare.com/${ACCOUNT}/workers/durable-objects/view/named-ns`
    })
    expect(link('UNNAMED')).toMatchObject({
      label: 'Open Durable Objects',
      url: `https://dash.cloudflare.com/${ACCOUNT}/workers/durable-objects`
    })
  })
})
