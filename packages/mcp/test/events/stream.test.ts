// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-unsafe-dictionary-type, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  SUBSCRIPTION_ID_META_KEY,
  createMcpHandler
} from '@modelcontextprotocol/server'
import { createContextKey, createContext, createServer } from '../../src/index.js'
import { EventErrorCode, createEventsExtension, defineEvent } from '../../src/beta/events/index.js'
import type { EventRuntime, PushAuthorizeResult } from '../../src/beta/events/index.js'
import type { RuntimeStreamInput } from '../../src/beta/events/runtime.js'
import { ensureSseFlushHeader } from '../../src/beta/events/stream.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { kAuth } from '../../src/oauth/auth.js'
import { mcpRequest } from './helpers.js'
import { base64Sentinel, modernRequest, openSseReader, sendModern } from './helpers.js'

describe('MCP Events Beta — live SSE push delivery (events/stream)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const OrderUpdated = defineEvent({
    name: 'order.updated',
    inputSchema: z.object({ orderId: z.string() }),
    payloadSchema: z.object({
      orderId: z.string(),
      status: z.enum(['placed', 'paid', 'fulfilled']),
      priority: z.number().default(1)
    }),
    matches: ({ args, event }) => args.orderId === event.data.orderId,
    delivery: { poll: true, push: true }
  })

  it('advertises push only when enabled and supported by runtime, and returns -32026 otherwise', async () => {
    const pollOnly = defineEvent({
      name: 'only.poll',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })
    const pushOnly = defineEvent({
      name: 'only.push',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { push: true }
    })
    const both = defineEvent({
      name: 'both.modes',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true, push: true }
    })
    const directPull = defineEvent({
      name: 'direct.pull',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: async () => ({ events: [], cursor: null }) }
    })

    // Default memoryEventRuntime supports openStream -> advertises ['poll'], ['push'], ['poll', 'push'], ['poll']
    const fullServer = createServer({
      name: 'full',
      version: '1.0.0',
      events: [pollOnly, pushOnly, both, directPull]
    })
    const listedFull = await sendModern(fullServer, 'events/list')
    expect(listedFull.status).toBe(200)
    expect(
      listedFull.body.result.events.map((e: { name: string; delivery: Array<string> }) => [
        e.name,
        e.delivery
      ])
    ).toEqual([
      ['only.poll', ['poll']],
      ['only.push', ['push']],
      ['both.modes', ['poll', 'push']],
      ['direct.pull', ['poll']]
    ])

    // events/stream on poll-only and direct-pull events -> -32026 Unsupported { feature: 'deliveryMode', value: 'push' }
    for (const name of ['only.poll', 'direct.pull']) {
      const res = await sendModern(fullServer, 'events/stream', { name, cursor: null })
      expect(res.status).toBe(200)
      expect(res.response.headers.get('content-type')).toContain('application/json')
      expect(res.body.error.code).toBe(EventErrorCode.Unsupported)
      expect(res.body.error.data).toEqual({ feature: 'deliveryMode', value: 'push' })
    }

    // events/poll on push-only event -> -32026 Unsupported { feature: 'deliveryMode', value: 'poll' }
    const pollPushOnly = await sendModern(fullServer, 'events/poll', {
      name: 'only.push',
      cursor: null
    })
    expect(pollPushOnly.body.error.code).toBe(EventErrorCode.Unsupported)
    expect(pollPushOnly.body.error.data).toEqual({ feature: 'deliveryMode', value: 'poll' })

    // Custom poll-only EventRuntime (no openStream) -> does not advertise 'push', rejects events/stream with -32026
    const base = memoryEventRuntime()
    const pollOnlyRuntime: EventRuntime = {
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      revoke: (input) => base.revoke(input)
    }
    const pollRuntimeServer = createServer({
      name: 'poll-runtime',
      version: '1.0.0',
      events: [both],
      eventRuntime: pollOnlyRuntime
    })
    const listedPollRuntime = await sendModern(pollRuntimeServer, 'events/list')
    expect(listedPollRuntime.body.result.events[0].delivery).toEqual(['poll'])

    const streamOnPollRuntime = await sendModern(pollRuntimeServer, 'events/stream', {
      name: 'both.modes',
      cursor: null
    })
    expect(streamOnPollRuntime.status).toBe(200)
    expect(streamOnPollRuntime.response.headers.get('content-type')).toContain('application/json')
    expect(streamOnPollRuntime.body.error.code).toBe(EventErrorCode.Unsupported)
    expect(streamOnPollRuntime.body.error.data).toEqual({ feature: 'deliveryMode', value: 'push' })

    // Push-only event on poll-only runtime fails fast (cannot advertise empty delivery[])
    expect(() =>
      createServer({
        name: 'bad-runtime',
        version: '1.0.0',
        events: [pushOnly],
        eventRuntime: pollOnlyRuntime
      })
    ).toThrow(/no delivery modes supported/)

    // Empty delivery object rejected at runtime as well as compile time
    const emptyDelivery = {
      name: 'empty.delivery',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {}
    } as never
    expect(() => createServer({ name: 'bad', version: '1.0.0', events: [emptyDelivery] })).toThrow(
      /must enable at least one supported delivery mode/
    )
  })

  it('streams active, live filtered events with cursor advancement, and periodic heartbeats over SSE', async () => {
    vi.useFakeTimers()
    let clock = Date.parse('2026-12-08T12:00:00.000Z')
    const runtime = memoryEventRuntime({ now: () => clock })
    const server = createServer({
      name: 'orders-stream',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    // Published before stream starts — must NOT be replayed when cursor: null.
    await server.events.publish(OrderUpdated, {
      eventId: 'order_1:pre',
      data: { orderId: 'order_1', status: 'placed' }
    })

    const requestId = 4242
    const response = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'order_1' }, cursor: null },
        { id: requestId }
      )
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')

    const sse = openSseReader(response)
    try {
      const active = await sse.next()
      expect(active).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/active',
        params: {
          cursor: expect.any(String),
          truncated: false,
          heartbeatMs: 15_000,
          _meta: { [SUBSCRIPTION_ID_META_KEY]: requestId }
        }
      })
      const initialCursor: string = active.params.cursor

      // Non-matching occurrence must NOT be delivered.
      clock += 1000
      await server.events.publish(OrderUpdated, {
        eventId: 'order_2:v1',
        data: { orderId: 'order_2', status: 'paid' }
      })

      // Subscription-scoped occurrence must NOT leak into unscoped stream.
      clock += 1000
      await server.events.publish(
        OrderUpdated,
        {
          eventId: 'order_1:scoped',
          data: { orderId: 'order_1', status: 'fulfilled' }
        },
        { subscriptionId: 'sub_only' }
      )

      // Matching occurrence arrives live with per-event cursor and merged _meta.
      clock += 1000
      await server.events.publish(OrderUpdated, {
        eventId: 'order_1:v1',
        data: { orderId: 'order_1', status: 'paid' },
        _meta: { source: 'stripe' }
      })

      // Duplicate eventId is deduplicated and NOT re-delivered.
      await server.events.publish(OrderUpdated, {
        eventId: 'order_1:v1',
        data: { orderId: 'order_1', status: 'paid' }
      })

      const ev1 = await sse.next()
      expect(ev1).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/event',
        params: {
          eventId: 'order_1:v1',
          name: 'order.updated',
          timestamp: '2026-12-08T12:00:03.000Z',
          data: { orderId: 'order_1', status: 'paid', priority: 1 },
          cursor: expect.any(String),
          _meta: {
            source: 'stripe',
            [SUBSCRIPTION_ID_META_KEY]: requestId
          }
        }
      })
      expect(ev1.params.cursor).not.toBe(initialCursor)

      // Publish a non-matching occurrence during quiet period; heartbeat advances cursor past it!
      clock += 1000
      await server.events.publish(OrderUpdated, {
        eventId: 'order_99:v1',
        data: { orderId: 'order_99', status: 'placed' }
      })

      vi.advanceTimersByTime(15_000)
      const hb = await sse.next()
      expect(hb).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/heartbeat',
        params: {
          cursor: expect.any(String),
          _meta: { [SUBSCRIPTION_ID_META_KEY]: requestId }
        }
      })
      expect(hb.params.cursor).not.toBe(ev1.params.cursor)
    } finally {
      await sse.cancel()
    }
  })

  it('replays missed events on cursor-based resume and reports truncated: true on retention/size/maxAgeMs/epoch gaps', async () => {
    let clock = Date.parse('2026-12-08T12:00:00.000Z')
    const runtime = memoryEventRuntime({ maxJournalSize: 3, retentionMs: 20_000, now: () => clock })
    const server = createServer({
      name: 'resume-test',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    // 1. Open initial stream to get starting cursor, then disconnect.
    const res1 = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: null },
        { id: 1 }
      )
    )
    const sse1 = openSseReader(res1)
    const active1 = await sse1.next()
    const cursor0: string = active1.params.cursor
    await sse1.cancel()

    // Publish 2 matching and 1 non-matching while disconnected (all within maxJournalSize: 3).
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'e1',
      data: { orderId: 'o1', status: 'placed' }
    })
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'e_other',
      data: { orderId: 'o2', status: 'placed' }
    })
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'e2',
      data: { orderId: 'o1', status: 'paid' }
    })

    // 2. Reconnect with cursor0 -> replays e1, e2 with truncated: false, then receives live e3!
    const res2 = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: cursor0 },
        { id: 2 }
      )
    )
    const sse2 = openSseReader(res2)
    let cursorAfterE2: string
    try {
      const active2 = await sse2.next()
      expect(active2.params.truncated).toBe(false)
      expect(active2.params._meta[SUBSCRIPTION_ID_META_KEY]).toBe(2)

      const r1 = await sse2.next()
      const r2 = await sse2.next()
      expect(r1.params.eventId).toBe('e1')
      expect(r2.params.eventId).toBe('e2')
      cursorAfterE2 = r2.params.cursor

      // Live publish after replay arrives seamlessly with no duplicates.
      clock += 1000
      await server.events.publish(OrderUpdated, {
        eventId: 'e3',
        data: { orderId: 'o1', status: 'fulfilled' }
      })
      const live3 = await sse2.next()
      expect(live3.params.eventId).toBe('e3')
    } finally {
      await sse2.cancel()
    }

    // 3. Evict older entries beyond maxJournalSize: 3 -> reconnect with stale cursor0 reports truncated: true.
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'e4',
      data: { orderId: 'o1', status: 'placed' }
    })
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'e5',
      data: { orderId: 'o1', status: 'paid' }
    })

    const resGap = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: cursor0 },
        { id: 3 }
      )
    )
    const sseGap = openSseReader(resGap)
    try {
      const activeGap = await sseGap.next()
      expect(activeGap.params.truncated).toBe(true)
      const g1 = await sseGap.next()
      const g2 = await sseGap.next()
      const g3 = await sseGap.next()
      expect([g1.params.eventId, g2.params.eventId, g3.params.eventId]).toEqual(['e3', 'e4', 'e5'])
    } finally {
      await sseGap.cancel()
    }

    // 4. maxAgeMs skips older matching entries (truncated: true) but ignores older non-matching entries (truncated: false).
    clock += 10_000 // e3 (+4s), e4 (+5s), e5 (+6s); now = +16s
    const resMaxAge = await server.fetch(
      modernRequest(
        'events/stream',
        {
          name: 'order.updated',
          arguments: { orderId: 'o1' },
          cursor: cursorAfterE2,
          maxAgeMs: 10_500
        },
        { id: 4 }
      )
    )
    const sseMaxAge = openSseReader(resMaxAge)
    try {
      const activeMaxAge = await sseMaxAge.next()
      // e3 is 12_000ms old (> 10_500ms) -> skipped -> truncated: true; e4 is 11_000ms old (> 10_500ms) -> skipped; e5 is 10_000ms old -> replayed
      expect(activeMaxAge.params.truncated).toBe(true)
      const recent = await sseMaxAge.next()
      expect(recent.params.eventId).toBe('e5')
    } finally {
      await sseMaxAge.cancel()
    }

    // Tenant o2 has NO matching events in [e3, e4, e5], so maxAgeMs must NOT set truncated: true.
    const resOtherTenant = await server.fetch(
      modernRequest(
        'events/stream',
        {
          name: 'order.updated',
          arguments: { orderId: 'o2' },
          cursor: cursorAfterE2,
          maxAgeMs: 1000
        },
        { id: 5 }
      )
    )
    const sseOther = openSseReader(resOtherTenant)
    try {
      const activeOther = await sseOther.next()
      expect(activeOther.params.truncated).toBe(false)
    } finally {
      await sseOther.cancel()
    }

    // 5. Cursor from a different runtime epoch reports truncated: true and starts from fresh head.
    const restarted = createServer({
      name: 'resume-test',
      version: '1.0.0',
      events: [OrderUpdated]
    })
    const resRestart = await restarted.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: cursorAfterE2 },
        { id: 6 }
      )
    )
    const sseRestart = openSseReader(resRestart)
    try {
      const activeRestart = await sseRestart.next()
      expect(activeRestart.params.truncated).toBe(true)
      expect(typeof activeRestart.params.cursor).toBe('string')
    } finally {
      await sseRestart.cancel()
    }
  })

  it('emits recoverable notifications/events/error and keeps the stream open', async () => {
    const base = memoryEventRuntime()
    let emitStreamError:
      | ((err: { code: number; message: string; data?: Record<string, unknown> }) => void)
      | undefined
    const runtime: EventRuntime = {
      now: () => base.now(),
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      revoke: (input) => base.revoke(input),
      openStream: async (input: RuntimeStreamInput) => {
        emitStreamError = (err) => {
          void input.onError?.(err)
        }
        return base.openStream(input)
      }
    }

    const server = createServer({
      name: 'error-stream',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    const requestId = 'stream-err-1'
    const res = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: null },
        { id: requestId }
      )
    )
    const sse = openSseReader(res)
    try {
      const active = await sse.next()
      expect(active.method).toBe('notifications/events/active')

      emitStreamError!({
        code: ProtocolErrorCode.InternalError,
        message: 'UpstreamError',
        data: { reason: 'Temporary 503' }
      })

      const errNotif = await sse.next()
      expect(errNotif).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/error',
        params: {
          error: {
            code: ProtocolErrorCode.InternalError,
            message: 'UpstreamError',
            data: { reason: 'Temporary 503' }
          },
          _meta: { [SUBSCRIPTION_ID_META_KEY]: requestId }
        }
      })

      // Stream MUST remain open and deliver subsequent events.
      await server.events.publish(OrderUpdated, {
        eventId: 'after_err',
        data: { orderId: 'o1', status: 'paid' }
      })
      const ev = await sse.next()
      expect(ev.method).toBe('notifications/events/event')
      expect(ev.params.eventId).toBe('after_err')
    } finally {
      await sse.cancel()
    }
  })

  it('keeps replay-to-live transition atomic without misses or duplicates when publish races with openStream', async () => {
    const base = memoryEventRuntime()
    let triggerConcurrentPublish = false

    const racingRuntime: EventRuntime = {
      now: () => base.now(),
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      revoke: (input) => base.revoke(input),
      openStream: async (input) => {
        const handle = await base.openStream(input)
        if (triggerConcurrentPublish) {
          triggerConcurrentPublish = false
          // Publish concurrently BEFORE extension.ts sends `active` or `replay`!
          await base.publish({
            occurrence: {
              eventId: 'live_during_open',
              name: 'order.updated',
              timestamp: '2026-12-08T12:00:05.000Z',
              data: { orderId: 'o1', status: 'fulfilled', priority: 1 }
            }
          })
        }
        return handle
      }
    }

    const server = createServer({
      name: 'atomic-handoff',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: racingRuntime
    })

    // Establish cursor0, then publish e1 (which will be replayed).
    const init = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    const cursor0: string = init.body.result.cursor
    await server.events.publish(OrderUpdated, {
      eventId: 'replayed_1',
      data: { orderId: 'o1', status: 'placed' }
    })

    triggerConcurrentPublish = true
    const res = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: cursor0 },
        { id: 77 }
      )
    )
    const sse = openSseReader(res)
    try {
      const m1 = await sse.next()
      const m2 = await sse.next()
      const m3 = await sse.next()
      expect(m1.method).toBe('notifications/events/active')
      expect(m2.method).toBe('notifications/events/event')
      expect(m2.params.eventId).toBe('replayed_1')
      expect(m3.method).toBe('notifications/events/event')
      expect(m3.params.eventId).toBe('live_during_open')
    } finally {
      await sse.cancel()
    }
  })

  it('captures heartbeat cursor before enqueueing so a subsequent publish does not advance heartbeat past an unsent event', async () => {
    vi.useFakeTimers()
    const runtime = memoryEventRuntime()
    const server = createServer({
      name: 'heartbeat-cursor-order',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    const res = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: null },
        { id: 88 }
      )
    )
    const sse = openSseReader(res)
    try {
      const active = await sse.next()
      expect(active.method).toBe('notifications/events/active')
      const cursorBeforePublish: string = active.params.cursor

      // Fire the heartbeat timer synchronously (enqueues heartbeat onto sendChain),
      // then synchronously publish a new event BEFORE sendChain drains the heartbeat.
      vi.advanceTimersByTime(15_000)
      void runtime.publish({
        occurrence: {
          eventId: 'published_while_hb_queued',
          name: 'order.updated',
          timestamp: '2026-12-08T12:00:05.000Z',
          data: { orderId: 'o1', status: 'paid', priority: 1 }
        }
      })

      const frame1 = await sse.next()
      const frame2 = await sse.next()
      expect(frame1).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/heartbeat',
        params: {
          cursor: cursorBeforePublish,
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 88 }
        }
      })
      expect(frame2.method).toBe('notifications/events/event')
      expect(frame2.params.eventId).toBe('published_while_hb_queued')
      expect(frame2.params.cursor).not.toBe(cursorBeforePublish)
    } finally {
      await sse.cancel()
      vi.useRealTimers()
    }
  })

  it('reports recoverable notifications/events/error when matches throws during openStream replay and keeps stream open', async () => {
    const FlakyMatch = defineEvent({
      name: 'flaky.match',
      inputSchema: z.object({ tenant: z.string() }),
      payloadSchema: z.object({ tenant: z.string(), poison: z.boolean().default(false) }),
      matches: ({ args, event }) => {
        if (event.data.poison) {
          throw new Error(`boom on ${event.eventId}`)
        }
        return args.tenant === event.data.tenant
      },
      delivery: { poll: true, push: true }
    })

    const server = createServer({
      name: 'replay-error-stream',
      version: '1.0.0',
      events: [FlakyMatch],
      eventRuntime: memoryEventRuntime()
    })

    const init = await sendModern(server, 'events/poll', {
      name: 'flaky.match',
      arguments: { tenant: 't1' },
      cursor: null
    })
    const cursor0: string = init.body.result.cursor

    await server.events.publish(FlakyMatch, { eventId: 'good_1', data: { tenant: 't1' } })
    await server.events.publish(FlakyMatch, {
      eventId: 'bad_2',
      data: { tenant: 't1', poison: true }
    })
    await server.events.publish(FlakyMatch, { eventId: 'good_3', data: { tenant: 't1' } })

    const requestId = 99
    const res = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'flaky.match', arguments: { tenant: 't1' }, cursor: cursor0 },
        { id: requestId }
      )
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')

    const sse = openSseReader(res)
    try {
      const m1 = await sse.next()
      expect(m1.method).toBe('notifications/events/active')
      expect(m1.params.truncated).toBe(false)

      const m2 = await sse.next()
      expect(m2.method).toBe('notifications/events/event')
      expect(m2.params.eventId).toBe('good_1')

      const m3 = await sse.next()
      expect(m3.method).toBe('notifications/events/event')
      expect(m3.params.eventId).toBe('good_3')

      const m4 = await sse.next()
      expect(m4).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/error',
        params: {
          error: {
            code: ProtocolErrorCode.InternalError,
            message: 'boom on bad_2'
          },
          _meta: { [SUBSCRIPTION_ID_META_KEY]: requestId }
        }
      })

      // Stream stays open and delivers subsequent live occurrences.
      await server.events.publish(FlakyMatch, { eventId: 'live_4', data: { tenant: 't1' } })
      const m5 = await sse.next()
      expect(m5.method).toBe('notifications/events/event')
      expect(m5.params.eventId).toBe('live_4')
    } finally {
      await sse.cancel()
    }
  })

  it('terminates matching streams on server.events.revoke with terminated + complete result without affecting others', async () => {
    const kUser = createContextKey<string | undefined>(undefined, { description: 'user' })
    const Ping = defineEvent({
      name: 'system.ping',
      payloadSchema: z.object({ seq: z.number() }),
      delivery: { push: true }
    })

    const server = createServer({
      name: 'revoke-streams',
      version: '1.0.0',
      events: [OrderUpdated, Ping],
      eventRuntime: memoryEventRuntime(),
      resolvePrincipal: (ctx) => ctx.get(kUser)
    })

    // Alice has streams on both order.updated and system.ping; Bob has a stream on order.updated.
    const aliceOrderRes = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: null },
        { id: 101 }
      ),
      { context: createContext().set(kUser, 'alice') }
    )
    const alicePingRes = await server.fetch(
      modernRequest('events/stream', { name: 'system.ping', cursor: null }, { id: 102 }),
      { context: createContext().set(kUser, 'alice') }
    )
    const bobOrderRes = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: null },
        { id: 103 }
      ),
      { context: createContext().set(kUser, 'bob') }
    )

    const aliceOrder = openSseReader(aliceOrderRes)
    const alicePing = openSseReader(alicePingRes)
    const bobOrder = openSseReader(bobOrderRes)

    try {
      expect((await aliceOrder.next()).method).toBe('notifications/events/active')
      expect((await alicePing.next()).method).toBe('notifications/events/active')
      expect((await bobOrder.next()).method).toBe('notifications/events/active')

      // 1. Revoke Alice on order.updated only -> terminates aliceOrder, leaves alicePing and bobOrder open!
      const revoke1 = await server.events.revoke({
        principal: 'alice',
        event: OrderUpdated,
        reason: 'Order access removed'
      })
      expect(revoke1).toEqual({ revokedCount: 1 })

      const aliceOrderTail = await aliceOrder.drain()
      expect(aliceOrderTail).toHaveLength(2)
      expect(aliceOrderTail[0]).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/terminated',
        params: {
          error: {
            code: EventErrorCode.Forbidden,
            message: 'Forbidden',
            data: { reason: 'Order access removed' }
          },
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 101 }
        }
      })
      expect(aliceOrderTail[1]).toMatchObject({
        jsonrpc: '2.0',
        id: 101,
        result: {
          resultType: 'complete',
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 101 }
        }
      })

      // Bob and Alice's ping stream continue receiving live events.
      await server.events.publish(OrderUpdated, {
        eventId: 'for_bob',
        data: { orderId: 'o1', status: 'paid' }
      })
      await server.events.publish(Ping, { eventId: 'ping_1', data: { seq: 1 } })
      expect((await bobOrder.next()).params.eventId).toBe('for_bob')
      expect((await alicePing.next()).params.eventId).toBe('ping_1')

      // 2. Revoke Alice across ALL remaining events -> terminates alicePing with default reason.
      const revoke2 = await server.events.revoke({ principal: 'alice' })
      expect(revoke2).toEqual({ revokedCount: 1 })
      const alicePingTail = await alicePing.drain()
      expect(alicePingTail[0]).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/terminated',
        params: {
          error: {
            code: EventErrorCode.Forbidden,
            message: 'Forbidden',
            data: { reason: 'Access revoked' }
          },
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 102 }
        }
      })
      expect(alicePingTail[1]).toMatchObject({
        jsonrpc: '2.0',
        id: 102,
        result: { resultType: 'complete' }
      })

      // 3. Revoking Alice again returns revokedCount: 0.
      expect(await server.events.revoke({ principal: 'alice' })).toEqual({ revokedCount: 0 })

      // Bob is still unaffected.
      await server.events.publish(OrderUpdated, {
        eventId: 'for_bob_2',
        data: { orderId: 'o1', status: 'fulfilled' }
      })
      expect((await bobOrder.next()).params.eventId).toBe('for_bob_2')
    } finally {
      await aliceOrder.cancel()
      await alicePing.cancel()
      await bobOrder.cancel()
    }
  })

  it('runs delivery.push.authorize after input validation and before SSE upgrade (deny, reason, ProtocolError, throw -> JSON; stepUp -> HTTP 403)', async () => {
    let mode: 'allow' | 'deny' | 'deny-reason' | 'protocol-error' | 'throw-error' | 'step-up' =
      'deny'
    const seenArgs: Array<{ tenant: string }> = []

    const ProtectedStream = defineEvent({
      name: 'protected.stream',
      inputSchema: z.object({ tenant: z.string().min(1) }),
      payloadSchema: z.object({ tenant: z.string() }),
      matches: ({ args, event }) => args.tenant === event.data.tenant,
      delivery: {
        push: {
          authorize: async ({ args }) => {
            seenArgs.push(args)
            if (mode === 'allow') {
              return true
            }
            if (mode === 'deny') {
              return false
            }
            if (mode === 'deny-reason') {
              return { allow: false, reason: `Tenant ${args.tenant} forbidden` }
            }
            if (mode === 'protocol-error') {
              throw new ProtocolError(EventErrorCode.NotFound, `Tenant ${args.tenant} not found`)
            }
            if (mode === 'throw-error') {
              throw new Error('sensitive db stack')
            }
            throw new Response('Step-up required', {
              status: 403,
              headers: {
                'www-authenticate': 'Bearer error="insufficient_scope", scope="stream:read"'
              }
            })
          }
        }
      }
    })

    const server = createServer({
      name: 'auth-stream',
      version: '1.0.0',
      events: [ProtectedStream]
    })

    // 0. Invalid args fail inputSchema validation BEFORE delivery.push.authorize runs
    const invalid = await sendModern(server, 'events/stream', {
      name: 'protected.stream',
      arguments: { tenant: '' },
      cursor: null
    })
    expect(invalid.status).toBe(200)
    expect(invalid.response.headers.get('content-type')).toContain('application/json')
    expect(invalid.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    expect(seenArgs).toEqual([])

    // 1. Deny -> JSON -32024 (no SSE upgrade)
    mode = 'deny'
    const denied = await sendModern(server, 'events/stream', {
      name: 'protected.stream',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(denied.status).toBe(200)
    expect(denied.response.headers.get('content-type')).toContain('application/json')
    expect(denied.body.error.code).toBe(EventErrorCode.Forbidden)

    // 1b. Deny with reason -> JSON -32024 with reason
    mode = 'deny-reason'
    const deniedReason = await sendModern(server, 'events/stream', {
      name: 'protected.stream',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(deniedReason.status).toBe(200)
    expect(deniedReason.response.headers.get('content-type')).toContain('application/json')
    expect(deniedReason.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(deniedReason.body.error.message).toBe('Tenant a forbidden')

    // 1c. Explicit ProtocolError propagates as-is
    mode = 'protocol-error'
    const protoErr = await sendModern(server, 'events/stream', {
      name: 'protected.stream',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(protoErr.status).toBe(200)
    expect(protoErr.response.headers.get('content-type')).toContain('application/json')
    expect(protoErr.body.error.code).toBe(EventErrorCode.NotFound)
    expect(protoErr.body.error.message).toBe('Tenant a not found')

    // 2. Thrown error -> fail closed as JSON -32024 without leaking error message
    mode = 'throw-error'
    const failed = await sendModern(server, 'events/stream', {
      name: 'protected.stream',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(failed.status).toBe(200)
    expect(failed.response.headers.get('content-type')).toContain('application/json')
    expect(failed.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(failed.body.error.message).not.toContain('sensitive db stack')

    // 3. stepUp Response -> HTTP 403 WWW-Authenticate (no SSE upgrade)
    mode = 'step-up'
    const stepUpRes = await server.fetch(
      modernRequest('events/stream', {
        name: 'protected.stream',
        arguments: { tenant: 'a' },
        cursor: null
      })
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="stream:read"'
    )
    expect(await stepUpRes.text()).toBe('Step-up required')

    // 4. Allow -> upgrades to SSE stream with Content-Encoding: identity
    mode = 'allow'
    const okRes = await server.fetch(
      modernRequest('events/stream', {
        name: 'protected.stream',
        arguments: { tenant: 'a' },
        cursor: null
      })
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-type')).toContain('text/event-stream')
    expect(okRes.headers.get('content-encoding')).toBe('identity')
    expect(denied.response.headers.get('content-encoding')).toBeNull()
    const sse = openSseReader(okRes)
    try {
      expect((await sse.next()).method).toBe('notifications/events/active')
    } finally {
      await sse.cancel()
    }

    expect(seenArgs).toEqual([
      { tenant: 'a' },
      { tenant: 'a' },
      { tenant: 'a' },
      { tenant: 'a' },
      { tenant: 'a' },
      { tenant: 'a' }
    ])
  })

  it('cleans up runtime listener and heartbeat timer cleanly on stream cancel and request abort', async () => {
    const kUser = createContextKey<string | undefined>(undefined, { description: 'user' })
    let closeCalls = 0
    const base = memoryEventRuntime()
    const spyRuntime: EventRuntime = {
      now: () => base.now(),
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      revoke: (input) => base.revoke(input),
      openStream: async (input) => {
        const handle = await base.openStream(input)
        return {
          ...handle,
          close: () => {
            closeCalls += 1
            return handle.close()
          }
        }
      }
    }

    const server = createServer({
      name: 'cleanup-test',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: spyRuntime,
      resolvePrincipal: (ctx) => ctx.get(kUser)
    })

    // 1. Client cancels SSE reader
    const res1 = await server.fetch(
      modernRequest('events/stream', {
        name: 'order.updated',
        arguments: { orderId: 'o1' },
        cursor: null
      }),
      { context: createContext().set(kUser, 'u1') }
    )
    const sse1 = openSseReader(res1)
    expect((await sse1.next()).method).toBe('notifications/events/active')
    await sse1.cancel()

    // Yield microtasks so abort/cleanup completes
    await new Promise((resolve) => {
      setTimeout(resolve, 60)
    })
    expect(closeCalls).toBeGreaterThanOrEqual(1)
    expect(await server.events.revoke({ principal: 'u1' })).toEqual({ revokedCount: 0 })

    // 2. Client aborts HTTP request AbortController
    const prevCloseCalls = closeCalls
    const controller = new AbortController()
    const res2 = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'order.updated', arguments: { orderId: 'o1' }, cursor: null },
        { signal: controller.signal }
      ),
      { context: createContext().set(kUser, 'u2') }
    )
    const sse2 = openSseReader(res2)
    expect((await sse2.next()).method).toBe('notifications/events/active')

    controller.abort()
    await new Promise((resolve) => {
      setTimeout(resolve, 60)
    })
    expect(closeCalls).toBeGreaterThan(prevCloseCalls)
    expect(await server.events.revoke({ principal: 'u2' })).toEqual({ revokedCount: 0 })

    // Publishing after cancel/abort must not throw or produce unhandled rejections.
    await server.events.publish(OrderUpdated, {
      eventId: 'after_cancel',
      data: { orderId: 'o1', status: 'paid' }
    })
  })

  it('validates routing headers (-32020), legacy protocol versions (-32601), unknown event (-32023), and params (-32602) on events/stream', async () => {
    const RegionStream = defineEvent({
      name: 'region.stream',
      inputSchema: {
        type: 'object',
        properties: {
          region: { type: 'string', 'x-mcp-header': 'Region' }
        },
        required: ['region']
      },
      payloadSchema: {
        type: 'object',
        properties: { region: { type: 'string' } },
        required: ['region']
      },
      matches: ({ args, event }) => args.region === event.data.region,
      delivery: { push: true }
    })

    const server = createServer({
      name: 'stream-headers',
      version: '1.0.0',
      events: [RegionStream]
    })

    // Legacy protocol revisions -> -32601 MethodNotFound
    for (const version of ['2025-06-18', '2025-11-25']) {
      const legacyRes = await server.fetch(
        mcpRequest(
          'events/stream',
          { name: 'region.stream', arguments: { region: 'us-east1' }, cursor: null },
          { headers: { 'mcp-protocol-version': version } }
        )
      )
      expect(((await legacyRes.json()) as { error: { code: number } }).error.code).toBe(
        ProtocolErrorCode.MethodNotFound
      )
    }

    // Missing / mismatched Mcp-Method (even with invalid params) -> HTTP 400 -32020 before params validation
    const missingMethod = await sendModern(
      server,
      'events/stream',
      { name: 'region.stream', maxAgeMs: -1 },
      { mcpMethod: null, mcpName: 'region.stream' }
    )
    expect(missingMethod.status).toBe(400)
    expect(missingMethod.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const wrongMethod = await sendModern(
      server,
      'events/stream',
      { name: 'region.stream', maxAgeMs: -1 },
      { mcpMethod: 'events/poll', mcpName: 'region.stream' }
    )
    expect(wrongMethod.status).toBe(400)
    expect(wrongMethod.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Missing / mismatched Mcp-Name (even with invalid params) -> HTTP 400 -32020 before params validation
    const missingName = await sendModern(
      server,
      'events/stream',
      { name: 'region.stream', maxAgeMs: -1 },
      { mcpName: null }
    )
    expect(missingName.status).toBe(400)
    expect(missingName.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const wrongName = await sendModern(
      server,
      'events/stream',
      { name: 'region.stream', maxAgeMs: -1 },
      { mcpName: 'other.event' }
    )
    expect(wrongName.status).toBe(400)
    expect(wrongName.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Missing / mismatched Mcp-Param-* -> HTTP 400 -32020 (JSON, before SSE upgrade)
    const missingParam = await sendModern(server, 'events/stream', {
      name: 'region.stream',
      arguments: { region: 'us-east1' },
      cursor: null
    })
    expect(missingParam.status).toBe(400)
    expect(missingParam.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const wrongParam = await sendModern(
      server,
      'events/stream',
      { name: 'region.stream', arguments: { region: 'us-east1' }, cursor: null },
      { headers: { 'mcp-param-region': 'eu-west1' } }
    )
    expect(wrongParam.status).toBe(400)
    expect(wrongParam.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Unknown event -> -32023 NotFound { kind: 'event' }
    const unknownEvent = await sendModern(server, 'events/stream', {
      name: 'no.such.event',
      cursor: null
    })
    expect(unknownEvent.body.error.code).toBe(EventErrorCode.NotFound)
    expect(unknownEvent.body.error.data).toEqual({ kind: 'event' })

    // Invalid arguments -> -32602 InvalidParams
    const invalidArgs = await sendModern(server, 'events/stream', {
      name: 'region.stream',
      arguments: {},
      cursor: null
    })
    expect(invalidArgs.body.error.code).toBe(ProtocolErrorCode.InvalidParams)

    // Invalid cursor -> -32602 InvalidParams (JSON, before SSE upgrade)
    const badCursor = await sendModern(
      server,
      'events/stream',
      { name: 'region.stream', arguments: { region: 'us-east1' }, cursor: 'not-a-cursor' },
      { headers: { 'mcp-param-region': 'us-east1' } }
    )
    expect(badCursor.status).toBe(200)
    expect(badCursor.response.headers.get('content-type')).toContain('application/json')
    expect(badCursor.body.error.code).toBe(ProtocolErrorCode.InvalidParams)

    // Valid Base64 sentinel Mcp-Name + matching Mcp-Param-Region succeeds and opens SSE stream
    const validRes = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'region.stream', arguments: { region: 'us-east1' }, cursor: null },
        { mcpName: base64Sentinel('region.stream'), headers: { 'mcp-param-region': 'us-east1' } }
      )
    )
    expect(validRes.status).toBe(200)
    expect(validRes.headers.get('content-type')).toContain('text/event-stream')
    expect(validRes.headers.get('content-encoding')).toBe('identity')
    const sse = openSseReader(validRes)
    try {
      expect((await sse.next()).method).toBe('notifications/events/active')
    } finally {
      await sse.cancel()
    }
  })

  it('supports delivery.push.authorize, stepUp, ProtocolError, and SSE Content-Encoding: identity via eventsExt.handleRequest', async () => {
    const kScope = createContextKey<string | undefined>(undefined, { description: 'scope' })
    const kUser = createContextKey<string | undefined>(undefined, { description: 'user' })
    const seenArgs: Array<{ project: string }> = []

    const AlertStream = defineEvent({
      name: 'alert.stream',
      inputSchema: z.object({ project: z.string().min(1) }),
      payloadSchema: z.object({ project: z.string(), level: z.string() }),
      matches: ({ args, event }) => args.project === event.data.project,
      delivery: {
        push: {
          authorize: ({ args }, ctx) => {
            seenArgs.push(args)
            const scope = ctx.get(kScope)
            if (scope === 'missing') {
              throw new ProtocolError(EventErrorCode.NotFound, `Project ${args.project} not found`)
            }
            if (scope === 'denied') {
              return { allow: false, reason: `No stream access for ${args.project}` }
            }
            if (scope !== 'alerts:stream') {
              throw new Response('Step-up required', {
                status: 403,
                headers: {
                  'www-authenticate': `Bearer error="insufficient_scope", scope="alerts:stream", resource="${args.project}"`
                }
              })
            }
            return { allow: true }
          }
        }
      }
    })

    const eventsExt = createEventsExtension({
      events: [AlertStream],
      resolvePrincipal: (ctx) => ctx.get(kUser)
    })

    const fetchViaHandleRequest = (
      request: Request,
      options?: { readonly context?: ReturnType<typeof createContext> }
    ) =>
      eventsExt.handleRequest(request, options, (ext) =>
        createMcpHandler(
          () =>
            new McpServer({ name: 'raw-sdk-sse-host', version: '1.0.0' }, { extensions: [ext] }),
          { responseMode: 'auto' }
        ).fetch(request)
      )

    // 1. Invalid args fail inputSchema validation BEFORE delivery.push.authorize runs
    const invalidRes = await fetchViaHandleRequest(
      modernRequest('events/stream', {
        name: 'alert.stream',
        arguments: { project: '' },
        cursor: null
      }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'alerts:stream') }
    )
    expect(invalidRes.status).toBe(200)
    expect(((await invalidRes.json()) as { error: { code: number } }).error.code).toBe(
      ProtocolErrorCode.InvalidParams
    )
    expect(seenArgs).toEqual([])

    // 1b. Empty string cursor fails params validation (-32602) BEFORE delivery.push.authorize runs
    const emptyCursorRes = await fetchViaHandleRequest(
      modernRequest('events/stream', {
        name: 'alert.stream',
        arguments: { project: 'proj-alpha' },
        cursor: ''
      }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'alerts:stream') }
    )
    expect(emptyCursorRes.status).toBe(200)
    expect(((await emptyCursorRes.json()) as { error: { code: number } }).error.code).toBe(
      ProtocolErrorCode.InvalidParams
    )
    expect(seenArgs).toEqual([])

    // 1c. Empty params.name falls through routing middleware to params validation (-32602), not 400
    const emptyNameRes = await fetchViaHandleRequest(
      modernRequest('events/stream', { name: '', cursor: null }, { mcpName: null }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'alerts:stream') }
    )
    expect(emptyNameRes.status).toBe(200)
    expect(((await emptyNameRes.json()) as { error: { code: number } }).error.code).toBe(
      ProtocolErrorCode.InvalidParams
    )
    expect(seenArgs).toEqual([])

    // 2. stepUp 403 WWW-Authenticate Response is captured and returned directly (no SSE upgrade)
    const stepUpRes = await fetchViaHandleRequest(
      modernRequest('events/stream', {
        name: 'alert.stream',
        arguments: { project: 'proj-alpha' },
        cursor: null
      }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'basic') }
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="alerts:stream", resource="proj-alpha"'
    )
    expect(await stepUpRes.text()).toBe('Step-up required')

    // 3. Deny with reason -> JSON -32024
    const deniedRes = await fetchViaHandleRequest(
      modernRequest('events/stream', {
        name: 'alert.stream',
        arguments: { project: 'proj-alpha' },
        cursor: null
      }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'denied') }
    )
    expect(deniedRes.status).toBe(200)
    expect(deniedRes.headers.get('content-type')).toContain('application/json')
    expect(deniedRes.headers.get('content-encoding')).toBeNull()
    const deniedBody = (await deniedRes.json()) as { error: { code: number; message: string } }
    expect(deniedBody.error.code).toBe(EventErrorCode.Forbidden)
    expect(deniedBody.error.message).toBe('No stream access for proj-alpha')

    // 4. Explicit ProtocolError propagates as-is
    const protoErrRes = await fetchViaHandleRequest(
      modernRequest('events/stream', {
        name: 'alert.stream',
        arguments: { project: 'proj-alpha' },
        cursor: null
      }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'missing') }
    )
    const protoErrBody = (await protoErrRes.json()) as { error: { code: number; message: string } }
    expect(protoErrBody.error.code).toBe(EventErrorCode.NotFound)
    expect(protoErrBody.error.message).toBe('Project proj-alpha not found')

    // 5. Authorized events/stream upgrades to SSE with Content-Encoding: identity and streams live events
    const streamRes = await fetchViaHandleRequest(
      modernRequest('events/stream', {
        name: 'alert.stream',
        arguments: { project: 'proj-alpha' },
        cursor: null
      }),
      { context: createContext().set(kUser, 'u1').set(kScope, 'alerts:stream') }
    )
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
    expect(streamRes.headers.get('content-encoding')).toBe('identity')
    const sse = openSseReader(streamRes)
    try {
      expect((await sse.next()).method).toBe('notifications/events/active')
      await eventsExt.events.publish(AlertStream, {
        eventId: 'alert_1',
        data: { project: 'proj-alpha', level: 'high' }
      })
      const evt = await sse.next()
      expect(evt.method).toBe('notifications/events/event')
      expect(evt.params.eventId).toBe('alert_1')
      expect(evt.params.data).toEqual({ project: 'proj-alpha', level: 'high' })
    } finally {
      await sse.cancel()
    }

    expect(seenArgs).toEqual([
      { project: 'proj-alpha' },
      { project: 'proj-alpha' },
      { project: 'proj-alpha' },
      { project: 'proj-alpha' }
    ])

    // 6. Existing Content-Encoding header on an SSE response is preserved by handleRequest
    const preEncoded = await eventsExt.handleRequest(
      new Request('http://localhost/mcp', { method: 'POST' }),
      undefined,
      () =>
        new Response('data: {}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'content-encoding': 'br' }
        })
    )
    expect(preEncoded.headers.get('content-encoding')).toBe('br')
  })

  it('rejects invalid delivery.push configurations at registration time', () => {
    const badPushType = {
      name: 'bad.push.type',
      payloadSchema: z.object({ id: z.string() }),
      delivery: { push: 'yes' }
    }
    // @ts-expect-error Exercise runtime validation for an invalid delivery configuration.
    expect(() => createServer({ name: 't', version: '1', events: [badPushType] })).toThrow(
      /Invalid delivery\.push configuration/
    )

    const badPushAuthorize = {
      name: 'bad.push.auth',
      payloadSchema: z.object({ id: z.string() }),
      delivery: { push: { authorize: 'nope' } }
    }
    // @ts-expect-error Exercise runtime validation for an invalid delivery configuration.
    expect(() => createServer({ name: 't', version: '1', events: [badPushAuthorize] })).toThrow(
      /Invalid delivery\.push\.authorize/
    )
  })

  it('keeps openStream active cursor monotonic when out-of-order maxAgeMs entries are skipped after replay starts', async () => {
    const baseMs = Date.parse('2026-12-08T12:00:00.000Z')
    const clock = baseMs + 10_000
    const runtime = memoryEventRuntime({ now: () => clock })

    const initial = await runtime.poll({ event: 'order.updated', cursor: null })

    // seq 1: older than maxAgeMs (5s) -> skipped before replay starts, advances skippedMaxSeq to 1
    const pub1 = await runtime.publish({
      occurrence: {
        eventId: 'e1-old',
        name: 'order.updated',
        timestamp: new Date(baseMs + 1000).toISOString(),
        data: { orderId: 'o1', status: 'placed' }
      }
    })
    // seq 2: within maxAgeMs -> included in replay
    const pub2 = await runtime.publish({
      occurrence: {
        eventId: 'e2-fresh',
        name: 'order.updated',
        timestamp: new Date(baseMs + 9000).toISOString(),
        data: { orderId: 'o1', status: 'paid' }
      }
    })
    // seq 3: out-of-order old timestamp -> skipped AFTER replay has started; must NOT move active cursor past seq 2
    const pub3 = await runtime.publish({
      occurrence: {
        eventId: 'e3-out-of-order-old',
        name: 'order.updated',
        timestamp: new Date(baseMs + 2000).toISOString(),
        data: { orderId: 'o1', status: 'fulfilled' }
      }
    })

    const controller = new AbortController()
    const handle = await runtime.openStream({
      event: 'order.updated',
      cursor: initial.cursor,
      maxAgeMs: 5000,
      signal: controller.signal,
      onEvent: () => {},
      onTerminated: () => {}
    })
    try {
      expect(handle.truncated).toBe(true)
      expect(handle.replay.map((item) => item.occurrence.eventId)).toEqual(['e2-fresh'])
      expect(handle.replay[0]?.cursor).toBe(pub2.cursor)
      // Active cursor must stay at seq 1 (the last skipped entry before replay), NOT advance to seq 3
      expect(handle.cursor).toBe(pub1.cursor)
      expect(handle.cursor).not.toBe(pub3.cursor)

      // Resuming from the active cursor without maxAgeMs still sees seq 2 (monotonically before replayed event)
      const resumed = await runtime.poll({ event: 'order.updated', cursor: handle.cursor })
      expect(resumed.events.map((e) => e.eventId)).toEqual(['e2-fresh', 'e3-out-of-order-old'])
    } finally {
      await handle.close()
    }
  })

  it('ensureSseFlushHeader matches exact text/event-stream media type and safely ignores already-consumed SSE bodies', async () => {
    // 1. Media type prefix collision (`text/event-stream-custom`) must NOT get Content-Encoding: identity
    const customMediaType = new Response('data: custom\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream-custom; charset=utf-8' }
    })
    const customResult = ensureSseFlushHeader(customMediaType)
    expect(customResult).toBe(customMediaType)
    expect(customResult.headers.get('content-encoding')).toBeNull()

    // 2. Exact `text/event-stream` with parameters DOES get Content-Encoding: identity
    const sseWithParams = new Response('data: ok\n\n', {
      status: 200,
      headers: { 'content-type': '  TEXT/EVENT-STREAM ; charset=utf-8' }
    })
    const sseResult = ensureSseFlushHeader(sseWithParams)
    expect(sseResult).not.toBe(sseWithParams)
    expect(sseResult.headers.get('content-encoding')).toBe('identity')
    expect(await sseResult.text()).toBe('data: ok\n\n')

    // 3. Already-consumed (`bodyUsed: true`) SSE Response is returned safely without throwing
    const consumedSse = new Response('data: consumed\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
    expect(await consumedSse.text()).toBe('data: consumed\n\n')
    expect(consumedSse.bodyUsed).toBe(true)
    const consumedResult = ensureSseFlushHeader(consumedSse)
    expect(consumedResult).toBe(consumedSse)
    expect(consumedResult.headers.get('content-encoding')).toBeNull()
  })

  it('runs delivery.poll.authorize only for poll and delivery.push.authorize only for stream on dual-delivery events', async () => {
    const pollCalls: Array<{ topic: string; level: number }> = []
    const pushCalls: Array<{ topic: string; level: number }> = []
    let allowPoll = true
    let allowPush = true

    const DualEvent = defineEvent({
      name: 'dual.auth',
      inputSchema: z.object({
        topic: z.string(),
        level: z.coerce.number().default(2)
      }),
      payloadSchema: z.object({ topic: z.string(), body: z.string() }),
      matches: ({ args, event }) => args.topic === event.data.topic,
      delivery: {
        poll: {
          authorize: ({ args }) => {
            pollCalls.push(args)
            return allowPoll ? { allow: true } : { allow: false, reason: 'Poll denied' }
          }
        },
        push: {
          authorize: ({ args }) => {
            pushCalls.push(args)
            return allowPush ? { allow: true } : { allow: false, reason: 'Push denied' }
          }
        }
      }
    })

    const server = createServer({
      name: 'dual-auth-server',
      version: '1.0.0',
      events: [DualEvent]
    })

    const listed = await sendModern(server, 'events/list')
    expect(listed.body.result.events[0].delivery).toEqual(['poll', 'push'])

    // Poll invokes ONLY delivery.poll.authorize
    const pollOk = await sendModern(server, 'events/poll', {
      name: 'dual.auth',
      arguments: { topic: 'ops' },
      cursor: null
    })
    expect(pollOk.status).toBe(200)
    expect(pollOk.body.result.events).toEqual([])
    expect(pollCalls).toEqual([{ topic: 'ops', level: 2 }])
    expect(pushCalls).toEqual([])

    // Stream invokes ONLY delivery.push.authorize
    const streamRes = await server.fetch(
      modernRequest('events/stream', {
        name: 'dual.auth',
        arguments: { topic: 'ops' },
        cursor: null
      })
    )
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
    const sse = openSseReader(streamRes)
    try {
      expect((await sse.next()).method).toBe('notifications/events/active')
    } finally {
      await sse.cancel()
    }
    expect(pollCalls).toEqual([{ topic: 'ops', level: 2 }])
    expect(pushCalls).toEqual([{ topic: 'ops', level: 2 }])

    // Denying poll does not affect push, and denying push does not affect poll
    allowPoll = false
    allowPush = true
    const pollDenied = await sendModern(server, 'events/poll', {
      name: 'dual.auth',
      arguments: { topic: 'ops' },
      cursor: null
    })
    expect(pollDenied.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(pollDenied.body.error.message).toBe('Poll denied')
    expect(pollCalls).toHaveLength(2)
    expect(pushCalls).toHaveLength(1)

    allowPoll = true
    allowPush = false
    const pushDenied = await sendModern(server, 'events/stream', {
      name: 'dual.auth',
      arguments: { topic: 'ops' },
      cursor: null
    })
    expect(pushDenied.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(pushDenied.body.error.message).toBe('Push denied')
    expect(pollCalls).toHaveLength(2)
    expect(pushCalls).toHaveLength(2)
  })

  it('guards scheduleHeartbeat against invalid, non-positive, and overflowing heartbeatMs from custom runtimes', async () => {
    const Ping = defineEvent({
      name: 'ping.hb',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { push: true }
    })

    const observedDelays: Array<number | undefined> = []
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: Array<unknown>) => void,
      delay?: number,
      ...args: Array<unknown>
    ) => {
      observedDelays.push(delay)
      return realSetTimeout(fn, delay, ...args)
    }) as typeof setTimeout)

    try {
      for (const badHeartbeatMs of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
        observedDelays.length = 0
        const customRuntime: EventRuntime = {
          publish: async () => ({ eventId: '1', cursor: 'c1', deduplicated: false }),
          poll: async () => ({ events: [], cursor: 'c0', truncated: false, hasMore: false }),
          revoke: async () => ({ revokedCount: 0 }),
          openStream: async () => ({
            cursor: 'c0',
            truncated: false,
            heartbeatMs: badHeartbeatMs,
            replay: [],
            currentCursor: () => 'c0',
            close: () => {}
          })
        }
        const server = createServer({
          name: 'hb-guard',
          version: '1.0.0',
          events: [Ping],
          eventRuntime: customRuntime
        })
        const res = await server.fetch(
          modernRequest('events/stream', { name: 'ping.hb', cursor: null })
        )
        const sse = openSseReader(res)
        try {
          expect((await sse.next()).method).toBe('notifications/events/active')
          // Flush microtasks so scheduleHeartbeat runs after active notification
          await new Promise((r) => {
            realSetTimeout(r, 10)
          })
          expect(observedDelays.filter((d) => Object.is(d, badHeartbeatMs))).toEqual([])
        } finally {
          await sse.cancel()
        }
      }

      // Overflowing heartbeatMs (> 2^31 - 1) is clamped to 2_147_483_647
      observedDelays.length = 0
      const overflowRuntime: EventRuntime = {
        publish: async () => ({ eventId: '1', cursor: 'c1', deduplicated: false }),
        poll: async () => ({ events: [], cursor: 'c0', truncated: false, hasMore: false }),
        revoke: async () => ({ revokedCount: 0 }),
        openStream: async () => ({
          cursor: 'c0',
          truncated: false,
          heartbeatMs: 5_000_000_000,
          replay: [],
          currentCursor: () => 'c0',
          close: () => {}
        })
      }
      const overflowServer = createServer({
        name: 'hb-overflow',
        version: '1.0.0',
        events: [Ping],
        eventRuntime: overflowRuntime
      })
      const overflowRes = await overflowServer.fetch(
        modernRequest('events/stream', { name: 'ping.hb', cursor: null })
      )
      const overflowSse = openSseReader(overflowRes)
      try {
        expect((await overflowSse.next()).method).toBe('notifications/events/active')
        await new Promise((r) => {
          realSetTimeout(r, 10)
        })
        expect(observedDelays).toContain(2_147_483_647)
        expect(observedDelays).not.toContain(5_000_000_000)
      } finally {
        await overflowSse.cancel()
      }
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it.each(['principal', 'open'])(
    'rejects a stream when authorization expires during %s resolution',
    async (stage) => {
      let now = 1000
      const base = memoryEventRuntime({ now: () => now })
      const closed: Array<string> = []
      const event = defineEvent({
        name: 'setup.expiry',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { push: { authorize: () => ({ allow: true as const, expiresAtMs: 1010 }) } }
      })
      const server = createServer({
        name: 'setup',
        version: '1',
        events: [event],
        resolvePrincipal: () => {
          if (stage === 'principal') {
            now += 11
          }
          return 'alice'
        },
        eventRuntime: {
          ...base,
          openStream: async (input) => {
            const stream = await base.openStream(input)
            now += 11
            return {
              ...stream,
              close: () => {
                closed.push('closed')
                return stream.close()
              }
            }
          }
        }
      })
      const response = await sendModern(server, 'events/stream', { name: event.name, cursor: null })
      expect(response.body.error?.code).toBe(EventErrorCode.Forbidden)
      expect(closed).toEqual(stage === 'open' ? ['closed'] : [])
    }
  )

  it.each(['timer', 'publish'])(
    'uses the original deadline after slow stream setup (%s)',
    async (trigger) => {
      vi.useFakeTimers()
      vi.setSystemTime(1000)
      const event = defineEvent({
        name: 'slow.stream',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { push: { authorize: () => ({ allow: true as const, maxDurationMs: 100 }) } }
      })
      const server = createServer({
        name: 'slow',
        version: '1',
        events: [event],
        resolvePrincipal: () => {
          vi.setSystemTime(1080)
          return 'alice'
        }
      })
      const stream = openSseReader(
        await server.fetch(modernRequest('events/stream', { name: event.name, cursor: null }))
      )
      try {
        expect((await stream.next()).method).toBe('notifications/events/active')
        if (trigger === 'timer') {
          await vi.advanceTimersByTimeAsync(20)
        } else {
          // Move the clock past expiry without giving the scheduled timer a turn.
          vi.setSystemTime(1101)
          await server.events.publish(event, { eventId: 'late', data: { n: 1 } })
        }
        expect(await stream.next()).toMatchObject({
          method: 'notifications/events/terminated',
          params: { error: { code: EventErrorCode.Forbidden } }
        })
      } finally {
        await stream.cancel()
      }
    }
  )

  it('bounds SSE push stream lifetime via PushAuthorizeResult maxDurationMs and expiresAtMs', async () => {
    const now = 1_700_000_000_000
    let authResponse: PushAuthorizeResult = true
    let openCalls = 0
    let closeCalls = 0

    const base = memoryEventRuntime({ now: () => now })
    const spyRuntime: EventRuntime = {
      now: () => base.now(),
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      revoke: (input) => base.revoke(input),
      openStream: async (input) => {
        openCalls += 1
        const handle = await base.openStream(input)
        return {
          ...handle,
          heartbeatMs: 2_147_483_647,
          close: () => {
            closeCalls += 1
            return handle.close()
          }
        }
      }
    }

    const Bounded = defineEvent({
      name: 'bounded.stream',
      payloadSchema: z.object({ seq: z.number() }),
      delivery: {
        push: {
          authorize: () => authResponse
        }
      }
    })

    const server = createServer({
      name: 'bounded-push',
      version: '1.0.0',
      events: [Bounded],
      eventRuntime: spyRuntime
    })

    // 1. Expired / non-positive / non-finite bounds (including < 1ms remaining or accidental epoch seconds) deny with -32024 BEFORE opening the stream
    for (const invalid of [
      { allow: true, maxDurationMs: 0 },
      { allow: true, maxDurationMs: -10 },
      { allow: true, maxDurationMs: 0.5 },
      { allow: true, maxDurationMs: Number.NaN },
      { allow: true, maxDurationMs: Number.POSITIVE_INFINITY },
      { allow: true, maxDurationMs: Number.NEGATIVE_INFINITY },
      { allow: true, expiresAtMs: now },
      { allow: true, expiresAtMs: now + 0.5 },
      { allow: true, expiresAtMs: now - 1000 },
      { allow: true, expiresAtMs: Math.floor(now / 1000) + 60 },
      { allow: true, expiresAtMs: Number.NaN },
      { allow: true, expiresAtMs: Number.POSITIVE_INFINITY },
      { allow: true, expiresAtMs: Number.NEGATIVE_INFINITY },
      { allow: true, maxDurationMs: 5000, expiresAtMs: now - 1 }
    ] satisfies ReadonlyArray<PushAuthorizeResult>) {
      authResponse = invalid
      const denied = await sendModern(server, 'events/stream', {
        name: 'bounded.stream',
        cursor: null
      })
      expect(denied.status).toBe(200)
      expect(denied.response.headers.get('content-type')).toContain('application/json')
      expect(denied.body.error.code).toBe(EventErrorCode.Forbidden)
    }
    expect(openCalls).toBe(0)

    // 2. Mid-stream expiry via maxDurationMs terminates with -32024 Forbidden + Authorization expired and closes handle
    authResponse = { allow: true, maxDurationMs: 40 }
    const res1 = await server.fetch(
      modernRequest('events/stream', { name: 'bounded.stream', cursor: null }, { id: 501 })
    )
    expect(res1.status).toBe(200)
    expect(res1.headers.get('content-type')).toContain('text/event-stream')
    const sse1 = openSseReader(res1)
    try {
      expect((await sse1.next()).method).toBe('notifications/events/active')
      await server.events.publish(Bounded, { eventId: 'b1', data: { seq: 1 } })
      expect((await sse1.next()).params.eventId).toBe('b1')

      const tail = await sse1.drain()
      expect(tail).toHaveLength(2)
      expect(tail[0]).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/events/terminated',
        params: {
          error: {
            code: EventErrorCode.Forbidden,
            message: 'Forbidden',
            data: { reason: 'Authorization expired' }
          },
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 501 }
        }
      })
      expect(tail[1]).toMatchObject({
        jsonrpc: '2.0',
        id: 501,
        result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_META_KEY]: 501 } }
      })
    } finally {
      await sse1.cancel()
    }
    expect(openCalls).toBe(1)
    expect(closeCalls).toBeGreaterThanOrEqual(1)

    // 3. Both maxDurationMs and expiresAtMs provided -> shorter bound (Math.min) wins
    authResponse = { allow: true, maxDurationMs: 10_000, expiresAtMs: now + 35 }
    const res2 = await server.fetch(
      modernRequest('events/stream', { name: 'bounded.stream', cursor: null }, { id: 502 })
    )
    const sse2 = openSseReader(res2)
    try {
      expect((await sse2.next()).method).toBe('notifications/events/active')
      const tail2 = await sse2.drain()
      expect(tail2[0]).toMatchObject({
        method: 'notifications/events/terminated',
        params: {
          error: {
            code: EventErrorCode.Forbidden,
            message: 'Forbidden',
            data: { reason: 'Authorization expired' }
          },
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 502 }
        }
      })
    } finally {
      await sse2.cancel()
    }

    // 4. Canceling before expiry clears the expiry timer cleanly (no leaked timers / unhandled errors)
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    try {
      authResponse = { allow: true, maxDurationMs: 60_000 }
      const res3 = await server.fetch(
        modernRequest('events/stream', { name: 'bounded.stream', cursor: null }, { id: 503 })
      )
      const sse3 = openSseReader(res3)
      expect((await sse3.next()).method).toBe('notifications/events/active')
      const beforeClears = clearTimeoutSpy.mock.calls.length
      await sse3.cancel()
      await new Promise((r) => {
        setTimeout(r, 30)
      })
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(beforeClears)
    } finally {
      clearTimeoutSpy.mockRestore()
    }

    // 5. Durations > MAX_TIMEOUT_MS re-arm cleanly until the full deadline elapses
    // Advance the stream's timeouts, not the SDK's 15-second keep-alive interval.
    // Otherwise the 2.5-billion-ms jump also emits over 166,000 SSE comments.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      authResponse = { allow: true, maxDurationMs: 2_500_000_000 }
      const res4 = await server.fetch(
        modernRequest('events/stream', { name: 'bounded.stream', cursor: null }, { id: 504 })
      )
      const sse4 = openSseReader(res4)
      try {
        expect((await sse4.next()).method).toBe('notifications/events/active')

        // Advance past MAX_TIMEOUT_MS (2_147_483_647) but before full 2.5e9 ms -> stream stays open
        await vi.advanceTimersByTimeAsync(2_147_483_647)
        await server.events.publish(Bounded, { eventId: 'still_open', data: { seq: 2 } })
        let evt = await sse4.next()
        while (evt.method === 'notifications/events/heartbeat') {
          evt = await sse4.next()
        }
        expect(evt.method).toBe('notifications/events/event')
        expect(evt.params.eventId).toBe('still_open')

        // Advance past remaining ~352_516_353 ms -> stream terminates with Authorization expired
        await vi.advanceTimersByTimeAsync(352_516_353)
        const tail4 = await sse4.drain()
        const terminated = tail4.find((m) => m.method === 'notifications/events/terminated')
        expect(terminated).toEqual({
          jsonrpc: '2.0',
          method: 'notifications/events/terminated',
          params: {
            error: {
              code: EventErrorCode.Forbidden,
              message: 'Forbidden',
              data: { reason: 'Authorization expired' }
            },
            _meta: { [SUBSCRIPTION_ID_META_KEY]: 504 }
          }
        })
      } finally {
        await sse4.cancel()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('auto-clamps SSE push stream lifetime to authOf(ctx).expiresAt, respects tighter authorize bounds, and rejects expired tokens', async () => {
    vi.useFakeTimers()
    try {
      const startMs = 1_700_000_000_000
      vi.setSystemTime(startMs)

      let authResult: PushAuthorizeResult = true
      let authCalls = 0
      const AutoClampedPush = defineEvent({
        name: 'push.autoclamp',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { push: true }
      })
      const GuardedPush = defineEvent({
        name: 'push.guarded.autoclamp',
        payloadSchema: z.object({ n: z.number() }),
        delivery: {
          push: {
            authorize: () => {
              authCalls += 1
              return authResult
            }
          }
        }
      })

      const server = createServer({
        name: 'push-autoclamp',
        version: '1.0.0',
        events: [AutoClampedPush, GuardedPush]
      })

      // 1. Expired access token fails closed before calling authorize
      const expiredRes = await server.fetch(
        modernRequest('events/stream', { name: 'push.guarded.autoclamp', cursor: null }),
        {
          context: createContext().set(kAuth, {
            scopes: [],
            userId: 'alice',
            expiresAt: startMs / 1000
          })
        }
      )
      const expiredBody = (await expiredRes.json()) as { error: { code: number; message: string } }
      expect(expiredBody.error.code).toBe(EventErrorCode.Forbidden)
      expect(expiredBody.error.message).toBe('Access token has expired.')
      expect(authCalls).toBe(0)

      // 2. Default clamping without authorize: stream terminates when token expiresAt is reached
      const defaultRes = await server.fetch(
        modernRequest('events/stream', { name: 'push.autoclamp', cursor: null }, { id: 601 }),
        {
          context: createContext().set(kAuth, {
            scopes: [],
            userId: 'alice',
            expiresAt: startMs / 1000 + 2
          })
        }
      )
      const sse1 = openSseReader(defaultRes)
      try {
        expect((await sse1.next()).method).toBe('notifications/events/active')
        await vi.advanceTimersByTimeAsync(1999)
        await server.events.publish(AutoClampedPush, { eventId: 'before-exp', data: { n: 1 } })
        expect((await sse1.next()).params.eventId).toBe('before-exp')

        await vi.advanceTimersByTimeAsync(2)
        const tail = await sse1.drain()
        expect(tail.some((m) => m.method === 'notifications/events/terminated')).toBe(true)
      } finally {
        await sse1.cancel()
      }

      // 3. Further tightening by authorize wins over longer token expiry
      authResult = { allow: true, maxDurationMs: 500 }
      const tighterRes = await server.fetch(
        modernRequest(
          'events/stream',
          { name: 'push.guarded.autoclamp', cursor: null },
          { id: 602 }
        ),
        {
          context: createContext().set(kAuth, {
            scopes: [],
            userId: 'alice',
            expiresAt: Math.floor(Date.now() / 1000) + 60
          })
        }
      )
      const sse2 = openSseReader(tighterRes)
      try {
        expect((await sse2.next()).method).toBe('notifications/events/active')
        await vi.advanceTimersByTimeAsync(505)
        const tail2 = await sse2.drain()
        expect(tail2.some((m) => m.method === 'notifications/events/terminated')).toBe(true)
      } finally {
        await sse2.cancel()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
