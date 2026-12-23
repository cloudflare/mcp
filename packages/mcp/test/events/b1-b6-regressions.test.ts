/* oxlint-disable typescript/no-unsafe-call */
import { McpServer, ProtocolErrorCode, createMcpHandler } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { EventErrorCode, createEventsExtension, event } from '../../src/beta/events/index.js'
import type { EventSpec } from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { DEFAULT_MAX_EVENTS, decodeCursor } from '../../src/beta/events/shared.js'
import { validateAndCanonicalizeWebhookUrl } from '../../src/beta/events/webhook/index.js'
import { createEventHub } from '../../src/beta/events/workers/index.js'
import { createContext, createContextKey, createServer } from '../../src/index.js'
import {
  SECRET_A,
  SqliteHubNamespace,
  createEchoWebhookHandler,
  createWorkersFixture,
  mockVerifiedWebhook,
  modernRequest,
  openSseReader,
  rpc,
  stubClock,
  subscribeWebhook,
  unsubscribeWebhook,
  userContext
} from './helpers.js'

describe('B1-B6 & Reconciliation Regression Tests', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('B4: canonicalizes trailing-dot hostnames and empty query string ?', () => {
    const a = validateAndCanonicalizeWebhookUrl('https://hooks.example.com/x')
    const b = validateAndCanonicalizeWebhookUrl('https://hooks.example.com./x')
    const c = validateAndCanonicalizeWebhookUrl('https://hooks.example.com/x?')
    expect(a).toEqual({
      ok: true,
      url: 'https://hooks.example.com/x',
      host: 'hooks.example.com',
      origin: 'https://hooks.example.com'
    })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('B1: verification throttling isolates principals on a shared host (principal A cannot DoS principal B)', async () => {
    const ev = event({
      name: 'b1.ev',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { webhook: { authorize: () => true } }
    })
    const fixture = createWorkersFixture({ name: 'b1-do', events: [ev] })
    const server = fixture.server
    mockVerifiedWebhook()

    for (let i = 0; i < 10; i += 1) {
      await subscribeWebhook(server, 'b1.ev', `https://hooks.shared.example.com/p/${i}`, SECRET_A, {
        user: 'principal:A'
      })
    }
    const blockedA = await subscribeWebhook(
      server,
      'b1.ev',
      'https://hooks.shared.example.com/p/10',
      SECRET_A,
      { user: 'principal:A' }
    )
    expect(blockedA.error?.code).toBe(-32_025)

    // Principal B on the EXACT same shared host still succeeds!
    const okB = await subscribeWebhook(
      server,
      'b1.ev',
      'https://hooks.shared.example.com/p/b1',
      SECRET_A,
      { user: 'principal:B' }
    )
    expect(okB.error).toBeUndefined()
  })

  it('rejects non-JSON-round-trippable filter outputs (Date, Set) with -32602 across memory and Workers while preserving direct-pull handlers', async () => {
    const tagged = event({
      name: 'filter.set',
      inputSchema: z.object({
        tags: z.array(z.string()).transform((list) => new Set(list))
      }),
      payloadSchema: z.object({ tag: z.string() }),
      matches: ({ args, occurrence }) => args.tags.has(occurrence.data.tag),
      delivery: { poll: true, push: true, webhook: true }
    })
    const directDate = event({
      name: 'filter.direct_date',
      inputSchema: z.object({
        since: z.string().transform((s) => new Date(s))
      }),
      payloadSchema: z.object({ iso: z.string() }),
      delivery: {
        poll: {
          handle: async ({ args, maxEvents }) => ({
            events: [{ data: { iso: `${args.since.toISOString()}|max=${maxEvents}` } }],
            cursor: null
          })
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const memServer = createServer({
      name: 'filter-mem',
      version: '1.0.0',
      events: [tagged, directDate],
      eventRuntime: memoryEventRuntime({ fetch: hook.handler })
    })
    const workers = createWorkersFixture({ name: 'filter-do', events: [tagged, directDate] })
    mockVerifiedWebhook()

    for (const server of [memServer, workers.server]) {
      const pollRes = await rpc(server, 'events/poll', {
        name: 'filter.set',
        arguments: { tags: ['urgent'] }
      })
      expect(pollRes.error?.code).toBe(ProtocolErrorCode.InvalidParams)

      const streamRes = await server.fetch(
        modernRequest('events/stream', {
          name: 'filter.set',
          arguments: { tags: ['urgent'] }
        }),
        userContext('user:filter')
      )
      expect((await streamRes.json()).error?.code).toBe(ProtocolErrorCode.InvalidParams)

      const subRes = await subscribeWebhook(
        server,
        'filter.set',
        'https://hooks.example.com/set',
        SECRET_A,
        { user: 'user:filter', arguments: { tags: ['urgent'] } }
      )
      expect(subRes.error?.code).toBe(ProtocolErrorCode.InvalidParams)

      // Direct-pull handlers still receive non-JSON transforms and resolved default maxEvents
      const directRes = await rpc(server, 'events/poll', {
        name: 'filter.direct_date',
        arguments: { since: '2026-01-01T00:00:00.000Z' }
      })
      expect(directRes.error).toBeUndefined()
      expect(directRes.result.events[0].data.iso).toBe(
        `2026-01-01T00:00:00.000Z|max=${DEFAULT_MAX_EVENTS}`
      )
    }
  })

  it('preserves wire-arg subscriptionId identity, avoids hub double-parsing, and delivers validated JSON args to Workers onUnsubscribe', async () => {
    const onSubscribeArgs: Array<unknown> = []
    const onUnsubscribeArgs: Array<unknown> = []
    const transformed = event({
      name: 'filter.json_transform',
      inputSchema: z.object({
        // String -> number transform fails if parsed a second time by the hub!
        minCode: z.string().transform((value) => Number.parseInt(value, 10)),
        region: z.string().default('us')
      }),
      payloadSchema: z.object({ code: z.number(), region: z.string() }),
      matches: ({ args, occurrence }) =>
        typeof args.minCode === 'number' &&
        occurrence.data.code >= args.minCode &&
        occurrence.data.region === args.region,
      delivery: {
        poll: true,
        push: true,
        webhook: {
          onSubscribe: ({ args }) => {
            onSubscribeArgs.push(args)
          },
          onUnsubscribe: ({ args }) => {
            onUnsubscribeArgs.push(args)
          }
        }
      }
    })

    const fixture = createWorkersFixture({ name: 'json-transform-do', events: [transformed] })
    const hook = mockVerifiedWebhook()

    // Subscribe with wire arguments { minCode: '10' } (omitting defaulted region)
    const subA = await subscribeWebhook(
      fixture.server,
      'filter.json_transform',
      'https://hooks.example.com/t',
      SECRET_A,
      { user: 'user:t', arguments: { minCode: '10' } }
    )
    expect(subA.error).toBeUndefined()

    // Distinct wire arguments { minCode: '10', region: 'us' } produce a distinct subscriptionId
    const subB = await subscribeWebhook(
      fixture.server,
      'filter.json_transform',
      'https://hooks.example.com/t',
      SECRET_A,
      { user: 'user:t', arguments: { minCode: '10', region: 'us' } }
    )
    expect(subB.error).toBeUndefined()
    expect(subB.result.id).not.toBe(subA.result.id)

    await fixture.server.events.publish(transformed, {
      eventId: 'hit',
      data: { code: 12, region: 'us' }
    })
    await fixture.server.events.publish(transformed, {
      eventId: 'miss',
      data: { code: 5, region: 'us' }
    })

    // Poll on Workers uses hub-side matcher without re-running inputSchema on already-transformed number
    const initialPoll = await rpc(fixture.server, 'events/poll', {
      name: 'filter.json_transform',
      arguments: { minCode: '10' }
    })
    await fixture.server.events.publish(transformed, {
      eventId: 'poll-hit',
      data: { code: 20, region: 'us' }
    })
    const nextPoll = await rpc(fixture.server, 'events/poll', {
      name: 'filter.json_transform',
      arguments: { minCode: '10' },
      cursor: initialPoll.result.cursor
    })
    expect(nextPoll.result.events.map((e: { eventId: string }) => e.eventId)).toEqual(['poll-hit'])

    await fixture.queue.drainDue(fixture.runtime)
    expect(hook.deliveries.filter((d) => d.json.eventId === 'hit')).toHaveLength(2)
    expect(hook.deliveries.filter((d) => d.json.eventId === 'miss')).toHaveLength(0)

    // Unsubscribe subB interactively and revoke subA in background: both receive validated JSON args
    const unsubB = await unsubscribeWebhook(
      fixture.server,
      'filter.json_transform',
      'https://hooks.example.com/t',
      { user: 'user:t', arguments: { minCode: '10', region: 'us' } }
    )
    expect(unsubB.error).toBeUndefined()

    const revoked = await fixture.server.events.revoke({ principal: 'user:t' })
    expect(revoked.revokedCount).toBe(1)

    expect(onSubscribeArgs).toEqual([
      { minCode: 10, region: 'us' },
      { minCode: 10, region: 'us' }
    ])
    expect(onUnsubscribeArgs).toEqual([
      { minCode: 10, region: 'us' },
      { minCode: 10, region: 'us' }
    ])
  })

  it('isolates default options.context per request in createEventsExtension', async () => {
    const kSeen = createContextKey<string>('default')
    const observed: Array<string> = []
    const ev = event({
      name: 'ctx.iso',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        poll: {
          authorize: (_input, ctx) => {
            observed.push(ctx.get(kSeen))
            ctx.set(kSeen, 'mutated-by-request')
            return true
          }
        }
      }
    })
    const sharedDefault = createContext().set(kSeen, 'shared-initial')
    const ext = createEventsExtension({ events: [ev], context: sharedDefault })
    const run = async () =>
      ext.handleRequest(modernRequest('events/poll', { name: 'ctx.iso' }), (extension, req) =>
        createMcpHandler(
          () => new McpServer({ name: 'iso', version: '1' }, { extensions: [extension] }),
          { responseMode: 'auto' }
        ).fetch(req)
      )

    await run()
    await run()
    expect(observed).toEqual(['shared-initial', 'shared-initial'])
    expect(sharedDefault.get(kSeen)).toBe('shared-initial')
  })

  it('advances heartbeat cursor on quiet filtered Workers SSE streams when non-matching events publish', async () => {
    const filtered = event({
      name: 'sse.quiet_filtered',
      inputSchema: z.object({ channel: z.string() }),
      payloadSchema: z.object({ channel: z.string() }),
      matches: ({ args, occurrence }) => args.channel === occurrence.data.channel,
      delivery: { push: true }
    })
    const fixture = createWorkersFixture({ name: 'quiet-sse-do', events: [filtered] })
    const controller = new AbortController()
    const response = await fixture.server.fetch(
      modernRequest(
        'events/stream',
        { name: 'sse.quiet_filtered', arguments: { channel: 'alpha' }, heartbeatMs: 1000 },
        { signal: controller.signal }
      ),
      userContext('user:sse')
    )
    const reader = openSseReader(response)
    try {
      const active = await reader.next()
      expect(active?.method).toBe('notifications/events/active')
      const initialSeq = decodeCursor(active!.params.cursor, 'sse.quiet_filtered').seq
      expect(initialSeq).toBe(0)

      // Publish non-matching events while the filtered stream stays idle
      await fixture.server.events.publish(filtered, {
        eventId: 'other-1',
        data: { channel: 'beta' }
      })
      await fixture.server.events.publish(filtered, {
        eventId: 'other-2',
        data: { channel: 'gamma' }
      })

      const heartbeat = await reader.next()
      expect(heartbeat?.method).toBe('notifications/events/heartbeat')
      const hbSeq = decodeCursor(heartbeat!.params.cursor, 'sse.quiet_filtered').seq
      expect(hbSeq).toBe(2)
    } finally {
      controller.abort()
      await reader.cancel()
    }
  })

  it('disables webhooks on memoryEventRuntime() unless fetch is explicitly provided', async () => {
    const ev = event({
      name: 'mem.optin',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true, webhook: true }
    })
    const runtime = memoryEventRuntime()
    expect(runtime.supportsWebhook?.()).toBe(false)

    const server = createServer({
      name: 'mem-no-fetch',
      version: '1.0.0',
      events: [ev],
      eventRuntime: runtime
    })
    const list = await rpc(server, 'events/list')
    expect(list.result.events[0].delivery).toEqual(['poll'])

    const sub = await subscribeWebhook(
      server,
      'mem.optin',
      'https://hooks.example.com/optin',
      SECRET_A,
      { user: 'alice' }
    )
    expect(sub.error?.code).toBe(-32_026)

    const unsub = await unsubscribeWebhook(server, 'mem.optin', 'https://hooks.example.com/optin', {
      user: 'alice'
    })
    expect(unsub.error?.code).toBe(-32_026)
  })

  it('delivers unscoped publishes for hub-registered events without matches even when subscriber passed args', async () => {
    const broadcast = event({
      name: 'hub.broadcast_with_args',
      payloadSchema: z.object({ msg: z.string() }),
      delivery: { webhook: true }
    })
    const fixture = createWorkersFixture({ name: 'hub-nomatch', events: [broadcast] })
    const hook = mockVerifiedWebhook()

    const sub = await subscribeWebhook(
      fixture.server,
      'hub.broadcast_with_args',
      'https://hooks.example.com/nomatch',
      SECRET_A,
      { user: 'alice', arguments: { extra: 'ignored' } }
    )
    expect(sub.error).toBeUndefined()

    await fixture.server.events.publish(broadcast, {
      eventId: 'evt_broadcast_1',
      data: { msg: 'hello' }
    })
    await fixture.queue.drainDue(fixture.runtime)
    expect(hook.deliveries.map((d) => String(d.json.eventId))).toEqual(['evt_broadcast_1'])
  })

  it('supports additive schema defaults on refresh and unsubscribe across memory and Workers runtimes', async () => {
    const hook = createEchoWebhookHandler()
    const memRuntime = memoryEventRuntime({ fetch: hook.handler })

    const v1Event = event({
      name: 'schema.evolve',
      inputSchema: z.object({ accountId: z.string() }),
      payloadSchema: z.object({ accountId: z.string(), tier: z.string() }),
      matches: ({ args, occurrence }) => occurrence.data.accountId === args.accountId,
      delivery: { webhook: true }
    })
    const v2UnsubArgs: Array<unknown> = []
    const v2Event = event({
      name: 'schema.evolve',
      inputSchema: z.object({
        accountId: z.string(),
        tier: z.string().default('standard')
      }),
      payloadSchema: z.object({ accountId: z.string(), tier: z.string() }),
      matches: ({ args, occurrence }) =>
        occurrence.data.accountId === args.accountId && occurrence.data.tier === args.tier,
      delivery: {
        webhook: {
          onUnsubscribe: ({ args }) => {
            v2UnsubArgs.push(args)
          }
        }
      }
    })

    // Memory runtime: subscribe with v1, then refresh & unsubscribe with v2 sharing the same runtime
    const memV1 = createServer({
      name: 'evolve-mem',
      version: '1.0.0',
      events: [v1Event],
      eventRuntime: memRuntime
    })
    const memSub1 = await subscribeWebhook(
      memV1,
      'schema.evolve',
      'https://hooks.example.com/evolve',
      SECRET_A,
      { user: 'alice', arguments: { accountId: 'a1' } }
    )
    expect(memSub1.error).toBeUndefined()

    const memV2 = createServer({
      name: 'evolve-mem',
      version: '2.0.0',
      events: [v2Event],
      eventRuntime: memRuntime
    })
    // Refresh under v2 updates persisted canonicalArgs and keeps same subscriptionId
    const memRefresh = await subscribeWebhook(
      memV2,
      'schema.evolve',
      'https://hooks.example.com/evolve',
      SECRET_A,
      { user: 'alice', arguments: { accountId: 'a1' } }
    )
    expect(memRefresh.error).toBeUndefined()
    expect(memRefresh.result.id).toBe(memSub1.result.id)

    // Unsubscribe directly from v2 without error even when validated canonicalArgs gained a default
    const memUnsub = await unsubscribeWebhook(
      memV2,
      'schema.evolve',
      'https://hooks.example.com/evolve',
      { user: 'alice', arguments: { accountId: 'a1' } }
    )
    expect(memUnsub.error).toBeUndefined()

    // Workers runtime: subscribe with v1, upgrade DO hub & server to v2 sharing SQLite storage,
    // verify v2 matches & background revoke onUnsubscribe see the new default after refresh,
    // and verify unsubscribe works even without a prior refresh.
    let activeHubEvents: ReadonlyArray<EventSpec> = [v1Event]
    const sharedHub = new SqliteHubNamespace((state) => {
      const Hub = createEventHub({ events: activeHubEvents })
      return new Hub(state, undefined)
    })
    const workersV1 = createWorkersFixture({
      name: 'evolve-do',
      events: [v1Event],
      hub: sharedHub
    })
    const wSub1 = await subscribeWebhook(
      workersV1.server,
      'schema.evolve',
      'https://hooks.example.com/evolve-w1',
      SECRET_A,
      { user: 'bob', arguments: { accountId: 'a1' } }
    )
    const wSub2 = await subscribeWebhook(
      workersV1.server,
      'schema.evolve',
      'https://hooks.example.com/evolve-w2',
      SECRET_A,
      { user: 'bob', arguments: { accountId: 'a1' } }
    )
    expect(wSub1.error).toBeUndefined()
    expect(wSub2.error).toBeUndefined()

    // Deploy v2: swap hub events and cold-restart DO partitions on the same SQLite DB
    activeHubEvents = [v2Event]
    sharedHub.restartAll()
    const workersV2 = createWorkersFixture({
      name: 'evolve-do',
      events: [v2Event],
      hub: sharedHub
    })
    // wSub2 unsubscribes under v2 WITHOUT refreshing first -> succeeds because canonical_args isn't in WHERE
    const wUnsub2 = await unsubscribeWebhook(
      workersV2.server,
      'schema.evolve',
      'https://hooks.example.com/evolve-w2',
      { user: 'bob', arguments: { accountId: 'a1' } }
    )
    expect(wUnsub2.error).toBeUndefined()

    // wSub1 refreshes under v2 -> updates canonical_args to include tier: 'standard'
    const wRefresh1 = await subscribeWebhook(
      workersV2.server,
      'schema.evolve',
      'https://hooks.example.com/evolve-w1',
      SECRET_A,
      { user: 'bob', arguments: { accountId: 'a1' } }
    )
    expect(wRefresh1.error).toBeUndefined()
    expect(wRefresh1.result.id).toBe(wSub1.result.id)

    await workersV2.server.events.publish(v2Event, {
      eventId: 'evolve_hit',
      data: { accountId: 'a1', tier: 'standard' }
    })
    await workersV2.server.events.publish(v2Event, {
      eventId: 'evolve_miss',
      data: { accountId: 'a1', tier: 'enterprise' }
    })
    await workersV2.queue.drainDue(workersV2.runtime)
    expect(workersV2.webhook!.deliveries.map((d) => String(d.json.eventId))).toEqual(['evolve_hit'])

    v2UnsubArgs.length = 0
    await workersV2.server.events.revoke({ principal: 'bob' })
    expect(v2UnsubArgs).toEqual([{ accountId: 'a1', tier: 'standard' }])
  })

  it('skips onUnsubscribe rollback when an in-flight Workers subscribe is superseded by a concurrent retry', async () => {
    let subscribeCalls = 0
    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let allowFirstToContinue!: () => void
    const firstGate = new Promise<void>((resolve) => {
      allowFirstToContinue = resolve
    })
    let releaseSecondEntered!: () => void
    const secondEntered = new Promise<void>((resolve) => {
      releaseSecondEntered = resolve
    })
    const unsubCalls: Array<{ subscriptionId: string; reason: string }> = []

    const retryEvent = event({
      name: 'concurrent.retry',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        webhook: {
          onSubscribe: async () => {
            subscribeCalls += 1
            if (subscribeCalls === 1) {
              releaseFirst()
              await firstGate
            } else if (subscribeCalls === 2) {
              releaseSecondEntered()
            }
          },
          onUnsubscribe: ({ subscriptionId, reason }) => {
            unsubCalls.push({ subscriptionId, reason })
          }
        }
      }
    })

    const fixture = createWorkersFixture({ name: 'concurrent-retry-do', events: [retryEvent] })
    mockVerifiedWebhook()

    const firstPromise = subscribeWebhook(
      fixture.server,
      'concurrent.retry',
      'https://hooks.example.com/retry',
      SECRET_A,
      { user: 'alice' }
    )
    await firstEntered

    // Second subscribe (retry) takes over pending_subscribes while first is paused in onSubscribe
    const secondPromise = subscribeWebhook(
      fixture.server,
      'concurrent.retry',
      'https://hooks.example.com/retry',
      SECRET_A,
      { user: 'alice' }
    )
    // Wait deterministically until the retry enters onSubscribe (after taking over pending_subscribes)
    await secondEntered
    allowFirstToContinue()

    const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise])
    expect(firstRes.error?.code).toBe(ProtocolErrorCode.InternalError)
    expect(secondRes.error).toBeUndefined()
    // Cancelled first call MUST NOT tear down the retry's upstream setup via onUnsubscribe
    expect(unsubCalls).toEqual([])
  })

  it('sanitizes throwing matches predicate errors on Workers SSE streams (replay and live)', async () => {
    const flaky = event({
      name: 'workers.flaky_match',
      inputSchema: z.object({ tenant: z.string() }),
      payloadSchema: z.object({ tenant: z.string(), poison: z.boolean().default(false) }),
      matches: ({ args, occurrence }) => {
        if (occurrence.data.poison) {
          throw new Error('secret internal matcher stack')
        }
        return occurrence.data.tenant === args.tenant
      },
      delivery: { poll: true, push: true }
    })
    const fixture = createWorkersFixture({ name: 'flaky-workers-sse', events: [flaky] })
    const initial = await rpc(fixture.server, 'events/poll', {
      name: 'workers.flaky_match',
      arguments: { tenant: 't1' }
    })
    await fixture.server.events.publish(flaky, {
      eventId: 'replay_poison',
      data: { tenant: 't1', poison: true }
    })
    const controller = new AbortController()
    const response = await fixture.server.fetch(
      modernRequest(
        'events/stream',
        { name: 'workers.flaky_match', arguments: { tenant: 't1' }, cursor: initial.result.cursor },
        { signal: controller.signal }
      ),
      userContext('user:flaky')
    )
    const reader = openSseReader(response)
    try {
      const active = await reader.next()
      expect(active?.method).toBe('notifications/events/active')
      const replayErr = await reader.next()
      expect(replayErr?.method).toBe('notifications/events/error')
      expect(replayErr?.params.error).toEqual({
        code: ProtocolErrorCode.InternalError,
        message: 'Event filter failed'
      })
      await fixture.server.events.publish(flaky, {
        eventId: 'live_poison',
        data: { tenant: 't1', poison: true }
      })
      const liveErr = await reader.next()
      expect(liveErr?.method).toBe('notifications/events/error')
      expect(liveErr?.params.error).toEqual({
        code: ProtocolErrorCode.InternalError,
        message: 'Event filter failed'
      })
    } finally {
      controller.abort()
      await reader.cancel()
    }
  })

  it('stops draining queued backlog items in memoryEventRuntime once subscription expires mid-flush', async () => {
    const clock = stubClock()
    const deliveredIds: Array<string> = []
    const unsubReasons: Array<string> = []
    const echo = createEchoWebhookHandler((req) => {
      deliveredIds.push(String(req.json.eventId))
      // Slow receiver advances clock past subscription TTL during first delivery
      clock.advance(5000)
      return new Response(null, { status: 204 })
    })
    const ev = event({
      name: 'mem.mid_flush_expiry',
      payloadSchema: z.object({ n: z.number() }),
      delivery: {
        webhook: {
          onUnsubscribe: ({ reason }) => {
            unsubReasons.push(reason)
          }
        }
      }
    })
    const runtime = memoryEventRuntime({ now: clock.now, fetch: echo.handler })
    const server = createServer({
      name: 'mid-flush',
      version: '1',
      events: [ev],
      eventRuntime: runtime
    })
    const sub = await subscribeWebhook(
      server,
      'mem.mid_flush_expiry',
      'https://hooks.example.com/slow',
      SECRET_A,
      { user: 'alice', ttlMs: 1000 }
    )
    expect(sub.error).toBeUndefined()
    await server.events.publish(ev, { eventId: 'evt_1', data: { n: 1 } })
    await server.events.publish(ev, { eventId: 'evt_2', data: { n: 2 } })
    await runtime.flush()
    expect(deliveredIds).toEqual(['evt_1'])
    expect(unsubReasons).toEqual(['expired'])
  })

  it.each(['memory', 'workers'] as const)(
    'fences push authorize/revoke race so revoke during authorize rejects openStream (%s)',
    async (kind) => {
      let authCount = 0
      let releaseAuthEntered!: () => void
      const authEntered = new Promise<void>((resolve) => {
        releaseAuthEntered = resolve
      })
      let allowAuthFinish!: () => void
      const authGate = new Promise<void>((resolve) => {
        allowAuthFinish = resolve
      })
      const guarded = event({
        name: 'push.revoke_race',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: {
          push: {
            authorize: async () => {
              authCount += 1
              if (authCount === 1) {
                releaseAuthEntered()
                await authGate
              }
              return true
            }
          }
        }
      })
      const clock = stubClock()
      const workers =
        kind === 'workers'
          ? createWorkersFixture({ name: 'push-race-do', events: [guarded] })
          : undefined
      const server =
        workers?.server ??
        createServer({
          name: 'push-race-mem',
          version: '1',
          events: [guarded],
          eventRuntime: memoryEventRuntime({ now: clock.now })
        })
      const advance = (ms: number) => {
        if (workers) {
          workers.clock.advance(ms)
        } else {
          clock.advance(ms)
        }
      }

      const streamPromise = server.fetch(
        modernRequest('events/stream', { name: 'push.revoke_race' }),
        userContext('alice')
      )
      await authEntered
      await server.events.revoke({ principal: 'alice', event: guarded })
      allowAuthFinish()

      const res = await streamPromise
      expect(await res.json()).toMatchObject({ error: { code: EventErrorCode.Forbidden } })

      // A subsequent fresh stream after time advances succeeds cleanly
      advance(10)
      const controller = new AbortController()
      const freshRes = await server.fetch(
        modernRequest('events/stream', { name: 'push.revoke_race' }, { signal: controller.signal }),
        userContext('alice')
      )
      const reader = openSseReader(freshRes)
      try {
        const active = await reader.next()
        expect(active?.method).toBe('notifications/events/active')
      } finally {
        controller.abort()
        await reader.cancel()
      }
    }
  )

  it.each(['memory', 'workers'] as const)(
    'skips occurrences whose matches predicate throws during filtered events/poll without stalling or leaking (%s)',
    async (kind) => {
      const flakyPoll = event({
        name: 'poll.flaky_match',
        inputSchema: z.object({ tenant: z.string() }),
        payloadSchema: z.object({ tenant: z.string(), poison: z.boolean().default(false) }),
        matches: ({ args, occurrence }) => {
          if (occurrence.data.poison) {
            throw new Error('secret poll matcher failure')
          }
          return occurrence.data.tenant === args.tenant
        },
        delivery: { poll: true }
      })
      const server =
        kind === 'workers'
          ? createWorkersFixture({ name: 'flaky-poll-do', events: [flakyPoll] }).server
          : createServer({ name: 'flaky-poll-mem', version: '1', events: [flakyPoll] })

      const init = await rpc(server, 'events/poll', {
        name: 'poll.flaky_match',
        arguments: { tenant: 't1' }
      })
      await server.events.publish(flakyPoll, {
        eventId: 'poison_1',
        data: { tenant: 't1', poison: true }
      })
      await server.events.publish(flakyPoll, {
        eventId: 'good_2',
        data: { tenant: 't1', poison: false }
      })

      const next = await rpc(server, 'events/poll', {
        name: 'poll.flaky_match',
        arguments: { tenant: 't1' },
        cursor: init.result.cursor
      })
      expect(next.error).toBeUndefined()
      expect(next.result.events.map((e: { eventId: string }) => e.eventId)).toEqual(['good_2'])
      expect(next.result.cursor).not.toBe(init.result.cursor)
    }
  )
})
