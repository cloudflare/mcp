import { env, exports } from 'cloudflare:workers'
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import type { App } from '@modelcontextprotocol/ext-apps'
import type { CallToolResult } from '@modelcontextprotocol/client'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  USAGE_EVENTS_META_KEY,
  USAGE_EVENTS_PATH,
  USAGE_EVENTS_TAG_NAME,
  USAGE_VIEW_ID,
  type UsageEvent,
  type UsageEventBatch,
  usageHost,
  usageLanguage,
  usageWidth
} from '../src/mcp-apps/app-shell/usage-event-fields'
import {
  randomViewId,
  recordHostCalls,
  usageEvents,
  usageEventsApp,
  usageEventsTag,
  usageEventsUrl,
  viewOutcome
} from '../src/mcp-apps/app-shell/usage-events'
import {
  checkedUsageEvents,
  handleUsageEvents,
  knownNames,
  sparrowBatches,
  sparrowEventName,
  type KnownNames
} from '../src/mcp-apps/usage-events'
import {
  parsedConfigs,
  taggedHtml,
  usageEventsMeta,
  withUsageEventsTag
} from '../src/mcp-apps/usage-events-config'
import { appHtml as d1StudioHtml } from '../src/d1-studio/app-html.generated'
import { server } from './setup/msw'
import { D1_STUDIO_CONTROLS } from '../src/d1-studio/usage-controls'

const VIEW = '3f2b8c1e-5d4a-4b7e-9c2d-1a2b3c4d5e6f'
const URL_ON = 'https://mcp.cloudflare.com/apps/events'
const SPARROW_BATCH = 'https://staging.sparrow.cloudflare.com/api/v1/batch'
const KNOWN: KnownNames = {
  apps: new Set(['workers_diagram']),
  tools: new Set(['workers_diagram', 'alerting_policies_create']),
  controls: new Map([['workers_diagram', new Set(['inspect', 'full_map'])]])
}
const EVENT: UsageEvent = {
  app: 'workers_diagram',
  action: 'open_link',
  host: 'claude',
  display: 'inline',
  theme: 'dark',
  width: '600-899',
  language: 'en'
}
const ON: CallToolResult = { content: [], _meta: { [USAGE_EVENTS_META_KEY]: { url: URL_ON } } }
const ON_FOR_APP: CallToolResult = {
  content: [],
  _meta: { [USAGE_EVENTS_META_KEY]: { url: URL_ON, app: 'workers_diagram' } }
}

function turnOn(extra: Record<string, string> = {}) {
  Object.assign(env, { SPARROW_SOURCE_KEY: 'test-source-key', ...extra })
}

afterEach(() => {
  vi.restoreAllMocks()
  const vars = env as unknown as Record<string, unknown>
  delete vars.SPARROW_SOURCE_KEY
  delete vars.APP_EVENTS_SAMPLE_RATE
})

describe('usage event fields', () => {
  it.each([
    ['chatgpt', undefined, 'chatgpt'],
    [undefined, 'ChatGPT/1.0', 'chatgpt'],
    ['Claude Desktop', undefined, 'claude'],
    ['Cursor', undefined, 'cursor'],
    ['Visual Studio Code', undefined, 'vscode'],
    ['goose', undefined, 'other'],
    [undefined, undefined, 'other']
  ])('buckets host %s with user agent %s as %s', (name, agent, host) => {
    expect(usageHost(name, agent)).toBe(host)
  })

  it('buckets the width and keeps only the language of a locale', () => {
    expect([320, 400, 599, 600, 900].map(usageWidth)).toEqual([
      '<400',
      '400-599',
      '400-599',
      '600-899',
      '900+'
    ])
    expect(usageLanguage('en-GB')).toBe('en')
    expect(usageLanguage('ja')).toBe('ja')
    expect(usageLanguage('zh_Hant_TW')).toBe('zh')
    expect(usageLanguage('x-private')).toBeUndefined()
    expect(usageLanguage(undefined)).toBeUndefined()
  })

  it('makes view IDs the Worker accepts', () => {
    expect(randomViewId()).toMatch(USAGE_VIEW_ID)
  })
})

describe('a view’s usage events', () => {
  function recorder(context: () => Omit<UsageEvent, 'action'> = () => EVENT) {
    const sent: Array<[string, UsageEventBatch]> = []
    const scheduled: Array<() => void> = []
    const events = usageEvents({
      context,
      viewId: VIEW,
      send: (url, batch) => sent.push([url, batch]),
      schedule: (run) => scheduled.push(run)
    })
    return { events, sent, scheduled }
  }

  it('records and sends nothing until a result turns them on', () => {
    const { events, sent, scheduled } = recorder()
    events.enable({ content: [] })
    events.record('open_link')
    events.flush()
    expect(sent).toEqual([])
    expect(scheduled).toEqual([])
  })

  it('sends what was recorded in one batch, once the wait is over', () => {
    const { events, sent, scheduled } = recorder()
    events.enable(ON)
    events.record('view', { outcome: 'result' })
    events.record('display_mode', { to: 'fullscreen' })
    expect(sent).toEqual([])
    expect(scheduled).toHaveLength(1)
    scheduled[0]!()
    expect(sent).toEqual([
      [
        URL_ON,
        {
          view: VIEW,
          events: [
            { ...EVENT, action: 'view', outcome: 'result' },
            { ...EVENT, action: 'display_mode', to: 'fullscreen' }
          ]
        }
      ]
    ])
  })

  it('keeps the first URL it was given', () => {
    const { events, sent } = recorder()
    events.enable(ON)
    events.enable({ content: [], _meta: { [USAGE_EVENTS_META_KEY]: { url: 'https://elsewhere' } } })
    events.record('retry')
    events.flush()
    expect(sent.map(([url]) => url)).toEqual([URL_ON])
  })

  it('sends at once when a batch is full', () => {
    const { events, sent } = recorder()
    events.enable(ON)
    for (let i = 0; i < 20; i++) {
      events.record('open_link')
    }
    expect(sent).toHaveLength(1)
    expect(sent[0]![1].events).toHaveLength(20)
  })

  it('drops an event whose context fails, without throwing', () => {
    const { events, sent } = recorder(() => {
      throw new Error('no host context')
    })
    events.enable(ON)
    expect(() => events.record('open_link')).not.toThrow()
    events.flush()
    expect(sent).toEqual([])
  })

  function tagged(tag: string, random = 0.5) {
    const sent: Array<[string, UsageEventBatch]> = []
    const events = usageEvents({
      context: () => ({ ...EVENT, app: '' }),
      viewId: VIEW,
      send: (url, batch) => sent.push([url, batch]),
      schedule: () => undefined,
      tag: () => tag,
      random: () => random
    })
    return { events, sent }
  }
  const TAG = JSON.stringify({ url: URL_ON, app: 'workers_diagram', rate: 1 })

  it('is on from mount when the HTML carries the tag, with no result _meta', () => {
    const { events, sent } = tagged(TAG)
    events.record('view', { outcome: 'result' })
    events.flush()
    expect(sent).toEqual([
      [URL_ON, { view: VIEW, events: [{ ...EVENT, action: 'view', outcome: 'result' }] }]
    ])
  })

  it('samples the tag once per view, and a result’s _meta then changes nothing', () => {
    const out = tagged(JSON.stringify({ url: URL_ON, app: 'workers_diagram', rate: 0.25 }), 0.3)
    out.events.enable(ON)
    out.events.record('view', { outcome: 'result' })
    out.events.flush()
    expect(out.sent).toEqual([])
    const never = tagged(JSON.stringify({ url: URL_ON, app: 'workers_diagram', rate: 0 }), 0)
    never.events.record('open_link')
    never.events.flush()
    expect(never.sent).toEqual([])
  })

  it('sends to one URL, once, when both the tag and a result’s _meta turn them on', () => {
    const { events, sent } = tagged(TAG)
    events.enable({
      content: [],
      _meta: { [USAGE_EVENTS_META_KEY]: { url: 'https://elsewhere', app: 'd1_studio' } }
    })
    events.record('open_link')
    events.flush()
    events.flush()
    expect(sent).toEqual([[URL_ON, { view: VIEW, events: [{ ...EVENT, action: 'open_link' }] }]])
  })

  it('reads only a whole tag', () => {
    expect(usageEventsTag(TAG)).toEqual({ url: URL_ON, app: 'workers_diagram', rate: 1 })
    for (const bad of [
      null,
      '',
      'not json',
      '{"url":"x","app":"y"}',
      '{"url":"x","app":"y","rate":2}'
    ]) {
      expect(usageEventsTag(bad)).toBeUndefined()
    }
  })

  it('names the App the result names, when the host sent no toolInfo', () => {
    const { events, sent } = recorder(() => ({ ...EVENT, app: '' }))
    events.enable(ON_FOR_APP)
    events.record('view', { outcome: 'result' })
    events.flush()
    expect(sent[0]![1].events).toEqual([{ ...EVENT, action: 'view', outcome: 'result' }])
  })

  it('reads the App only from the usage events _meta', () => {
    expect(usageEventsApp(ON_FOR_APP)).toBe('workers_diagram')
    expect(usageEventsApp(ON)).toBeUndefined()
    expect(
      usageEventsApp({ content: [], _meta: { [USAGE_EVENTS_META_KEY]: { url: URL_ON, app: '' } } })
    ).toBeUndefined()
  })

  it('reads the URL only from the usage events _meta', () => {
    expect(usageEventsUrl(ON)).toBe(URL_ON)
    expect(usageEventsUrl({ content: [] })).toBeUndefined()
    expect(usageEventsUrl({ content: [], _meta: { [USAGE_EVENTS_META_KEY]: { url: 1 } } })).toBe(
      undefined
    )
  })
})

describe('viewOutcome', () => {
  it('counts a tool error as an error, also for an App that draws no error of its own', () => {
    // Without renderError an error result falls through to the output parse, which it fails.
    expect(viewOutcome({ isError: true, content: [] }, false)).toBe('error')
    expect(viewOutcome({ content: [], structuredContent: {} }, true)).toBe('result')
    expect(viewOutcome({ content: [] }, false)).toBe('malformed')
  })
})

describe('recordHostCalls', () => {
  function fakeApp() {
    const calls: Array<string> = []
    const bridge = {
      openLink: vi.fn(async () => ({})),
      sendMessage: vi.fn(async () => ({})),
      requestDisplayMode: vi.fn(async () => ({ mode: 'fullscreen' })),
      callServerTool: vi.fn(async (): Promise<CallToolResult> => ({ content: [], isError: true }))
    }
    const events = {
      enable: () => undefined,
      flush: () => undefined,
      record: (action: string, details?: object) =>
        calls.push(`${action} ${JSON.stringify(details ?? {})}`)
    }
    return { app: bridge as unknown as App, bridge, events, calls }
  }

  it('records what each host call is, never what it carries, and passes it through', async () => {
    const { app, bridge, events, calls } = fakeApp()
    const openLink = bridge.openLink
    const original = recordHostCalls(app, events)
    await app.openLink({ url: 'https://dash.cloudflare.com/secret-account' })
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'private words' }] })
    await app.requestDisplayMode({ mode: 'fullscreen' })
    await app.callServerTool({ name: 'alerting_policies_create', arguments: { name: 'mine' } })
    expect(calls).toEqual([
      'open_link {}',
      'send_message {}',
      'display_mode {"to":"fullscreen"}',
      'call_tool {"tool":"alerting_policies_create","outcome":"error"}'
    ])
    expect(openLink).toHaveBeenCalledWith(
      { url: 'https://dash.cloudflare.com/secret-account' },
      undefined
    )
    // The unwrapped call, for Try again, records nothing.
    await original({ name: 'workers_diagram', arguments: {} })
    expect(calls).toHaveLength(4)
  })

  it('records what mountMcpApp does: a view per drawn result, and Try again as retry without a call_tool', async () => {
    // mountMcpApp's wiring, with real usage events: show() enables and records `view` with viewOutcome,
    // Try again records `retry` and calls the unwrapped callServerTool, the view's own calls go through the wrapper.
    const sent: Array<UsageEventBatch> = []
    const events = usageEvents({
      context: () => EVENT,
      viewId: VIEW,
      send: (_, batch) => sent.push(batch),
      schedule: () => undefined
    })
    const { app } = fakeApp()
    const unwrapped = recordHostCalls(app, events)
    const show = (result: CallToolResult, parsed: boolean) => {
      events.enable(result)
      events.record('view', { outcome: viewOutcome(result, parsed) })
    }
    show({ ...ON, isError: true }, false)
    events.record('retry')
    show(await unwrapped({ name: 'workers_diagram', arguments: {} }), false)
    await app.callServerTool({ name: 'alerting_policies_create', arguments: {} })
    events.flush()
    expect(
      sent.flatMap((batch) => batch.events.map((e) => `${e.action} ${e.outcome ?? ''}`))
    ).toEqual(['view error', 'retry ', 'view error', 'call_tool error'])
  })

  it('records a server tool call that fails, and rethrows', async () => {
    const { app, bridge, events, calls } = fakeApp()
    bridge.callServerTool.mockRejectedValueOnce(new Error('host gone'))
    recordHostCalls(app, events)
    await expect(app.callServerTool({ name: 'workers_diagram' })).rejects.toThrow('host gone')
    expect(calls).toEqual(['call_tool {"tool":"workers_diagram","outcome":"error"}'])
  })
})

describe('checkedUsageEvents', () => {
  it('keeps only events about this server’s Apps, with only known fields and values', () => {
    const checked = checkedUsageEvents(
      [
        { ...EVENT, accountId: 'abc', userId: 'u1', workerName: 'payments' },
        { ...EVENT, app: 'someone_else' },
        { ...EVENT, action: 'hover' },
        { ...EVENT, host: 'Claude Desktop 1.2' },
        { ...EVENT, language: 'en-GB', display: 'sidebar' },
        { ...EVENT, action: 'call_tool', tool: 'alerting_policies_create', outcome: 'ok' },
        { ...EVENT, action: 'call_tool', tool: 'execute', outcome: 'ok' },
        'not an event'
      ],
      KNOWN
    )
    const { language: _, display: __, ...bare } = EVENT
    expect(checked).toEqual([
      EVENT,
      bare,
      { ...EVENT, action: 'call_tool', tool: 'alerting_policies_create', outcome: 'ok' },
      { ...EVENT, action: 'call_tool', outcome: 'ok' }
    ])
  })
})

describe('control events', () => {
  it('keeps a control the App lists, and names it in the event', () => {
    const events = checkedUsageEvents([{ ...EVENT, action: 'control', control: 'inspect' }], KNOWN)
    expect(events).toEqual([{ ...EVENT, action: 'control', control: 'inspect' }])
    expect(sparrowEventName(events[0]!)).toBe('mcp app: workers_diagram control inspect - claude')
  })

  it('drops a control event whose control the App doesn’t list, or that names none', () => {
    expect(
      checkedUsageEvents(
        [
          { ...EVENT, action: 'control', control: 'run' },
          { ...EVENT, action: 'control', control: 'Inspect node' },
          { ...EVENT, action: 'control' }
        ],
        KNOWN
      )
    ).toEqual([])
  })

  it('drops a control event from an App that lists no controls', () => {
    const known: KnownNames = { ...KNOWN, controls: new Map() }
    expect(
      checkedUsageEvents([{ ...EVENT, action: 'control', control: 'inspect' }], known)
    ).toEqual([])
  })

  it('takes a control off any other event', () => {
    expect(checkedUsageEvents([{ ...EVENT, control: 'inspect' }], KNOWN)).toEqual([EVENT])
  })

  it('records a control from the view with the view’s context', () => {
    const sent: Array<UsageEventBatch> = []
    const events = usageEvents({
      context: () => ({ app: 'workers_diagram', host: 'claude' }),
      send: (_url, batch) => sent.push(batch),
      schedule: () => undefined,
      viewId: VIEW
    })
    events.enable(ON_FOR_APP)
    events.record('control', { control: 'inspect' })
    events.flush()
    expect(sent[0]!.events).toEqual([
      { app: 'workers_diagram', host: 'claude', action: 'control', control: 'inspect' }
    ])
  })
})

describe('knownNames', () => {
  it('is built once per isolate', () => {
    expect(knownNames()).toBe(knownNames())
  })

  it('accepts the registered Apps and the tools their views call, such as D1 Studio and d1_raw', () => {
    const known = knownNames()
    expect(known.apps.has('d1_studio')).toBe(true)
    expect(known.tools.has('d1_raw')).toBe(true)
    expect([...(known.controls.get('d1_studio') ?? [])]).toEqual([...D1_STUDIO_CONTROLS])
    expect(
      checkedUsageEvents([
        { ...EVENT, app: 'd1_studio', action: 'view', outcome: 'result' },
        { ...EVENT, app: 'd1_studio', action: 'call_tool', tool: 'd1_raw', outcome: 'ok' }
      ])
    ).toEqual([
      { ...EVENT, app: 'd1_studio', action: 'view', outcome: 'result' },
      { ...EVENT, app: 'd1_studio', action: 'call_tool', tool: 'd1_raw', outcome: 'ok' }
    ])
  })

  it('ships the usage events tag reader in D1 Studio’s view, which mounts through mountMcpApp', () => {
    expect(d1StudioHtml).toContain(USAGE_EVENTS_TAG_NAME)
  })
})

describe('sparrowBatches', () => {
  it('sends five events a request, anonymously', () => {
    const events = checkedUsageEvents(
      Array.from({ length: 7 }, (_, i) => ({ ...EVENT, action: i === 0 ? 'view' : 'open_link' })),
      KNOWN
    )
    const batches = sparrowBatches(VIEW, events)
    expect(batches.map((b) => b.events.length)).toEqual([5, 2])
    expect(batches[0]!.events[0]).toEqual({
      eventType: 'event',
      deviceId: VIEW,
      event: 'mcp app: workers_diagram view - - claude',
      properties: { ...EVENT, action: 'view' },
      userAgent: 'cloudflare-mcp-apps'
    })
    expect(batches[0]!.events[1]!.event).toBe('mcp app: workers_diagram open_link - - claude')
    expect(JSON.stringify(batches)).not.toContain('userId')
  })
})

describe('sparrowEventName', () => {
  // The warehouse masks `properties`, so the name carries what a reader needs, in fixed places.
  it.each([
    [{ action: 'view', outcome: 'result' }, 'mcp app: workers_diagram view - result claude'],
    [{ action: 'view', outcome: 'malformed' }, 'mcp app: workers_diagram view - malformed claude'],
    [{ action: 'retry' }, 'mcp app: workers_diagram retry - - claude'],
    [{ action: 'send_message' }, 'mcp app: workers_diagram send_message - - claude'],
    [
      { action: 'display_mode', to: 'fullscreen' },
      'mcp app: workers_diagram display_mode fullscreen - claude'
    ],
    [
      { action: 'call_tool', tool: 'alerting_policies_create', outcome: 'error' },
      'mcp app: workers_diagram call_tool alerting_policies_create error claude'
    ]
  ] as const)('names %o as %s', (fields, name) => {
    const [event] = checkedUsageEvents([{ ...EVENT, ...fields }], KNOWN)
    expect(sparrowEventName(event!)).toBe(name)
  })

  it('names a dropped field as absent, so the places stay fixed', () => {
    const [event] = checkedUsageEvents(
      [{ ...EVENT, action: 'call_tool', tool: 'not_ours', outcome: 'ok' }],
      KNOWN
    )
    expect(sparrowEventName(event!)).toBe('mcp app: workers_diagram call_tool - ok claude')
  })

  it('always has seven words, each from a fixed list', () => {
    const [event] = checkedUsageEvents([{ ...EVENT, action: 'display_mode', to: 'nope' }], KNOWN)
    expect(sparrowEventName(event!).split(' ')).toHaveLength(7)
  })
})

describe('handleUsageEvents', () => {
  function post(body: unknown, headers: Record<string, string> = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return new Request(`https://mcp.cloudflare.com${USAGE_EVENTS_PATH}`, {
      method: 'POST',
      body: text,
      headers: { 'Content-Length': String(new TextEncoder().encode(text).length), ...headers }
    })
  }

  /** A body sent as a stream, so it has no Content-Length, as after a hop that drops it. */
  function streamed(text: string) {
    return new Request(`https://mcp.cloudflare.com${USAGE_EVENTS_PATH}`, {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          const bytes = new TextEncoder().encode(text)
          for (let i = 0; i < bytes.length; i += 4096) {
            controller.enqueue(bytes.slice(i, i + 4096))
          }
          controller.close()
        }
      })
    })
  }

  async function handle(request: Request) {
    const ctx = createExecutionContext()
    const response = await handleUsageEvents(request, env, ctx, KNOWN)
    await waitOnExecutionContext(ctx)
    return response
  }

  it('forwards the events that pass to Sparrow with the source key, and answers 204', async () => {
    turnOn()
    const received: Array<{ key: string | null; body: unknown }> = []
    server.use(
      http.post(SPARROW_BATCH, async ({ request }) => {
        received.push({
          key: request.headers.get('Sparrow-Source-Key'),
          body: await request.json()
        })
        return new HttpResponse(null, { status: 200 })
      })
    )
    const response = await handle(post({ view: VIEW, events: [EVENT, { ...EVENT, app: 'nope' }] }))
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(received).toEqual([
      {
        key: 'test-source-key',
        body: {
          events: [
            {
              eventType: 'event',
              deviceId: VIEW,
              event: 'mcp app: workers_diagram open_link - - claude',
              properties: EVENT,
              userAgent: 'cloudflare-mcp-apps'
            }
          ]
        }
      }
    ])
  })

  it('records each event that passes in Analytics Engine, anonymously, weighted by the sample rate', async () => {
    turnOn({ APP_EVENTS_SAMPLE_RATE: '0.25' })
    server.use(http.post(SPARROW_BATCH, () => new HttpResponse(null, { status: 200 })))
    const writes = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const control = { ...EVENT, action: 'control', control: 'inspect' } as const
    const response = await handle(
      post({ view: VIEW, events: [EVENT, control, { ...EVENT, app: 'nope' }] })
    )
    expect(response.status).toBe(204)
    const points = writes.mock.calls.map(([point]) => point)
    expect(points).toHaveLength(2)
    expect(points[1]).toEqual({
      indexes: ['mcp_app_event'],
      blobs: [
        'cloudflare-api',
        expect.any(String),
        null,
        'workers_diagram',
        'control',
        'inspect',
        null,
        'claude',
        'inline',
        'dark',
        '600-899',
        'en',
        VIEW
      ],
      doubles: [4]
    })
    expect(points[0]?.blobs?.[5]).toBeNull()
  })

  it('records nothing in Analytics Engine when usage events are off', async () => {
    const writes = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await handle(post({ view: VIEW, events: [EVENT] }))
    expect(writes).not.toHaveBeenCalled()
  })

  it('reads a body without Content-Length, up to the cap', async () => {
    turnOn()
    const received: Array<unknown> = []
    server.use(
      http.post(SPARROW_BATCH, async ({ request }) => {
        received.push(await request.json())
        return new HttpResponse(null, { status: 200 })
      })
    )
    const request = streamed(JSON.stringify({ view: VIEW, events: [EVENT] }))
    expect(request.headers.get('Content-Length')).toBeNull()
    expect((await handle(request)).status).toBe(204)
    expect(received).toHaveLength(1)
  })

  it('sends nothing when usage events are off', async () => {
    // No Sparrow handler: MSW fails the test on any outbound request.
    const response = await handle(post({ view: VIEW, events: [EVENT] }))
    expect(response.status).toBe(204)
  })

  it('sends nothing when no event passes', async () => {
    turnOn()
    const response = await handle(post({ view: VIEW, events: [{ ...EVENT, app: 'nope' }] }))
    expect(response.status).toBe(204)
  })

  it.each([
    ['a body that is not JSON', post('{'), 400],
    ['a view ID that is not a random UUID', post({ view: 'user-123', events: [EVENT] }), 400],
    ['too many events', post({ view: VIEW, events: Array.from({ length: 21 }, () => EVENT) }), 400],
    ['too long a body', post({ view: VIEW, events: [EVENT] }, { 'Content-Length': '20000' }), 413],
    ['too long a body without Content-Length', streamed('x'.repeat(17 * 1024)), 413],
    ['a GET', new Request(`https://mcp.cloudflare.com${USAGE_EVENTS_PATH}`), 405]
  ])('refuses %s without sending anything', async (_, request, status) => {
    turnOn()
    expect((await handle(request)).status).toBe(status)
  })

  it('answers 429 and sends nothing when the rate limit is spent', async () => {
    turnOn()
    // No Sparrow handler: MSW fails the test on any outbound request.
    const limited = { ...env, APP_EVENTS_LIMITER: { limit: async () => ({ success: false }) } }
    const ctx = createExecutionContext()
    const response = await handleUsageEvents(
      post({ view: VIEW, events: [EVENT] }),
      limited as unknown as Env,
      ctx,
      KNOWN
    )
    await waitOnExecutionContext(ctx)
    expect(response.status).toBe(429)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
  })

  it('is routed before authentication, and answers a CORS preflight', async () => {
    const response = await exports.default.fetch(
      new Request(`https://mcp.cloudflare.com${USAGE_EVENTS_PATH}`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://abc.claudemcpcontent.com',
          'Access-Control-Request-Method': 'POST'
        }
      })
    )
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS')
  })
})

describe('withUsageEventsTag', () => {
  it('builds each App’s tagged HTML once per isolate, and again only when the tag changes', () => {
    taggedHtml.reset()
    parsedConfigs.reset()
    const html = '<html><head></head></html>'
    expect(withUsageEventsTag(html, 'workers_diagram')).toBe(html)
    turnOn()
    const first = withUsageEventsTag(html, 'workers_diagram')
    expect(withUsageEventsTag(html, 'workers_diagram')).toBe(first)
    expect(taggedHtml.size).toBe(1)
    // Off, then on: two configs parsed, however many reads.
    expect(parsedConfigs.size).toBe(2)
    turnOn({ APP_EVENTS_SAMPLE_RATE: '0.5' })
    const half = withUsageEventsTag(html, 'workers_diagram')
    expect(half).toContain('&quot;rate&quot;:0.5')
    expect(taggedHtml.size).toBe(1)
  })
})

describe('usageEventsMeta', () => {
  it('turns events on with this Worker’s URL only when Sparrow has a key', () => {
    expect(usageEventsMeta('workers_diagram')).toBeUndefined()
    turnOn()
    expect(usageEventsMeta('workers_diagram')).toEqual({
      [USAGE_EVENTS_META_KEY]: { url: URL_ON, app: 'workers_diagram' }
    })
  })

  it('turns events on for the sampled share of results', () => {
    turnOn({ APP_EVENTS_SAMPLE_RATE: '0.25' })
    expect(usageEventsMeta('workers_diagram', () => 0.2)).toBeDefined()
    expect(usageEventsMeta('workers_diagram', () => 0.3)).toBeUndefined()
  })
})
