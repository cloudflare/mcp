// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable typescript/no-unsafe-call, typescript/no-unsafe-return, typescript/no-unsafe-type-assertion */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createServer } from '../../src/index.js'
import { defineEvent, EventErrorCode } from '../../src/beta/events/index.js'
import type { EventSpec } from '../../src/beta/events/index.js'
import { decodeCursor, encodeCursor } from '../../src/beta/events/shared.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import {
  createEchoWebhookHandler,
  createWorkersFixture,
  makeSecret,
  mockVerifiedWebhook,
  modernRequest,
  openSseReader,
  rpc,
  stubClock,
  subscribeWebhook,
  unsubscribeWebhook,
  userContext,
  verifySig
} from './helpers.js'
import type { QueuedEntry, RecordedWebhook } from './helpers.js'

type RuntimeKind = 'memoryEventRuntime' | 'workersEventRuntime'

interface ContractHarness {
  readonly server: ReturnType<typeof createServer>
  readonly deliveries: Array<RecordedWebhook>
  readonly pendingJobs?: ReadonlyArray<QueuedEntry>
  advance(deltaMs: number): void
  flushWebhooks(): Promise<void>
  triggerExpiry(deltaMs: number): Promise<void>
}

function createContractHarness(
  kind: RuntimeKind,
  opts: {
    readonly name: string
    readonly events: ReadonlyArray<EventSpec>
    readonly maxRetryAttempts?: number
    readonly maxJournalSize?: number
    readonly retentionMs?: number
    readonly onDelivery?: (req: RecordedWebhook) => Response | Promise<Response>
  }
): ContractHarness {
  if (kind === 'memoryEventRuntime') {
    const clock = stubClock()
    const echo = createEchoWebhookHandler(opts.onDelivery)
    const runtime = memoryEventRuntime({
      now: clock.now,
      ...(opts.maxRetryAttempts !== undefined && { maxRetryAttempts: opts.maxRetryAttempts }),
      ...(opts.maxJournalSize !== undefined && { maxJournalSize: opts.maxJournalSize }),
      ...(opts.retentionMs !== undefined && { retentionMs: opts.retentionMs }),
      fetch: echo.handler
    })
    const server = createServer({
      name: opts.name,
      version: '1.0.0',
      events: opts.events,
      eventRuntime: runtime
    })
    return {
      server,
      deliveries: echo.deliveries,
      advance: (deltaMs) => clock.advance(deltaMs),
      flushWebhooks: async () => {
        await runtime.flush()
      },
      triggerExpiry: async (deltaMs) => {
        clock.advance(deltaMs)
        await runtime.flush()
      }
    }
  }

  const fixture = createWorkersFixture({
    name: opts.name,
    events: opts.events,
    ...(opts.onDelivery !== undefined && { onDelivery: opts.onDelivery }),
    runtimeOptions: {
      ...(opts.maxRetryAttempts !== undefined && { maxRetryAttempts: opts.maxRetryAttempts }),
      ...(opts.maxJournalSize !== undefined && { maxJournalSize: opts.maxJournalSize }),
      ...(opts.retentionMs !== undefined && { retentionMs: opts.retentionMs })
    }
  })
  return {
    server: fixture.server,
    deliveries: fixture.webhook!.deliveries,
    pendingJobs: fixture.queue.pending,
    advance: (deltaMs) => fixture.clock.advance(deltaMs),
    flushWebhooks: async () => {
      await fixture.queue.drainDue(fixture.runtime)
    },
    triggerExpiry: async (deltaMs) => {
      fixture.clock.advance(deltaMs)
      await fixture.baseHub.triggerDueAlarms(fixture.clock.now())
    }
  }
}

function pausePoint() {
  let entered!: () => void
  let resume!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  return { entered, resume, started, gate }
}

it.each(['default', 'injected'])(
  'uses %s fetch for verification and manually flushed delivery',
  async (transport) => {
    const event = defineEvent({
      name: 'memory.delivery',
      payloadSchema: z.object({}),
      delivery: { webhook: true }
    })
    const receiver = mockVerifiedWebhook()
    const mock = createEchoWebhookHandler()
    const runtime =
      transport === 'injected' ? memoryEventRuntime({ fetch: mock.handler }) : memoryEventRuntime()
    const server = createServer({
      name: 'memory',
      version: '1',
      events: [event],
      eventRuntime: runtime
    })
    const listed = await rpc(server, 'events/list', {})
    expect(listed.result.events).toMatchObject([{ name: event.name, delivery: ['webhook'] }])
    await subscribeWebhook(
      server,
      event.name,
      'https://receiver.example.com/transport',
      makeSecret(28).header
    )
    expect(receiver.verificationCalls).toBe(transport === 'default' ? 1 : 0)
    expect(mock.verificationCalls()).toBe(transport === 'injected' ? 1 : 0)
    await server.events.publish(event, { eventId: 'queued', data: {} })
    expect([...receiver.deliveries, ...mock.deliveries]).toHaveLength(0)
    await runtime.flush()
    expect(receiver.deliveries).toHaveLength(transport === 'default' ? 1 : 0)
    expect(mock.deliveries).toHaveLength(transport === 'injected' ? 1 : 0)
  }
)

it('sweeps expired verification and throttle entries on memory flush', async () => {
  const event = defineEvent({
    name: 'cleanup.cache',
    payloadSchema: z.object({}),
    delivery: { webhook: true }
  })
  const start = 1_700_000_000_000
  let clock = start
  const echo = createEchoWebhookHandler()
  const runtime = memoryEventRuntime({ now: () => clock, fetch: echo.handler })
  const server = createServer({
    name: 'cache',
    version: '1',
    events: [event],
    eventRuntime: runtime
  })
  const subscribe = (i: number) =>
    subscribeWebhook(
      server,
      event.name,
      `https://receiver.example.com/${i}`,
      makeSecret(51).header,
      { ttlMs: 1000 }
    )
  for (let i = 0; i < 10; i++) {
    await subscribe(i)
  }
  expect(echo.verificationCalls()).toBe(10)
  clock += 24 * 60 * 60 * 1000
  await runtime.flush()
  // Rewind the test clock to distinguish actual eviction from a read-time TTL check.
  clock = start
  expect((await subscribe(0)).result.resultType).toBe('complete')
  expect(echo.verificationCalls()).toBe(11)
})

it('stops a memory flush when the same identity subscribes again without replay', async () => {
  const { entered, resume, started, gate } = pausePoint()
  const event = defineEvent({
    name: 'contract.detach',
    payloadSchema: z.object({}),
    delivery: { webhook: true }
  })
  const hook = createEchoWebhookHandler(async () => {
    entered()
    await gate
    return new Response(null)
  })
  const runtime = memoryEventRuntime({ fetch: hook.handler })
  const server = createServer({
    name: 'detached',
    version: '1',
    eventRuntime: runtime,
    events: [event]
  })
  const url = 'https://receiver.example.com/detached'
  await subscribeWebhook(server, event.name, url, makeSecret(15).header)
  await server.events.publish(event, { eventId: 'first', data: {} })
  await server.events.publish(event, { eventId: 'second', data: {} })
  const flushing = runtime.flush()
  await started
  await unsubscribeWebhook(server, event.name, url)
  await subscribeWebhook(server, event.name, url, makeSecret(16).header)
  resume()
  await flushing
  expect(hook.deliveries.map((d) => d.json.eventId)).toEqual(['first'])
})

describe.each<RuntimeKind>(['memoryEventRuntime', 'workersEventRuntime'])(
  'EventRuntime parity contract (%s)',
  (kind) => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each(['subscribe', 'revoke', 'unsubscribe'])(
      'fences initial authorization against concurrent %s',
      async (action) => {
        const { entered, resume, started, gate } = pausePoint()
        let first = true
        const event = defineEvent({
          name: 'contract.initial',
          payloadSchema: z.object({}),
          delivery: {
            webhook: {
              authorize: async ({ action: permission }) => {
                if (permission === 'refresh') {
                  return false as const
                }
                if (first) {
                  first = false
                  entered()
                  await gate
                }
                return true as const
              }
            }
          }
        })
        const { server, deliveries, flushWebhooks } = createContractHarness(kind, {
          name: 'initial',
          events: [event]
        })
        const url = 'https://receiver.example.com/initial'
        const pending = subscribeWebhook(server, event.name, url, makeSecret(11).header)
        await started
        const winner = makeSecret(12)
        if (action === 'subscribe') {
          await subscribeWebhook(server, event.name, url, winner.header)
        } else if (action === 'revoke') {
          await server.events.revoke({ principal: 'alice' })
        } else {
          await unsubscribeWebhook(server, event.name, url)
        }
        resume()
        const result = await pending
        await server.events.publish(event, { eventId: 'later', data: {} })
        await flushWebhooks()
        expect(result.error).toBeDefined()
        const delivery = deliveries[0]
        expect(delivery ? await verifySig(delivery, winner.bytes) : undefined).toBe(
          action === 'subscribe' ? true : undefined
        )
      }
    )

    it('does not apply a late failed gap to a replacement subscription', async () => {
      const { entered, resume, started, gate } = pausePoint()
      const event = defineEvent({
        name: 'contract.lategap',
        payloadSchema: z.object({}),
        delivery: { webhook: true }
      })
      const { server, flushWebhooks } = createContractHarness(kind, {
        name: 'late-gap',
        events: [event],
        onDelivery: async ({ json }) => {
          if (json.type === 'gap') {
            entered()
            await gate
          }
          return new Response(null, { status: 410 })
        }
      })
      const url = 'https://receiver.example.com/late-gap'
      await subscribeWebhook(server, event.name, url, makeSecret(13).header)
      await server.events.publish(event, { eventId: 'failed', data: {} })
      const flushing = flushWebhooks()
      await started
      await unsubscribeWebhook(server, event.name, url)
      const secret = makeSecret(14)
      await subscribeWebhook(server, event.name, url, secret.header)
      resume()
      await flushing
      const refresh = await subscribeWebhook(server, event.name, url, secret.header)
      expect(refresh.result.truncated).toBe(false)
      expect(refresh.result.deliveryStatus.lastError).toBeNull()
    })

    it.each(['unsubscribe', 'revoke', 'replacement'])(
      'does not reactivate a refresh after %s during authorization',
      async (action) => {
        let started!: () => void
        let resume!: () => void
        const entered = new Promise<void>((resolve) => {
          started = resolve
        })
        const paused = new Promise<void>((resolve) => {
          resume = resolve
        })
        const event = defineEvent({
          name: 'contract.refresh',
          payloadSchema: z.object({ seq: z.number() }),
          delivery: {
            webhook: {
              authorize: async (input) => {
                if (input.action === 'refresh') {
                  started()
                  await paused
                }
                return true as const
              }
            }
          }
        })
        const harness = createContractHarness(kind, { name: 'refresh', events: [event] })
        const url = 'https://refresh.example.com/hook'
        const secret = makeSecret(32)
        const subscribe = () => subscribeWebhook(harness.server, event.name, url, secret.header)
        expect((await subscribe()).result.id).toMatch(/^sub_/)
        const pending = subscribe()
        await entered
        const replacement = makeSecret(42)
        if (action === 'revoke') {
          await harness.server.events.revoke({ principal: 'alice' })
        } else {
          await unsubscribeWebhook(harness.server, event.name, url)
          if (action === 'replacement') {
            await subscribeWebhook(harness.server, event.name, url, replacement.header)
          }
        }
        resume()
        expect((await pending).error).toBeDefined()
        await harness.server.events.publish(event, { eventId: 'later', data: { seq: 1 } })
        await harness.flushWebhooks()
        const later = harness.deliveries.find((d) => d.json.eventId === 'later')
        expect(later ? await verifySig(later, replacement.bytes) : undefined).toBe(
          action === 'replacement' ? true : undefined
        )
      }
    )

    it('keeps the gap cursor behind an earlier unsettled delivery', async () => {
      const event = defineEvent({
        name: 'contract.watermark',
        payloadSchema: z.object({ seq: z.number() }),
        delivery: { webhook: true }
      })
      const harness = createContractHarness(kind, {
        name: 'watermark',
        events: [event],
        maxRetryAttempts: 2,
        onDelivery: ({ json }) =>
          new Response(null, {
            status: json.type === 'gap' ? 200 : json.eventId === 'waiting' ? 503 : 410
          })
      })
      const sub = await subscribeWebhook(
        harness.server,
        event.name,
        'https://receiver.example.com/watermark',
        makeSecret(4).header
      )
      await harness.server.events.publish(event, { eventId: 'waiting', data: { seq: 1 } })
      await harness.server.events.publish(event, { eventId: 'lost', data: { seq: 2 } })
      await harness.flushWebhooks()
      const gap = harness.deliveries.find((d) => d.json.type === 'gap')
      expect(gap?.json.cursor).toBe(sub.result.cursor)
    })

    it('posts one signed gap after exhausted events and does not recurse on a failed gap', async () => {
      const event = defineEvent({
        name: 'contract.gap',
        payloadSchema: z.object({ seq: z.number() }),
        delivery: { webhook: true }
      })
      const harness = createContractHarness(kind, {
        name: 'gap',
        events: [event],
        maxRetryAttempts: 1,
        onDelivery: () => new Response(null, { status: 503 })
      })
      const secret = makeSecret(33)
      await subscribeWebhook(
        harness.server,
        event.name,
        'https://gap.example.com/hook',
        secret.header,
        { ttlMs: null }
      )
      await harness.server.events.publish(event, { eventId: 'first', data: { seq: 1 } })
      const last = await harness.server.events.publish(event, {
        eventId: 'second',
        data: { seq: 2 }
      })
      await harness.flushWebhooks()
      const gaps = harness.deliveries.filter((d) => d.json.type === 'gap')
      expect(gaps).toHaveLength(1)
      const gap = gaps[0]
      if (!gap) {
        throw new Error('Expected gap')
      }
      expect(gap.json.cursor).toBe(last.cursor)
      expect(await verifySig(gap, secret.bytes)).toBe(true)
    })

    it.each([true, false])(
      'reports journal eviction during activation (surviving scoped row: %s)',
      async (scoped) => {
        const event = defineEvent({
          name: 'contract.evicted',
          payloadSchema: z.object({ n: z.number() }),
          delivery: {
            webhook: {
              onSubscribe: async ({ subscriptionId }) => {
                await harness.server.events.publish(
                  event,
                  { eventId: 'first', data: { n: 1 } },
                  { subscriptionId }
                )
                await harness.server.events.publish(
                  event,
                  { eventId: 'second', data: { n: 2 } },
                  scoped ? { subscriptionId } : undefined
                )
              }
            }
          }
        })
        const harness = createContractHarness(kind, {
          name: 'eviction',
          events: [event],
          maxJournalSize: 1
        })
        const sub = await subscribeWebhook(
          harness.server,
          event.name,
          'https://eviction.example.com/hook',
          makeSecret(34).header
        )
        expect(sub.result.truncated).toBe(true)
        await harness.flushWebhooks()
        expect(harness.deliveries.map((d) => d.json.eventId)).toEqual(scoped ? ['second'] : [])
      }
    )

    it('supports poll cursor pagination, argument filtering, and eventId deduplication', async () => {
      const OrderEvent = defineEvent({
        name: 'contract.order',
        inputSchema: z.object({ tenant: z.string() }),
        payloadSchema: z.object({ tenant: z.string(), seq: z.number() }),
        matches: ({ args, event }) => args.tenant === event.data.tenant,
        delivery: { poll: true }
      })

      const harness = createContractHarness(kind, {
        name: `contract-poll-${kind}`,
        events: [OrderEvent]
      })
      const init = await rpc(harness.server, 'events/poll', {
        name: 'contract.order',
        arguments: { tenant: 't1' },
        cursor: null
      })
      expect(init.result.events).toEqual([])

      await harness.server.events.publish(OrderEvent, {
        eventId: 'e1',
        data: { tenant: 't1', seq: 1 }
      })
      await harness.server.events.publish(OrderEvent, {
        eventId: 'e1',
        data: { tenant: 't1', seq: 1 }
      }) // duplicate
      await harness.server.events.publish(OrderEvent, {
        eventId: 'e2',
        data: { tenant: 't2', seq: 2 }
      }) // unmatched
      await harness.server.events.publish(OrderEvent, {
        eventId: 'e3',
        data: { tenant: 't1', seq: 3 }
      })

      const page1 = await rpc(harness.server, 'events/poll', {
        name: 'contract.order',
        arguments: { tenant: 't1' },
        cursor: init.result.cursor,
        maxEvents: 1
      })
      expect(page1.result.events.map((e: any) => e.eventId)).toEqual(['e1'])
      expect(page1.result.hasMore).toBe(true)

      const page2 = await rpc(harness.server, 'events/poll', {
        name: 'contract.order',
        arguments: { tenant: 't1' },
        cursor: page1.result.cursor,
        maxEvents: 10
      })
      expect(page2.result.events.map((e: any) => e.eventId)).toEqual(['e3'])
      expect(page2.result.hasMore).toBe(false)
    })

    it('supports live SSE push replay and filtered fan-out', async () => {
      const StreamEvent = defineEvent({
        name: 'contract.stream',
        inputSchema: z.object({ room: z.string() }),
        payloadSchema: z.object({ room: z.string(), text: z.string() }),
        matches: ({ args, event }) => args.room === event.data.room,
        delivery: { poll: true, push: true }
      })

      const harness = createContractHarness(kind, {
        name: `contract-stream-${kind}`,
        events: [StreamEvent]
      })
      const startCursor = (
        await rpc(harness.server, 'events/poll', {
          name: 'contract.stream',
          arguments: { room: 'alpha' },
          cursor: null
        })
      ).result.cursor as string

      await harness.server.events.publish(StreamEvent, {
        eventId: 'r1',
        data: { room: 'alpha', text: 'replay-a' }
      })
      await harness.server.events.publish(StreamEvent, {
        eventId: 'r2',
        data: { room: 'beta', text: 'replay-b' }
      })

      const ac = new AbortController()
      const sse = openSseReader(
        await harness.server.fetch(
          modernRequest(
            'events/stream',
            { name: 'contract.stream', arguments: { room: 'alpha' }, cursor: startCursor },
            { id: 'c-stream', signal: ac.signal }
          ),
          userContext('alice')
        )
      )
      try {
        expect((await sse.next()).method).toBe('notifications/events/active')
        expect((await sse.next()).params.eventId).toBe('r1')

        await harness.server.events.publish(StreamEvent, {
          eventId: 'l-skip',
          data: { room: 'beta', text: 'other' }
        })
        await harness.server.events.publish(StreamEvent, {
          eventId: 'l-hit',
          data: { room: 'alpha', text: 'live-a' }
        })

        const live = await sse.next()
        expect(live.params.eventId).toBe('l-hit')
        expect(live.params.data).toEqual({ room: 'alpha', text: 'live-a' })
      } finally {
        await sse.cancel()
        ac.abort()
      }
    })

    it.each(['throw', 'reject'])(
      'completes unsubscribe even when cleanup fails (%s)',
      async (mode) => {
        let calls = 0
        const event = defineEvent({
          name: 'contract.cleanup',
          payloadSchema: z.object({}),
          delivery: {
            webhook: {
              onUnsubscribe: () => {
                calls++
                const failure = new Error('cleanup failed')
                if (mode === 'throw') {
                  throw failure
                }
                return Promise.reject(failure)
              }
            }
          }
        })
        const { server } = createContractHarness(kind, { name: 'cleanup', events: [event] })
        const url = 'https://receiver.example.com/cleanup'
        await subscribeWebhook(server, event.name, url, makeSecret(17).header)
        expect((await unsubscribeWebhook(server, event.name, url)).result).toMatchObject({
          resultType: 'complete'
        })
        expect((await unsubscribeWebhook(server, event.name, url)).error.code).toBe(
          EventErrorCode.NotFound
        )
        expect(calls).toBe(1)
      }
    )

    it('delivers signed webhooks, supports refresh & unsubscribe, and invokes onUnsubscribe across unsubscribe, revoke, and expiry', async () => {
      const unsubEvents: Array<{
        readonly subscriptionId: string
        readonly event: string
        readonly args: { readonly topic: string }
        readonly reason: string
        readonly hasCtx: boolean
      }> = []

      const HookEvent = defineEvent({
        name: 'contract.hook',
        inputSchema: z.object({ topic: z.string() }),
        payloadSchema: z.object({ topic: z.string(), msg: z.string() }),
        matches: ({ args, event }) => args.topic === event.data.topic,
        delivery: {
          webhook: {
            maxTtlMs: 60_000,
            defaultTtlMs: 5000,
            onUnsubscribe: (input, ctx) => {
              unsubEvents.push({ ...input, hasCtx: ctx !== undefined })
            }
          }
        }
      })

      const harness = createContractHarness(kind, {
        name: `contract-hook-${kind}`,
        events: [HookEvent]
      })
      const sec1 = makeSecret(11)
      const sec2 = makeSecret(12)
      const sec3 = makeSecret(13)

      const sub1 = await subscribeWebhook(
        harness.server,
        'contract.hook',
        'https://c.example.com/1',
        sec1.header,
        {
          arguments: { topic: 'billing' },
          user: 'alice'
        }
      )
      const sub2 = await subscribeWebhook(
        harness.server,
        'contract.hook',
        'https://c.example.com/2',
        sec2.header,
        {
          arguments: { topic: 'alerts' },
          user: 'bob'
        }
      )
      const sub3 = await subscribeWebhook(
        harness.server,
        'contract.hook',
        'https://c.example.com/3',
        sec3.header,
        {
          arguments: { topic: 'ops' },
          user: 'carol'
        }
      )

      await harness.server.events.publish(HookEvent, {
        eventId: 'h1',
        data: { topic: 'billing', msg: 'invoice-paid' }
      })
      await harness.flushWebhooks()

      expect(harness.deliveries).toHaveLength(1)
      expect(harness.deliveries[0]!.json.eventId).toBe('h1')
      expect(await verifySig(harness.deliveries[0]!, sec1.bytes)).toBe(true)

      // 1. Interactive unsubscribe -> hasCtx: true
      const unsubRes = await unsubscribeWebhook(
        harness.server,
        'contract.hook',
        'https://c.example.com/1',
        {
          arguments: { topic: 'billing' },
          user: 'alice'
        }
      )
      expect(unsubRes.result).toMatchObject({ resultType: 'complete' })

      // 2. Revoke -> reason: 'revoked', hasCtx: false
      await harness.server.events.revoke({ principal: 'bob', event: HookEvent })

      // 3. Expiry -> reason: 'expired', hasCtx: false
      await harness.triggerExpiry(10_000)

      expect(unsubEvents).toEqual([
        {
          subscriptionId: sub1.result.id,
          event: 'contract.hook',
          args: { topic: 'billing' },
          reason: 'unsubscribe',
          hasCtx: true
        },
        {
          subscriptionId: sub2.result.id,
          event: 'contract.hook',
          args: { topic: 'alerts' },
          reason: 'revoked',
          hasCtx: false
        },
        {
          subscriptionId: sub3.result.id,
          event: 'contract.hook',
          args: { topic: 'ops' },
          reason: 'expired',
          hasCtx: false
        }
      ])
    })

    it('preserves unsettled webhook deliveries across journal eviction until settled, and emits a gap envelope after the 1-hour orphan TTL', async () => {
      const EvictEvent = defineEvent({
        name: 'contract.evict',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { poll: true, webhook: true }
      })

      const harness = createContractHarness(kind, {
        name: `contract-evict-${kind}`,
        events: [EvictEvent],
        maxJournalSize: 2
      })

      const sec = makeSecret(21)
      await subscribeWebhook(
        harness.server,
        'contract.evict',
        'https://evict.example.com/hook',
        sec.header,
        {
          ttlMs: 4 * 60 * 60 * 1000,
          user: 'alice'
        }
      )

      // 1. Publish 3 events with maxJournalSize=2 before delivering -> evicts #1 from active journal,
      //    but unsettled delivery for #1 MUST still be preserved and delivered cleanly (no gap!)
      await harness.server.events.publish(EvictEvent, { eventId: 'ev-1', data: { n: 1 } })
      await harness.server.events.publish(EvictEvent, { eventId: 'ev-2', data: { n: 2 } })
      await harness.server.events.publish(EvictEvent, { eventId: 'ev-3', data: { n: 3 } })

      await harness.flushWebhooks()
      expect(harness.deliveries.filter((d) => d.json.type === 'gap')).toHaveLength(0)
      expect(
        harness.deliveries
          .map((d) => d.json.eventId)
          .sort((a: string, b: string) => a.localeCompare(b))
      ).toEqual(['ev-1', 'ev-2', 'ev-3'])

      // 2. Now publish an event, advance past the 1-hour orphan safety TTL without delivering it,
      //    and evict it with 2 newer publishes -> runtime drops the orphaned row and delivers a gap envelope.
      harness.deliveries.length = 0
      await harness.server.events.publish(EvictEvent, { eventId: 'ev-orphan', data: { n: 10 } })
      harness.advance(60 * 60 * 1000 + 1000)
      await harness.server.events.publish(EvictEvent, { eventId: 'ev-11', data: { n: 11 } })
      await harness.server.events.publish(EvictEvent, { eventId: 'ev-12', data: { n: 12 } })

      await harness.flushWebhooks()
      expect(harness.deliveries.some((d) => d.json.type === 'gap')).toBe(true)
    })

    it.each([1, 2])(
      'checks cursor %i against the reservation head before onSubscribe publishes',
      async (seq) => {
        const event = defineEvent({
          name: 'contract.reservation',
          payloadSchema: z.object({}),
          delivery: {
            poll: true,
            webhook: {
              onSubscribe: async ({ subscriptionId }) => {
                for (const [eventId, target] of [
                  ['2', subscriptionId],
                  ['3', subscriptionId],
                  ['4', undefined],
                  ['5', 'sub_other'],
                  ['6', subscriptionId]
                ] as const) {
                  await harness.server.events.publish(
                    event,
                    { eventId, data: {} },
                    target === undefined ? undefined : { subscriptionId: target }
                  )
                }
              }
            }
          }
        })
        const harness = createContractHarness(kind, { name: 'reservation', events: [event] })
        const { server, deliveries, flushWebhooks } = harness
        await server.events.publish(event, { eventId: '1', data: {} })
        const initial = await rpc(server, 'events/poll', { name: event.name })
        const { epoch } = decodeCursor(initial.result.cursor, event.name)
        const subscribe = () =>
          subscribeWebhook(
            server,
            event.name,
            'https://scoped.example.com/reservation',
            makeSecret(33).header,
            { cursor: encodeCursor(epoch, event.name, seq) }
          )
        const sub = await subscribe()
        expect(sub.result.truncated).toBe(seq === 2)
        expect(decodeCursor(sub.result.cursor, event.name)).toMatchObject({ epoch, seq: 1 })
        const expected = seq === 2 ? ['2', '3', '6'] : ['2', '3', '4', '6']
        expect(harness.pendingJobs ?? []).toMatchObject(
          kind === 'workersEventRuntime'
            ? expected.map((id) => ({
                body: { kind: 'event', subscriptionId: sub.result.id, eventSeq: Number(id) }
              }))
            : []
        )
        await flushWebhooks()
        // Workers dispatches the ordered jobs concurrently; HTTP completion order can vary.
        const delivered = deliveries.map((d) => d.json.eventId)
        expect(
          kind === 'workersEventRuntime'
            ? delivered.toSorted((a, b) => Number(a) - Number(b))
            : delivered
        ).toEqual(expected)
        const refresh = await subscribe()
        expect(decodeCursor(refresh.result.cursor, event.name)).toMatchObject({ epoch, seq: 6 })
      }
    )

    it.each(['epoch', 'past head'])(
      'recovers only retained activation snapshots on cursor reset (%s)',
      async (reset) => {
        const event = defineEvent({
          name: 'contract.reset',
          payloadSchema: z.object({}),
          delivery: {
            poll: true,
            webhook: {
              onSubscribe: async ({ subscriptionId }) => {
                const { server } = harness
                await server.events.publish(event, { eventId: 'old', data: {} }, { subscriptionId })
                harness.advance(2000)
                await server.events.publish(event, { eventId: 'broadcast', data: {} })
                await server.events.publish(
                  event,
                  { eventId: 'snapshot', data: {} },
                  { subscriptionId }
                )
              }
            }
          }
        })
        const harness = createContractHarness(kind, { name: 'reset', events: [event] })
        const { server, deliveries, flushWebhooks } = harness
        await server.events.publish(event, { eventId: 'history', data: {} })
        const initial = await rpc(server, 'events/poll', { name: event.name })
        const { epoch } = decodeCursor(initial.result.cursor, event.name)
        const cursor =
          reset === 'epoch'
            ? encodeCursor('old-epoch', event.name, 0)
            : encodeCursor(epoch, event.name, 999)
        const subscribe = () =>
          subscribeWebhook(
            server,
            event.name,
            'https://scoped.example.com/reset',
            makeSecret(32).header,
            { cursor, maxAgeMs: 1000 }
          )
        const sub = await subscribe()
        expect(sub.result.truncated).toBe(true)
        expect(decodeCursor(sub.result.cursor, event.name)).toMatchObject({ epoch, seq: 2 })
        await flushWebhooks()
        expect(deliveries.map((d) => d.json.eventId)).toEqual(['snapshot'])
        const refresh = await subscribe()
        expect(decodeCursor(refresh.result.cursor, event.name)).toMatchObject({ epoch, seq: 4 })
        await flushWebhooks()
        expect(deliveries).toHaveLength(1)
      }
    )

    it.each([null, encodeCursor('prior-epoch', 'contract.scoped', 0)])(
      'replays only targeted snapshots for missing or reset cursor %s',
      async (cursor) => {
        const ScopedEvent = defineEvent({
          name: 'contract.scoped',
          payloadSchema: z.object({ kind: z.string() }),
          delivery: {
            webhook: {
              onSubscribe: async ({ subscriptionId }) => {
                await harnessRef.server.events.publish(ScopedEvent, {
                  eventId: 'unscoped-during-activate',
                  data: { kind: 'unscoped' }
                })
                await harnessRef.server.events.publish(
                  ScopedEvent,
                  { eventId: 'scoped-during-activate', data: { kind: 'scoped' } },
                  { subscriptionId }
                )
              }
            }
          }
        })

        const harnessRef = createContractHarness(kind, {
          name: `contract-scoped-${kind}`,
          events: [ScopedEvent]
        })

        const sec = makeSecret(31)
        const sub = await subscribeWebhook(
          harnessRef.server,
          'contract.scoped',
          'https://scoped.example.com/hook',
          sec.header,
          {
            cursor,
            user: 'alice'
          }
        )
        expect(sub.result.id).toMatch(/^sub_/)
        expect(sub.result.truncated).toBe(cursor !== null)

        await harnessRef.flushWebhooks()
        expect(
          harnessRef.deliveries.map((d) => ({ eventId: d.json.eventId, data: d.json.data }))
        ).toEqual([{ eventId: 'scoped-during-activate', data: { kind: 'scoped' } }])
      }
    )
  }
)
