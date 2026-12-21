// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-known-value-widening, quality/no-unsafe-dictionary-type, typescript/no-unsafe-call, typescript/no-unsafe-return, typescript/no-unsafe-type-assertion */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  McpServer,
  ProtocolErrorCode,
  SUBSCRIPTION_ID_META_KEY,
  createMcpHandler
} from '@modelcontextprotocol/server'
// oxlint-disable-next-line import/no-namespace -- The test inspects the module’s complete public export surface.
import * as rootExports from '../../src/index.js'
import { createContext, createServer } from '../../src/index.js'
// oxlint-disable-next-line import/no-namespace -- The test inspects the module’s complete public export surface.
import * as eventsBarrelExports from '../../src/beta/events/index.js'
import { EventErrorCode, createEventsExtension, defineEvent } from '../../src/beta/events/index.js'
import type { EventSpec } from '../../src/beta/events/index.js'
import {
  MCP_SUBSCRIPTION_ID_HEADER,
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  sendWebhookDelivery
} from '../../src/beta/events/webhook/index.js'
// oxlint-disable-next-line import/no-namespace -- The test inspects the module’s complete public export surface.
import * as workersBarrelExports from '../../src/beta/events/workers/index.js'
import { createEventHub, workersEventRuntime } from '../../src/beta/events/workers/index.js'
import type { WebhookDeliveryInfo } from '../../src/beta/events/workers/index.js'
import { workersSecretCipher } from '../../src/beta/events/workers/cipher.js'
import { workersPublicEgress } from '../../src/beta/events/workers/egress.js'
import { encodeBase64 } from '../../src/openapi/bytes.js'
import {
  MockWorkersQueue,
  SqliteHubNamespace,
  createWorkersFixture,
  createWorkersHubFactory,
  kUser,
  makeAesKey,
  makeSecret,
  interceptWebhook,
  mockVerifiedWebhook,
  modernRequest,
  openSseReader,
  publishToHub,
  rpc,
  seedHubSubscription,
  stubClock,
  subscribeWebhook,
  unsubscribeWebhook,
  userContext,
  verifySig,
  wrapHub
} from './helpers.js'

async function expiryFixture() {
  const cleanup: Array<{ subscriptionId: string; reason: string }> = []
  let advanceDuringActivation = false
  const event = defineEvent({
    name: 'expiry.queue',
    payloadSchema: z.object({}),
    delivery: {
      webhook: {
        onSubscribe: () => {
          if (advanceDuringActivation) {
            clock.advance(1000)
          }
        },
        onUnsubscribe: ({ subscriptionId, reason }) => {
          cleanup.push({ subscriptionId, reason })
        }
      }
    }
  })
  const { server, clock, queue } = createWorkersFixture({
    name: 'expiry-queue',
    events: [event]
  })
  const secret = makeSecret(27).header
  const old = await subscribeWebhook(
    server,
    event.name,
    'https://receiver.example.com/old',
    secret,
    { ttlMs: 1000 }
  )
  return {
    queue,
    clock,
    cleanup,
    expired: { subscriptionId: old.result.id, reason: 'expired' },
    publish: () => server.events.publish(event, { eventId: 'queued', data: {} }),
    subscribe: (expire = false) => {
      advanceDuringActivation = expire
      return subscribeWebhook(server, event.name, 'https://receiver.example.com/current', secret, {
        cursor: old.result.cursor
      })
    }
  }
}

describe('Cloudflare Workers EventRuntime (@cloudflare/mcp/beta/events/workers)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps stable root, beta/events, and beta/events/workers barrels lean', () => {
    for (const sym of [
      'workersEventRuntime',
      'McpEventHub',
      'createEventHub',
      'workersPublicEgress',
      'workersSecretCipher',
      'defineEvent'
    ]) {
      expect(Object.keys(rootExports)).not.toContain(sym)
    }
    expect(Object.keys(workersBarrelExports).sort()).toEqual([
      'createEventHub',
      'workersEventRuntime'
    ])
    expect(Object.keys(eventsBarrelExports)).not.toContain('RuntimeBoundEvent')
  })

  describe('Capability gating & initialization guardrails', () => {
    it('supports hub-only poll+push while omitting webhook capability and returning -32026', async () => {
      const OrderUpdated = defineEvent({
        name: 'order.updated',
        inputSchema: z.object({ orderId: z.string() }),
        payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
        matches: ({ args, event }) => args.orderId === event.data.orderId,
        delivery: { poll: true, push: true, webhook: true }
      })
      const { runtime, server } = createWorkersFixture({
        name: 'poll-push-only',
        events: [OrderUpdated],
        webhooks: false
      })

      expect(runtime.subscribe).toBeUndefined()
      expect(runtime.unsubscribe).toBeUndefined()
      expect(runtime.hasActiveSubscription).toBeUndefined()

      const listRes = await rpc(server, 'events/list')
      expect(listRes.result.events).toHaveLength(1)
      expect(listRes.result.events[0].delivery).toEqual(['poll', 'push'])

      expect(
        (
          await subscribeWebhook(
            server,
            'order.updated',
            'https://receiver.example.com/hook',
            makeSecret(1).header,
            { arguments: { orderId: 'o1' }, user: 'user-1' }
          )
        ).error.code
      ).toBe(EventErrorCode.Unsupported)
      expect(
        (
          await unsubscribeWebhook(server, 'order.updated', 'https://receiver.example.com/hook', {
            arguments: { orderId: 'o1' },
            user: 'user-1'
          })
        ).error.code
      ).toBe(EventErrorCode.Unsupported)
      await expect(runtime.queue({ messages: [] })).rejects.toThrow(
        /webhook delivery to be configured/i
      )
    })

    it('fails closed on partial webhook config, missing strictlyPublicFetch, or invalid userAgent', () => {
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(() => Date.now())
      const key = makeAesKey(10)

      expect(() => workersEventRuntime({ hub, queue })).toThrow(/requires secretKey/i)
      expect(() => workersEventRuntime({ hub, secretKey: key.base64 })).toThrow(/requires queue/i)
      expect(() => workersEventRuntime({ hub, queue, secretKey: key.base64 })).toThrow(
        /global_fetch_strictly_public/i
      )
      expect(() =>
        workersEventRuntime({ hub, queue, secretKey: key.base64, strictlyPublicFetch: false })
      ).toThrow(/global_fetch_strictly_public/i)
      expect(() =>
        workersEventRuntime({
          hub,
          queue,
          secretKey: key.base64,
          strictlyPublicFetch: true,
          userAgent: '   '
        })
      ).toThrow(RangeError)
      expect(() =>
        workersEventRuntime({
          hub,
          queue,
          secretKey: key.base64,
          strictlyPublicFetch: true,
          userAgent: 'bad\r\nheader'
        })
      ).toThrow(RangeError)

      const ok = workersEventRuntime({
        hub,
        queue,
        secretKey: key.base64,
        strictlyPublicFetch: true
      })
      expect(typeof ok.subscribe).toBe('function')
      expect(typeof ok.unsubscribe).toBe('function')
      expect(typeof ok.hasActiveSubscription).toBe('function')
    })

    it('throws on serverName mismatch at init and fails fast in cold queue() when serverName is unset', async () => {
      const Ev = defineEvent({
        name: 'srv.mismatch',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { webhook: true }
      })
      const { baseHub, queue, aesKey, server, webhook } = createWorkersFixture({
        name: 'orders-app',
        events: [Ev],
        keySeed: 93,
        runtimeOptions: { serverName: 'orders-app' }
      })

      const rtA = workersEventRuntime({
        hub: baseHub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'configured-a'
      })
      expect(() =>
        createServer({ name: 'different-b', version: '1.0.0', events: [Ev], eventRuntime: rtA })
      ).toThrow(/serverName mismatch/i)
      expect(() =>
        createEventsExtension({ events: [Ev], eventRuntime: rtA, serverName: 'different-c' })
      ).toThrow(/serverName mismatch/i)

      await subscribeWebhook(
        server,
        'srv.mismatch',
        'https://cold-q.example.com/hook',
        makeSecret(93).header
      )
      await server.events.publish(Ev, { eventId: 'evt_cold_q', data: { ok: true } })
      expect(queue.pending).toHaveLength(1)

      const coldNoName = workersEventRuntime({
        hub: baseHub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true
      })
      await expect(
        coldNoName.queue({
          messages: [{ body: queue.pending[0]!.body, attempts: 1, ack: () => {}, retry: () => {} }]
        })
      ).rejects.toThrow(/workersEventRuntime\.queue\(\) requires serverName to be set/i)

      const coldWithName = workersEventRuntime({
        hub: baseHub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'orders-app'
      })
      await queue.drainDue(coldWithName)
      expect(webhook!.deliveries.map((d) => d.json.eventId)).toEqual(['evt_cold_q'])
    })
  })

  describe('McpEventHub SQLite journal persistence, eviction & retention', () => {
    it('persists journal, epoch, cursors, deduplication across DO restarts and reports truncation on eviction & retention', async () => {
      const ItemEvent = defineEvent({
        name: 'item.changed',
        inputSchema: z.object({ bucket: z.string() }),
        payloadSchema: z.object({ bucket: z.string(), seq: z.number() }),
        matches: ({ args, event }) => args.bucket === event.data.bucket,
        delivery: { poll: true }
      })
      const { clock, baseHub, server } = createWorkersFixture({
        name: 'journal-server',
        events: [ItemEvent],
        webhooks: false,
        runtimeOptions: { maxJournalSize: 3, retentionMs: 10_000 }
      })

      const initPoll = await rpc(server, 'events/poll', {
        name: 'item.changed',
        arguments: { bucket: 'a' }
      })
      expect(initPoll.result.events).toEqual([])
      expect(initPoll.result.truncated).toBe(false)
      const cursor0 = initPoll.result.cursor as string

      const ts = () => new Date(clock.now()).toISOString()
      const p1 = await server.events.publish(ItemEvent, {
        eventId: 'e1',
        timestamp: ts(),
        data: { bucket: 'a', seq: 1 }
      })
      const p1Dup = await server.events.publish(ItemEvent, {
        eventId: 'e1',
        timestamp: ts(),
        data: { bucket: 'a', seq: 1 }
      })
      expect(p1.deduplicated).toBe(false)
      expect(p1Dup.deduplicated).toBe(true)
      expect(p1Dup.cursor).toBe(p1.cursor)

      await server.events.publish(ItemEvent, {
        eventId: 'e2',
        timestamp: ts(),
        data: { bucket: 'b', seq: 2 }
      })
      await server.events.publish(ItemEvent, {
        eventId: 'e3',
        timestamp: ts(),
        data: { bucket: 'a', seq: 3 }
      })
      await server.events.publish(
        ItemEvent,
        { eventId: 'scoped-1', timestamp: ts(), data: { bucket: 'a', seq: 99 } },
        { subscriptionId: 'sub_private' }
      )

      baseHub.restartAll()
      expect(
        (
          await server.events.publish(ItemEvent, {
            eventId: 'e3',
            timestamp: ts(),
            data: { bucket: 'a', seq: 3 }
          })
        ).deduplicated
      ).toBe(true)

      const pollAfterEvict = await rpc(server, 'events/poll', {
        name: 'item.changed',
        arguments: { bucket: 'a' },
        cursor: cursor0,
        maxEvents: 1
      })
      expect(pollAfterEvict.result.truncated).toBe(true)
      expect(pollAfterEvict.result.events.map((e: any) => e.eventId)).toEqual(['e3'])
      expect(pollAfterEvict.result.hasMore).toBe(false)

      clock.advance(1000)
      await server.events.publish(ItemEvent, {
        eventId: 'e4',
        timestamp: ts(),
        data: { bucket: 'a', seq: 4 }
      })
      clock.advance(20_000)
      baseHub.restartAll()

      const prunedPoll = await rpc(server, 'events/poll', {
        name: 'item.changed',
        arguments: { bucket: 'a' },
        cursor: pollAfterEvict.result.cursor
      })
      expect(prunedPoll.result.truncated).toBe(true)
      expect(prunedPoll.result.events).toEqual([])

      expect(
        (
          await rpc(server, 'events/poll', {
            name: 'item.changed',
            arguments: { bucket: 'a' },
            cursor: 'not-valid-base64!!!'
          })
        ).error.code
      ).toBe(ProtocolErrorCode.InvalidParams)
    })
  })

  describe('Live SSE push fan-out, EOF handling & revocation ordering', () => {
    it('delivers atomic replay-to-live events, filters with matches, cleans up on disconnect, and terminates across partitions on revoke()', async () => {
      const AlertEvent = defineEvent({
        name: 'alert.fired',
        inputSchema: z.object({ severity: z.string() }),
        payloadSchema: z.object({ severity: z.string(), msg: z.string() }),
        matches: ({ args, event }) => args.severity === event.data.severity,
        delivery: { poll: true, push: true }
      })
      const AuditEvent = defineEvent({
        name: 'audit.logged',
        payloadSchema: z.object({ action: z.string() }),
        delivery: { push: true }
      })
      const { server } = createWorkersFixture({
        name: 'sse-server',
        events: [AlertEvent, AuditEvent],
        webhooks: false
      })

      const startCursor = (
        await rpc(server, 'events/poll', { name: 'alert.fired', arguments: { severity: 'high' } })
      ).result.cursor as string
      await server.events.publish(AlertEvent, {
        eventId: 'a1',
        data: { severity: 'low', msg: 'skip' }
      })
      await server.events.publish(AlertEvent, {
        eventId: 'a2',
        data: { severity: 'high', msg: 'replay-me' }
      })

      const ac1 = new AbortController()
      const reader1 = openSseReader(
        await server.fetch(
          modernRequest(
            'events/stream',
            { name: 'alert.fired', arguments: { severity: 'high' }, cursor: startCursor },
            { id: 'stream-1', signal: ac1.signal }
          ),
          userContext('alice')
        )
      )
      const activeMsg = await reader1.next()
      expect(activeMsg.method).toBe('notifications/events/active')
      expect(activeMsg.params.truncated).toBe(false)
      expect(activeMsg.params.heartbeatMs).toBe(15_000)
      expect(activeMsg.params._meta[SUBSCRIPTION_ID_META_KEY]).toBe('stream-1')
      expect((await reader1.next()).params.eventId).toBe('a2')

      await server.events.publish(AlertEvent, {
        eventId: 'a3',
        data: { severity: 'low', msg: 'skip-live' }
      })
      await server.events.publish(AlertEvent, {
        eventId: 'a4',
        data: { severity: 'high', msg: 'live-hit' }
      })
      expect((await reader1.next()).params.eventId).toBe('a4')

      const ac2 = new AbortController()
      const reader2 = openSseReader(
        await server.fetch(
          modernRequest(
            'events/stream',
            { name: 'audit.logged' },
            { id: 'stream-2', signal: ac2.signal }
          ),
          userContext('alice')
        )
      )
      expect((await reader2.next()).method).toBe('notifications/events/active')

      expect(
        (await server.events.revoke({ principal: 'alice', reason: 'Session revoked' })).revokedCount
      ).toBe(2)
      const term1 = await reader1.next()
      expect(term1.method).toBe('notifications/events/terminated')
      expect(term1.params.error.code).toBe(EventErrorCode.Forbidden)
      expect(term1.params.error.data).toEqual({ reason: 'Session revoked' })
      expect((await reader2.next()).method).toBe('notifications/events/terminated')

      await reader1.cancel()
      await reader2.cancel()
      ac1.abort()
      ac2.abort()
    })

    it('bounds live bytes per listener and replays from the slow reader’s last cursor', async () => {
      const hub = new SqliteHubNamespace()
      const event = 'stream.budget'
      const stub = hub.get(hub.idFromName(event))
      const open = async (cursor: string | null) =>
        openSseReader(
          await stub.fetch('https://example.com/stream', {
            method: 'POST',
            body: JSON.stringify({ event, cursor, currentMs: Date.now() })
          })
        )
      // UTF-8 encodes each character as two bytes. Three frames fit; four don't.
      const data = { text: 'é'.repeat(150_000) }
      const healthy = await open(null)
      const stalled = await open(null)
      try {
        expect((await healthy.next()).type).toBe('init')
        expect((await stalled.next()).type).toBe('init')
        for (let seq = 1; seq <= 8; seq++) {
          await publishToHub(hub, event, String(seq), data, Date.now())
          expect((await healthy.next()).seq).toBe(seq)
        }
        // The stalled listener drains its accepted frames, then sees EOF, not
        // a cursor for the frame that would have crossed the limit.
        const frames = await stalled.drain()
        expect(frames.map((frame) => frame.seq)).toEqual([1, 2, 3])
        const resumed = await open(frames.at(-1).cursor)
        try {
          // Replay alone is larger than 1 MiB. Publish before reading that
          // snapshot to ensure the next live event still has room.
          await publishToHub(hub, event, '9', data, Date.now())
          const init = await resumed.next()
          expect(init.replay.map((record: { seq: number }) => record.seq)).toEqual([4, 5, 6, 7, 8])
          expect((await resumed.next()).seq).toBe(9)
          expect((await healthy.next()).seq).toBe(9)
        } finally {
          await resumed.cancel()
        }
      } finally {
        await healthy.cancel()
        await stalled.cancel()
      }
    })

    it('closes outer events/stream cleanly on unexpected DO /stream EOF without hanging on heartbeats', async () => {
      const baseHub = new SqliteHubNamespace()
      let forceCloseDoStream!: () => void
      const eofHub = wrapHub(baseHub, async (pathname, next) => {
        const res = await next()
        if (pathname !== '/stream' || !res.body) {
          return res
        }
        const upstream = res.body.getReader()
        const proxied = new ReadableStream<Uint8Array>({
          async start(controller) {
            forceCloseDoStream = () => {
              void upstream.cancel().catch(() => {})
              try {
                controller.close()
              } catch {
                /* Cleanup tolerates an already-closed stream. */
              }
            }
            const first = await upstream.read()
            if (!first.done) {
              controller.enqueue(first.value)
            }
          }
        })
        return new Response(proxied, { status: res.status, headers: res.headers })
      })

      const Ping = defineEvent({
        name: 'eof.ping',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { push: true }
      })
      const { server } = createWorkersFixture({
        name: 'eof-srv',
        events: [Ping],
        hub: eofHub,
        webhooks: false
      })

      const reader = openSseReader(
        await server.fetch(modernRequest('events/stream', { name: 'eof.ping' }, { id: 'eof-1' }))
      )
      expect((await reader.next()).method).toBe('notifications/events/active')
      forceCloseDoStream()

      const frames: Array<any> = []
      for (
        let f = await reader.nextOrEnd(1000);
        f !== undefined;
        f = await reader.nextOrEnd(1000)
      ) {
        frames.push(f)
      }
      expect(frames.some((f) => f.method === 'notifications/events/heartbeat')).toBe(false)
      expect(frames.some((f) => f.id === 'eof-1' && f.result?.resultType === 'complete')).toBe(true)
    })

    it('delivers SSE fan-out and SSE revocation synchronously before awaiting syncNextAlarm()', async () => {
      let alarmPause: (() => void) | undefined
      let alarmWait: Promise<void> | undefined
      let alarmCalls = 0
      let alarmEntered!: () => void
      let alarmEnteredPromise = new Promise<void>((r) => {
        alarmEntered = r
      })
      const pauseNextAlarm = () => {
        alarmEnteredPromise = new Promise<void>((r) => {
          alarmEntered = r
        })
        alarmWait = new Promise<void>((r) => {
          alarmPause = r
        })
      }
      const OrderEvent = defineEvent({
        name: 'sse.order',
        payloadSchema: z.object({ seq: z.number() }),
        delivery: { push: true, webhook: { maxTtlMs: 60_000, defaultTtlMs: 5000 } }
      })
      const { clock, server } = createWorkersFixture({
        name: 'sse-order-srv',
        events: [OrderEvent],
        keySeed: 77,
        onAlarmOp: async () => {
          alarmCalls += 1
          if (alarmWait) {
            alarmEntered()
            await alarmWait
          }
        }
      })

      await subscribeWebhook(
        server,
        'sse.order',
        'https://sse.example.com/bob',
        makeSecret(77).header,
        { user: 'bob' }
      )
      const ac1 = new AbortController()
      const reader1 = openSseReader(
        await server.fetch(
          modernRequest('events/stream', { name: 'sse.order' }, { signal: ac1.signal }),
          userContext('alice')
        )
      )
      expect((await reader1.next()).method).toBe('notifications/events/active')

      clock.advance(10_000)
      pauseNextAlarm()
      const pub1 = server.events.publish(OrderEvent, { eventId: 'ord-1', data: { seq: 1 } })
      await alarmEnteredPromise
      alarmWait = undefined
      const pub2 = server.events.publish(OrderEvent, { eventId: 'ord-2', data: { seq: 2 } })
      alarmPause!()
      await Promise.all([pub1, pub2])
      expect((await reader1.next()).params.eventId).toBe('ord-1')
      expect((await reader1.next()).params.eventId).toBe('ord-2')
      await reader1.cancel()
      ac1.abort()

      await subscribeWebhook(
        server,
        'sse.order',
        'https://sse.example.com/alice',
        makeSecret(78).header,
        { user: 'alice' }
      )
      const ac2 = new AbortController()
      const reader2 = openSseReader(
        await server.fetch(
          modernRequest('events/stream', { name: 'sse.order' }, { signal: ac2.signal }),
          userContext('alice')
        )
      )
      expect((await reader2.next()).method).toBe('notifications/events/active')

      pauseNextAlarm()
      const revokePromise = server.events.revoke({ principal: 'alice', reason: 'Session revoked' })
      await alarmEnteredPromise
      alarmWait = undefined
      await server.events.publish(OrderEvent, { eventId: 'after-revoke', data: { seq: 99 } })
      alarmPause!()
      expect((await revokePromise).revokedCount).toBe(2)
      expect(alarmCalls).toBeGreaterThan(0)

      const remaining: Array<any> = []
      for (let f = await reader2.nextOrEnd(); f; f = await reader2.nextOrEnd()) {
        remaining.push(f)
      }
      expect(remaining.some((f) => f.method === 'notifications/events/terminated')).toBe(true)
      expect(remaining.some((f) => f.method === 'notifications/events/event')).toBe(false)
      ac2.abort()
    })
  })

  describe('Webhook lifecycle, SQLite persistence, DO alarms & Queue delivery', () => {
    it('prunes expired verification cache rows when verifying another endpoint', async () => {
      const event = defineEvent({
        name: 'cache.expiry',
        payloadSchema: z.object({}),
        delivery: { webhook: true }
      })
      const { server, baseHub, clock } = createWorkersFixture({
        name: 'cache-expiry',
        events: [event]
      })
      const subscribe = (path: string) =>
        subscribeWebhook(
          server,
          event.name,
          `https://receiver.example.com/${path}`,
          makeSecret(13).header
        )
      await subscribe('expired')
      clock.advance(1000)
      await subscribe('valid')
      clock.advance(24 * 60 * 60 * 1000 - 1000)
      await subscribe('latest')
      const rows = baseHub.partitions
        .get(event.name)
        ?.db.prepare('SELECT canonical_url FROM verification_cache ORDER BY canonical_url')
        .all()
      expect(rows).toEqual([
        { canonical_url: 'https://receiver.example.com/latest' },
        { canonical_url: 'https://receiver.example.com/valid' }
      ])
    })

    it('executes full webhook lifecycle: verify + cache + throttle, onSubscribe, restart rehydration, rotation, unsubscribe, alarm expiry, and revoke', async () => {
      let failOnSubscribe = false
      const authTriggers: Array<string> = []
      const subscribedIds: Array<string> = []
      const unsubscribedIds: Array<string> = []
      const nextResponses: Array<Response> = []

      const OrderUpdated = defineEvent({
        name: 'order.updated',
        inputSchema: z.object({ orderId: z.string() }),
        payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
        matches: ({ args, event }) => args.orderId === event.data.orderId,
        delivery: {
          poll: true,
          webhook: {
            maxTtlMs: 60_000,
            defaultTtlMs: 30_000,
            authorize: ({ action }) => {
              authTriggers.push(action)
              return true
            },
            onSubscribe: ({ subscriptionId }) => {
              if (failOnSubscribe) {
                throw new Error('upstream provisioning failed')
              }
              subscribedIds.push(subscriptionId)
            },
            onUnsubscribe: ({ subscriptionId }) => {
              unsubscribedIds.push(subscriptionId)
            }
          }
        }
      })

      const { clock, baseHub, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'orders-worker',
        events: [OrderUpdated],
        runtimeOptions: { serverName: 'orders-worker', maxRetryAttempts: 3 },
        onDelivery: () => nextResponses.shift() ?? new Response('ok', { status: 200 })
      })

      const secret1 = makeSecret(1)
      const url = 'https://hooks.example.com/orders'

      // 1. onSubscribe throws after verification without persisting
      failOnSubscribe = true
      expect(
        (
          await subscribeWebhook(server, 'order.updated', url, secret1.header, {
            arguments: { orderId: 'o-1' },
            user: 'user-a'
          })
        ).error
      ).toBeDefined()
      expect(webhook!.verificationCalls).toBe(1)
      expect(subscribedIds).toEqual([])
      expect(unsubscribedIds).toEqual([])

      // 2. Retry hits 24h verification cache; plaintext secret never touches SQLite or Queue
      failOnSubscribe = false
      const sub1 = await subscribeWebhook(server, 'order.updated', url, secret1.header, {
        arguments: { orderId: 'o-1' },
        ttlMs: 10_000,
        user: 'user-a'
      })
      expect(sub1.result.id).toMatch(/^sub_/)
      expect(sub1.result.truncated).toBe(false)
      expect(webhook!.verificationCalls).toBe(1)
      expect(authTriggers).toEqual(['subscribe', 'subscribe'])
      expect(subscribedIds).toEqual([sub1.result.id])

      const sqlDump = baseHub.dumpAllSqlText('order.updated')
      expect(sqlDump).not.toContain(secret1.header)
      expect(sqlDump).not.toContain(encodeBase64(secret1.bytes))
      expect(baseHub.partitions.get('order.updated')?.alarmTime).toBe(clock.now() + 10_000)

      // 3. DO restart rehydrates matches; 500 triggers retry with jittered ~1s delay (1-2s)
      baseHub.restartAll()
      await server.events.publish(OrderUpdated, {
        eventId: 'evt-skip',
        data: { orderId: 'o-other', status: 'paid' }
      })
      await server.events.publish(OrderUpdated, {
        eventId: 'evt-hit',
        data: { orderId: 'o-1', status: 'paid' }
      })
      expect(queue.pending).toHaveLength(1)
      expect(JSON.stringify(queue.allSent)).not.toContain(secret1.header)

      webhook!.deliveries.length = 0
      nextResponses.push(new Response('err', { status: 500 }), new Response('ok', { status: 200 }))
      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toHaveLength(1)
      expect(queue.retries[0]!.delaySeconds).toBeGreaterThanOrEqual(1)
      expect(queue.retries[0]!.delaySeconds).toBeLessThanOrEqual(2)
      const firstWebhookId = webhook!.deliveries[0]!.headers.get(STANDARD_WEBHOOK_ID_HEADER)!
      const firstTs = webhook!.deliveries[0]!.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!

      // 4. Refresh rotates secret & reports deliveryStatus; retry signs with rotated secret + same webhook-id
      const secret2 = makeSecret(2)
      clock.advance(500)
      const refreshed = await subscribeWebhook(server, 'order.updated', url, secret2.header, {
        arguments: { orderId: 'o-1' },
        ttlMs: 20_000,
        user: 'user-a'
      })
      expect(authTriggers.at(-1)).toBe('refresh')
      expect(refreshed.result.id).toBe(sub1.result.id)
      expect(refreshed.result.deliveryStatus).toMatchObject({
        active: true,
        lastDeliveryAt: null,
        lastError: 'http_5xx'
      })
      expect(refreshed.result.deliveryStatus.failedSince).toBeDefined()

      clock.advance((queue.retries[0]!.delaySeconds ?? 1) * 1000 + 500)
      await queue.drainDue(runtime)
      const retryReq = webhook!.deliveries[1]!
      expect(retryReq.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toBe(firstWebhookId)
      expect(Number(retryReq.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER))).toBeGreaterThan(
        Number(firstTs)
      )
      expect(retryReq.headers.get(MCP_SUBSCRIPTION_ID_HEADER)).toBe(sub1.result.id)
      expect(await verifySig(retryReq, secret2.bytes)).toBe(true)

      // 5. Silent finite-TTL expiry via DO alarm after restart (no terminated envelope)
      webhook!.deliveries.length = 0
      clock.advance(25_000)
      baseHub.restartAll()
      expect(await baseHub.triggerDueAlarms(clock.now())).toBe(1)
      expect(unsubscribedIds).toEqual([sub1.result.id])
      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toEqual([])

      // 6. Per-hostname verification throttle (10 / 60s) -> ResourceExhausted, recovers after 60s
      const secret3 = makeSecret(3)
      const tUrl = 'https://throttle.example.com/cb'
      for (let i = 1; i <= 10; i += 1) {
        expect(
          (
            await subscribeWebhook(server, 'order.updated', tUrl, secret3.header, {
              arguments: { orderId: 'o-t' },
              user: `u${i}`
            })
          ).result.id
        ).toMatch(/^sub_/)
      }
      const throttled = await subscribeWebhook(server, 'order.updated', tUrl, secret3.header, {
        arguments: { orderId: 'o-t' },
        user: 'u11'
      })
      expect(throttled.error.code).toBe(EventErrorCode.ResourceExhausted)
      expect(throttled.error.data).toMatchObject({ limit: 'verification_challenges', max: 10 })

      clock.advance(60_001)
      expect(
        (
          await subscribeWebhook(server, 'order.updated', tUrl, secret3.header, {
            arguments: { orderId: 'o-t' },
            user: 'u11'
          })
        ).result.id
      ).toMatch(/^sub_/)

      // 7. Unsubscribe + repeat NotFound
      expect(
        (
          await unsubscribeWebhook(server, 'order.updated', tUrl, {
            arguments: { orderId: 'o-t' },
            user: 'u11'
          })
        ).result
      ).toBeDefined()
      expect(
        (
          await unsubscribeWebhook(server, 'order.updated', tUrl, {
            arguments: { orderId: 'o-t' },
            user: 'u11'
          })
        ).error.code
      ).toBe(EventErrorCode.NotFound)

      // 8. Revoke emits signed terminated envelope delivered after deletion
      await subscribeWebhook(server, 'order.updated', tUrl, secret3.header, {
        arguments: { orderId: 'o-t' },
        user: 'u12'
      })
      webhook!.deliveries.length = 0
      expect(
        (await server.events.revoke({ principal: 'u12', reason: 'Admin revoked' })).revokedCount
      ).toBe(1)
      await queue.drainDue(runtime)
      const termReq = webhook!.deliveries[0]!
      expect(termReq.json).toEqual({
        type: 'terminated',
        error: {
          code: EventErrorCode.Forbidden,
          message: 'Forbidden',
          data: { reason: 'Admin revoked' }
        }
      })
      expect(await verifySig(termReq, secret3.bytes)).toBe(true)
    })

    it('rolls back via onUnsubscribe when DO activation fails after onSubscribe succeeds', async () => {
      const rolledBack: Array<string> = []
      const failingHub = wrapHub(new SqliteHubNamespace(), async (pathname, next) => {
        if (pathname === '/subscribe-activate') {
          throw new Error('DO storage unavailable')
        }
        return next()
      })
      const Ev = defineEvent({
        name: 'rollback.test',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: {
          webhook: {
            onSubscribe: () => {},
            onUnsubscribe: ({ subscriptionId }) => {
              rolledBack.push(subscriptionId)
            }
          }
        }
      })
      const { server } = createWorkersFixture({
        name: 'rollback-srv',
        events: [Ev],
        hub: failingHub,
        keySeed: 43
      })
      expect(
        (
          await subscribeWebhook(
            server,
            'rollback.test',
            'https://cb.example.com/h',
            makeSecret(9).header,
            { user: 'u1' }
          )
        ).error
      ).toBeDefined()
      expect(rolledBack).toHaveLength(1)
    })

    it('protects safe watermarks across out-of-order acks & DO restarts, handles non-retryable 410/413/3xx/redirected/oversized, emits gap envelopes, and isolates per-message errors', async () => {
      const scriptedResponses: Array<Response> = []
      const TickEvent = defineEvent({
        name: 'tick.event',
        payloadSchema: z.object({ n: z.number(), big: z.string().optional() }),
        delivery: { poll: true, webhook: { maxTtlMs: null } }
      })
      const { clock, baseHub, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'queue-test',
        events: [TickEvent],
        keySeed: 99,
        runtimeOptions: { maxJournalSize: 3, maxPayloadBytes: 512, maxRetryAttempts: 2 },
        onDelivery: () => scriptedResponses.shift() ?? new Response('ok', { status: 200 })
      })

      const secret = makeSecret(5)
      const url = 'https://cb.example.com/ticks'
      const subRes = await subscribeWebhook(server, 'tick.event', url, secret.header, {
        ttlMs: null,
        user: 'u1'
      })
      expect(subRes.result.refreshBefore).toBeNull()
      const initialCursor = subRes.result.cursor as string

      await server.events.publish(TickEvent, { eventId: 't1', data: { n: 1 } })
      await server.events.publish(TickEvent, { eventId: 't2', data: { n: 2 } })

      // Deliver seq 2 before seq 1 -> watermark stays at initialCursor across DO restart
      await queue.deliverIndex(runtime, 1)
      expect(webhook!.deliveries[0]!.json.eventId).toBe('t2')
      expect(webhook!.deliveries[0]!.json.cursor).toBe(initialCursor)

      baseHub.restartAll()
      expect(
        (
          await subscribeWebhook(server, 'tick.event', url, secret.header, {
            ttlMs: null,
            user: 'u1'
          })
        ).result.cursor
      ).toBe(initialCursor)

      // Deliver seq 1 -> watermark advances across both seq 1 and seq 2
      await queue.deliverIndex(runtime, 0)
      expect(webhook!.deliveries[1]!.json.eventId).toBe('t1')
      expect(webhook!.deliveries[1]!.json.cursor).not.toBe(initialCursor)
      const postCursor = (
        await subscribeWebhook(server, 'tick.event', url, secret.header, {
          ttlMs: null,
          user: 'u1'
        })
      ).result.cursor
      expect(postCursor).not.toBe(initialCursor)
      expect(postCursor).not.toBe(webhook!.deliveries[1]!.json.cursor)

      // Non-retryable 410/413/302/redirected/oversized never retry and keep subscription active
      const redirectedRes = new Response('moved', { status: 200 })
      Object.defineProperty(redirectedRes, 'redirected', { value: true })
      scriptedResponses.push(
        new Response('gone', { status: 410 }),
        new Response('too large', { status: 413 }),
        new Response(null, { status: 302, headers: { location: 'https://other.example.com' } }),
        redirectedRes
      )
      const retriesBefore = queue.retries.length
      for (const [id, data] of [
        ['f410', { n: 10 }],
        ['f413', { n: 11 }],
        ['f302', { n: 12 }],
        ['fredir', { n: 13 }],
        ['fbig', { n: 14, big: 'x'.repeat(600) }]
      ] as const) {
        await server.events.publish(TickEvent, { eventId: id, data })
      }
      await queue.drainDue(runtime)
      expect(queue.retries.length).toBe(retriesBefore)
      expect(
        await runtime.hasActiveSubscription!({
          subscriptionId: subRes.result.id,
          principal: 'u1',
          event: 'tick.event'
        })
      ).toBe(true)

      // Orphaned unacked eviction past safety TTL emits gap envelope and drops evicted g1
      webhook!.deliveries.length = 0
      await server.events.publish(TickEvent, { eventId: 'g1', data: { n: 21 } })
      clock.advance(60 * 60 * 1000 + 1000)
      for (let i = 2; i <= 4; i += 1) {
        await server.events.publish(TickEvent, { eventId: `g${i}`, data: { n: 20 + i } })
      }
      await queue.drainDue(runtime)
      const gaps = webhook!.deliveries.filter((d) => d.json.type === 'gap')
      expect(gaps.length).toBeGreaterThanOrEqual(1)
      expect(typeof gaps[0]!.json.cursor).toBe('string')
      expect(webhook!.deliveries.some((d) => d.json.eventId === 'g1')).toBe(false)
      expect(webhook!.deliveries.some((d) => d.json.eventId === 'g4')).toBe(true)

      // Per-message error isolation
      webhook!.deliveries.length = 0
      await server.events.publish(TickEvent, { eventId: 'iso-ok', data: { n: 30 } })
      const validMsg = queue.pending.pop()!
      const rawBatchRes = await queue.deliverRawBatch(runtime, [
        { garbage: true },
        {
          kind: 'terminated',
          subscriptionId: 'sub_corrupt',
          event: 'tick.event',
          url,
          webhookId: 'msg_terminated_bad',
          sealedSecret: { v: 1, alg: 'A256GCM', iv: 'AAAA', ciphertext: 'AAAA' },
          aad: { serverName: 'wrong', subscriptionId: 'sub_corrupt' },
          error: { code: EventErrorCode.Forbidden, message: 'Forbidden' }
        },
        validMsg.body
      ])
      expect([...rawBatchRes.acked].sort((a, b) => a - b)).toEqual([0, 1, 2])
      expect(rawBatchRes.retried).toEqual([])
      expect(webhook!.deliveries.map((d) => d.json.eventId)).toEqual(['iso-ok'])
    })

    it('routes each event to its own DO partition, assigns unique webhook-ids, and fans out cross-event revoke', async () => {
      const SharedEvent = defineEvent({
        name: 'shared.event',
        payloadSchema: z.object({ v: z.number() }),
        delivery: { webhook: true }
      })
      const OtherEvent = defineEvent({
        name: 'other.event',
        payloadSchema: z.object({ v: z.number() }),
        delivery: { webhook: true }
      })
      const { baseHub, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'partition-srv',
        events: [SharedEvent, OtherEvent],
        keySeed: 7
      })

      await subscribeWebhook(
        server,
        'shared.event',
        'https://sub1.example.com/hook',
        makeSecret(1).header,
        { user: 'u1' }
      )
      await subscribeWebhook(
        server,
        'shared.event',
        'https://sub2.example.com/hook',
        makeSecret(2).header,
        { user: 'u2' }
      )
      await subscribeWebhook(
        server,
        'other.event',
        'https://sub1.example.com/hook',
        makeSecret(1).header,
        { user: 'u1' }
      )
      expect([...baseHub.partitions.keys()].sort()).toEqual(['other.event', 'shared.event'])

      await server.events.publish(SharedEvent, { eventId: 'same-event-id', data: { v: 1 } })
      await queue.drainDue(runtime)
      const webhookIds = webhook!.deliveries.map((d) => d.headers.get(STANDARD_WEBHOOK_ID_HEADER))
      expect(webhookIds).toHaveLength(2)
      expect(webhookIds[0]).not.toBe(webhookIds[1])
      expect((await server.events.revoke({ principal: 'u1' })).revokedCount).toBe(2)
    })

    it('replays matching backlog with maxAgeMs, isolates scoped publishes, drops after unsubscribe, settles on retry exhaustion, and combines stream + webhook revokedCount', async () => {
      let forceFail503 = false
      const OrderEvent = defineEvent({
        name: 'order.replay',
        inputSchema: z.object({ tenant: z.string() }),
        payloadSchema: z.object({ tenant: z.string(), step: z.number() }),
        matches: ({ args, event }) => args.tenant === event.data.tenant,
        delivery: { poll: true, push: true, webhook: true }
      })
      const { clock, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'replay-srv',
        events: [OrderEvent],
        keySeed: 55,
        runtimeOptions: { maxRetryAttempts: 2 },
        onDelivery: ({ json }) =>
          forceFail503 && json.type !== 'gap'
            ? new Response('unavailable', { status: 503 })
            : new Response('ok', { status: 200 })
      })

      const cursor0 = (
        await rpc(server, 'events/poll', { name: 'order.replay', arguments: { tenant: 't1' } })
      ).result.cursor as string
      await server.events.publish(OrderEvent, {
        eventId: 'r-old',
        timestamp: new Date(clock.now()).toISOString(),
        data: { tenant: 't1', step: 1 }
      })
      clock.advance(10_000)
      await server.events.publish(OrderEvent, {
        eventId: 'r-other',
        timestamp: new Date(clock.now()).toISOString(),
        data: { tenant: 't2', step: 2 }
      })
      await server.events.publish(OrderEvent, {
        eventId: 'r-new',
        timestamp: new Date(clock.now()).toISOString(),
        data: { tenant: 't1', step: 3 }
      })

      const sub1 = await subscribeWebhook(
        server,
        'order.replay',
        'https://t1.example.com/hook',
        makeSecret(11).header,
        {
          arguments: { tenant: 't1' },
          cursor: cursor0,
          maxAgeMs: 5000,
          user: 'u1'
        }
      )
      expect(sub1.result.truncated).toBe(true)
      await queue.drainDue(runtime)
      expect(webhook!.deliveries.map((d) => d.json.eventId)).toEqual(['r-new'])

      const sub2 = await subscribeWebhook(
        server,
        'order.replay',
        'https://t2.example.com/hook',
        makeSecret(12).header,
        {
          arguments: { tenant: 't2' },
          user: 'u2'
        }
      )

      // Scoped publish goes only to sub1
      webhook!.deliveries.length = 0
      await server.events.publish(
        OrderEvent,
        { eventId: 'scoped-only', data: { tenant: 't2', step: 99 } },
        { subscriptionId: sub1.result.id }
      )
      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toHaveLength(1)
      expect(webhook!.deliveries[0]!.headers.get(MCP_SUBSCRIPTION_ID_HEADER)).toBe(sub1.result.id)
      expect(webhook!.deliveries[0]!.json.eventId).toBe('scoped-only')

      // Retry exhaustion settles watermark
      webhook!.deliveries.length = 0
      forceFail503 = true
      const cursorBefore = (
        await subscribeWebhook(
          server,
          'order.replay',
          'https://t1.example.com/hook',
          makeSecret(11).header,
          { arguments: { tenant: 't1' }, user: 'u1' }
        )
      ).result.cursor
      await server.events.publish(OrderEvent, {
        eventId: 'exhaust-1',
        data: { tenant: 't1', step: 50 }
      })
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(1)
      clock.advance(2500)
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)
      expect(webhook!.deliveries.map((d) => d.json.type ?? d.json.eventId)).toEqual([
        'exhaust-1',
        'exhaust-1',
        'gap'
      ])

      forceFail503 = false
      const afterExhaust = await subscribeWebhook(
        server,
        'order.replay',
        'https://t1.example.com/hook',
        makeSecret(11).header,
        { arguments: { tenant: 't1' }, user: 'u1' }
      )
      expect(afterExhaust.result.cursor).not.toBe(cursorBefore)
      expect(afterExhaust.result.truncated).toBe(true)

      // Queued message dropped cleanly after unsubscribe
      webhook!.deliveries.length = 0
      await server.events.publish(OrderEvent, {
        eventId: 'dropped-after-unsub',
        data: { tenant: 't2', step: 60 }
      })
      await unsubscribeWebhook(server, 'order.replay', 'https://t2.example.com/hook', {
        arguments: { tenant: 't2' },
        user: 'u2'
      })
      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toEqual([])
      expect(sub2.result.id).toMatch(/^sub_/)

      // Combined stream + webhook revocation count
      const ac = new AbortController()
      const sseReader = openSseReader(
        await server.fetch(
          modernRequest(
            'events/stream',
            { name: 'order.replay', arguments: { tenant: 't1' } },
            { signal: ac.signal }
          ),
          userContext('u1')
        )
      )
      expect((await sseReader.next()).method).toBe('notifications/events/active')
      webhook!.deliveries.length = 0
      expect(
        (await server.events.revoke({ principal: 'u1', reason: 'Combined revoke' })).revokedCount
      ).toBe(2)
      expect((await sseReader.next()).method).toBe('notifications/events/terminated')
      await queue.drainDue(runtime)
      expect(webhook!.deliveries.map((d) => d.json.type)).toEqual(['terminated'])
      await sseReader.cancel()
      ac.abort()
    })

    it('defaults maxRetryAttempts to 4 with 1s/2s/4s exponential backoff and stamps User-Agent', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const RetryEvent = defineEvent({
        name: 'retry.default',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })
      const { clock, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'retry-default-srv',
        events: [RetryEvent],
        keySeed: 72,
        runtimeOptions: { userAgent: 'my-app/1.0', serverName: 'retry-default-srv' },
        onDelivery: ({ json }) =>
          json.type === 'gap' ? new Response(null) : new Response('unavailable', { status: 503 })
      })

      const sub = await subscribeWebhook(
        server,
        'retry.default',
        'https://retry.example.com/hook',
        makeSecret(72).header
      )
      await server.events.publish(RetryEvent, { eventId: 'r1', data: { n: 1 } })

      for (const [attempt, advanceMs] of [
        [1, 0],
        [2, 1000],
        [3, 2000],
        [4, 4000]
      ] as const) {
        if (advanceMs > 0) {
          clock.advance(advanceMs)
        }
        await queue.drainDue(runtime)
        expect(webhook!.deliveries.filter((d) => d.json.eventId === 'r1')).toHaveLength(attempt)
        expect(queue.pending).toHaveLength(attempt < 4 ? 1 : 0)
      }

      // Both verification and delivery POSTs carry the configured User-Agent
      expect(webhook!.received.every((r) => r.headers.get('user-agent') === 'my-app/1.0')).toBe(
        true
      )

      const refreshed = await subscribeWebhook(
        server,
        'retry.default',
        'https://retry.example.com/hook',
        makeSecret(72).header
      )
      expect(refreshed.result.cursor).not.toBe(sub.result.cursor)
      expect(refreshed.result.truncated).toBe(true)
      expect(refreshed.result.deliveryStatus.lastError).toBe('http_5xx')
    })
  })

  describe('Internal security adapters: workersPublicEgress & workersSecretCipher', () => {
    it('workersPublicEgress fails closed, blocks SSRF URLs/redirects, stamps User-Agent, and sendWebhookDelivery rejects blocked URLs', async () => {
      expect(() => workersPublicEgress({ strictlyPublicFetch: false })).toThrow(
        /global_fetch_strictly_public/i
      )
      expect(() => workersPublicEgress({ strictlyPublicFetch: true, userAgent: '' })).toThrow(
        RangeError
      )
      expect(() =>
        workersPublicEgress({ strictlyPublicFetch: true, userAgent: 'bad\r\nheader' })
      ).toThrow(RangeError)

      const fetchSpy = vi.fn<(req: RequestInfo | URL) => Promise<Response>>(
        async (_req: RequestInfo | URL) => new Response('ok', { status: 200 })
      )
      const egress = workersPublicEgress({
        strictlyPublicFetch: true,
        userAgent: 'acme-mcp/2.1 (+https://acme.example.com)',
        fetch: fetchSpy
      })

      for (const url of [
        'http://hooks.example.com/cb',
        'https://localhost/cb',
        'https://sub.localhost/cb',
        'https://127.0.0.1/cb',
        'https://169.254.169.254/latest/meta-data',
        'https://10.0.0.5/cb',
        'https://[::1]/cb',
        'https://[::ffff:127.0.0.1]/cb'
      ]) {
        await expect(
          egress.fetch(new Request(url, { method: 'POST' }), {
            eventName: 'e',
            purpose: 'delivery'
          })
        ).rejects.toThrow(/Blocked webhook egress/i)
      }
      await expect(
        egress.fetch(
          { url: 'https://user:pass@hooks.example.com/cb', redirect: 'manual' } as Request,
          { eventName: 'e', purpose: 'delivery' }
        )
      ).rejects.toThrow(/Blocked webhook egress/i)
      expect(fetchSpy).not.toHaveBeenCalled()

      const okRes = await egress.fetch(
        new Request('https://hooks.example.com/cb', { method: 'POST', redirect: 'follow' }),
        { eventName: 'e', purpose: 'delivery' }
      )
      expect(okRes.status).toBe(200)
      const forwardedReq = fetchSpy.mock.calls[0]![0] as Request
      expect(forwardedReq.redirect).toBe('manual')
      expect(forwardedReq.headers.get('User-Agent')).toBe(
        'acme-mcp/2.1 (+https://acme.example.com)'
      )

      const cancelSpy = vi.fn<() => void>()
      const redirectedResponse = new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('internal secret body'))
          },
          cancel: cancelSpy
        }),
        { status: 200 }
      )
      Object.defineProperty(redirectedResponse, 'redirected', { value: true })
      const rejected = await workersPublicEgress({
        strictlyPublicFetch: true,
        fetch: async () => redirectedResponse
      }).fetch(new Request('https://hooks.example.com/cb', { method: 'POST' }), {
        eventName: 'e',
        purpose: 'delivery'
      })
      expect(rejected.redirected).toBe(true)
      expect(rejected.ok).toBe(false)
      expect(await rejected.text()).toBe('')
      expect(cancelSpy).toHaveBeenCalledTimes(1)

      const deliverySpy = vi.fn<() => Promise<Response>>(
        async () => new Response('ok', { status: 200 })
      )
      expect(
        await sendWebhookDelivery({
          egress: { fetch: deliverySpy },
          url: 'https://127.0.0.1/hook',
          eventName: 'e',
          subscriptionId: 'sub_1',
          webhookId: 'msg_1',
          timestampSec: 1_700_000_000,
          secret: makeSecret(1).bytes,
          rawBody: JSON.stringify({ ok: true })
        })
      ).toEqual({ outcome: 'fail', reason: 'http_4xx' })
      expect(deliverySpy).not.toHaveBeenCalled()
    })

    it('workersSecretCipher validates 32-byte keys, trims Base64 whitespace, and enforces SecretAad', async () => {
      const [keyV1, keyV2] = [makeAesKey(1), makeAesKey(2)]
      const plaintext = makeSecret(77).bytes

      expect(() => workersSecretCipher({ key: '' })).toThrow(/Base64/i)
      expect(() => workersSecretCipher({ key: '   ' })).toThrow(/Base64/i)
      expect(() => workersSecretCipher({ key: 'not valid base64!!!' })).toThrow(/Base64/i)
      expect(() => workersSecretCipher({ key: encodeBase64(new Uint8Array(16)) })).toThrow(
        /32 bytes/i
      )
      expect(() => workersSecretCipher({ key: new Uint8Array(31) })).toThrow(/32 bytes/i)

      const cipherV1 = workersSecretCipher({ key: `  ${keyV1.base64}\n` })
      const sealedV1 = await cipherV1.encrypt(plaintext, {
        serverName: 'srv-a',
        subscriptionId: 'sub_1'
      })
      expect(
        Array.from(
          await cipherV1.decrypt(sealedV1, { serverName: 'srv-a', subscriptionId: 'sub_1' })
        )
      ).toEqual(Array.from(plaintext))
      await expect(
        cipherV1.decrypt(sealedV1, { serverName: 'srv-b', subscriptionId: 'sub_1' })
      ).rejects.toMatchObject({ name: 'OperationError' })
      await expect(
        cipherV1.decrypt(sealedV1, { serverName: 'srv-a', subscriptionId: 'sub_2' })
      ).rejects.toMatchObject({ name: 'OperationError' })

      const cipherV2 = workersSecretCipher({ key: keyV2.bytes })
      await expect(
        cipherV2.decrypt(sealedV1, { serverName: 'srv-a', subscriptionId: 'sub_1' })
      ).rejects.toMatchObject({ name: 'OperationError' })
      const sealedV2 = await cipherV2.encrypt(plaintext, {
        serverName: 'srv-a',
        subscriptionId: 'sub_1'
      })
      expect(
        Array.from(
          await cipherV2.decrypt(sealedV2, { serverName: 'srv-a', subscriptionId: 'sub_1' })
        )
      ).toEqual(Array.from(plaintext))
    })
  })

  describe('Concurrency, cold DO isolates, pointer-only Queue & hybrid events', () => {
    it('evaluates matches atomically in single /publish and /subscribe-activate DO calls and cleans up SQLite on unsubscribe', async () => {
      const hubPaths: Array<string> = []
      const ReplayEvent = defineEvent({
        name: 'replay.atomic',
        inputSchema: z.object({ grp: z.string() }),
        payloadSchema: z.object({ grp: z.string(), n: z.number() }),
        matches: ({ args, event }) => args.grp === event.data.grp,
        delivery: { poll: true, webhook: true }
      })
      const base = new SqliteHubNamespace(createWorkersHubFactory([ReplayEvent]))
      const trackedHub = wrapHub(base, (pathname, next) => {
        hubPaths.push(pathname)
        return next()
      })
      const { queue, runtime, server, webhook } = createWorkersFixture({
        name: 'replay-atomic-srv',
        events: [ReplayEvent],
        hub: trackedHub,
        keySeed: 62
      })

      const c0 = (
        await rpc(server, 'events/poll', { name: 'replay.atomic', arguments: { grp: 'g1' } })
      ).result.cursor as string
      await server.events.publish(ReplayEvent, { eventId: 'hist-1', data: { grp: 'g1', n: 1 } })
      await server.events.publish(ReplayEvent, { eventId: 'hist-other', data: { grp: 'g2', n: 2 } })

      hubPaths.length = 0
      const subA = await subscribeWebhook(
        server,
        'replay.atomic',
        'https://replay.example.com/a',
        makeSecret(31).header,
        { arguments: { grp: 'g1' }, cursor: c0, user: 'u1' }
      )
      expect(subA.result.id).toMatch(/^sub_/)
      expect(hubPaths).not.toContain('/finalize-replay')
      expect(hubPaths.filter((p) => p === '/subscribe-activate')).toHaveLength(1)

      hubPaths.length = 0
      await server.events.publish(ReplayEvent, { eventId: 'live-2', data: { grp: 'g1', n: 3 } })
      await server.events.publish(ReplayEvent, {
        eventId: 'live-nomatch',
        data: { grp: 'g2', n: 4 }
      })
      expect(hubPaths).toEqual(['/publish', '/publish'])

      await queue.drainDue(runtime)
      expect(
        webhook!.deliveries
          .map((d) => d.json.eventId)
          .sort((a: string, b: string) => a.localeCompare(b))
      ).toEqual(['hist-1', 'live-2'])

      await unsubscribeWebhook(server, 'replay.atomic', 'https://replay.example.com/a', {
        arguments: { grp: 'g1' },
        user: 'u1'
      })
      const partition = base.partitions.get('replay.atomic')!
      expect(partition.db.prepare('SELECT * FROM webhook_subscriptions').all()).toEqual([])
      expect(partition.db.prepare('SELECT * FROM webhook_deliveries').all()).toEqual([])
      expect(partition.db.prepare('SELECT * FROM webhook_delivered_ids').all()).toEqual([])
    })

    it('isolates onUnsubscribe hooks across separate createEventHub({ events }) classes sharing an event name', async () => {
      const clock = stubClock()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(63)
      mockVerifiedWebhook()

      const spyA = vi.fn<() => void>()
      const WithHook = defineEvent({
        name: 'shared.alarm',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { webhook: { maxTtlMs: 10_000, onUnsubscribe: spyA } }
      })
      const WithoutHook = defineEvent({
        name: 'shared.alarm',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { webhook: { maxTtlMs: 10_000 } }
      })
      const hubA = new SqliteHubNamespace(createWorkersHubFactory([WithHook]))
      const hubB = new SqliteHubNamespace(createWorkersHubFactory([WithoutHook]))
      const makeSrv = (name: string, hub: SqliteHubNamespace, ev: EventSpec) =>
        createServer({
          name,
          version: '1.0.0',
          events: [ev],
          eventRuntime: workersEventRuntime({
            hub,
            queue,
            secretKey: aesKey.base64,
            strictlyPublicFetch: true
          }),
          resolvePrincipal: (ctx) => ctx.get(kUser)
        })

      const serverA = makeSrv('iso-server-a', hubA, WithHook)
      const serverB = makeSrv('iso-server-b', hubB, WithoutHook)
      await subscribeWebhook(
        serverB,
        'shared.alarm',
        'https://iso.example.com/b',
        makeSecret(41).header,
        { ttlMs: 5000, user: 'ub' }
      )
      clock.advance(6000)
      await hubB.triggerDueAlarms(clock.now())
      expect(spyA).not.toHaveBeenCalled()

      await subscribeWebhook(
        serverA,
        'shared.alarm',
        'https://iso.example.com/a',
        makeSecret(42).header,
        { ttlMs: 5000, user: 'ua' }
      )
      clock.advance(6000)
      await hubA.triggerDueAlarms(clock.now())
      expect(spyA).toHaveBeenCalledTimes(1)
    })

    it('settles delivery watermark in handleQueueBatch catch block on isLastAttempt so subsequent events advance cursor', async () => {
      let failPrepareForSeq: number | undefined = 1
      const flakyHub = wrapHub(new SqliteHubNamespace(), async (pathname, next, _input, init) => {
        if (
          pathname === '/delivery-prepare' &&
          typeof init?.body === 'string' &&
          (JSON.parse(init.body) as { eventSeq?: number }).eventSeq === failPrepareForSeq
        ) {
          throw new Error('transient DO RPC failure')
        }
        return next()
      })
      const Ev = defineEvent({
        name: 'wedge.test',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })
      const { clock, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'wedge-srv',
        events: [Ev],
        hub: flakyHub,
        keySeed: 64,
        runtimeOptions: { maxRetryAttempts: 2 }
      })

      const sub = await subscribeWebhook(
        server,
        'wedge.test',
        'https://wedge.example.com/hook',
        makeSecret(51).header,
        { user: 'u1' }
      )
      await server.events.publish(Ev, { eventId: 'w1', data: { n: 1 } })
      await server.events.publish(Ev, { eventId: 'w2', data: { n: 2 } })

      await queue.drainDue(runtime)
      expect(webhook!.deliveries.map((d) => d.json.eventId)).toEqual(['w2'])
      expect(queue.pending).toHaveLength(1)

      clock.advance(2000)
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)

      failPrepareForSeq = undefined
      expect(
        (
          await subscribeWebhook(
            server,
            'wedge.test',
            'https://wedge.example.com/hook',
            makeSecret(51).header,
            { user: 'u1' }
          )
        ).result.cursor
      ).not.toBe(sub.result.cursor)
    })

    it('forwards gapJobs from handleStream() on retentionMs pruning and coalesces duplicate gapJobs in handlePublish()', async () => {
      const GapEvent = defineEvent({
        name: 'gap.coalesce',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { poll: true, push: true, webhook: true }
      })
      const { clock, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'gap-srv',
        events: [GapEvent],
        keySeed: 65,
        runtimeOptions: { retentionMs: 5000, maxJournalSize: 1 }
      })

      await subscribeWebhook(
        server,
        'gap.coalesce',
        'https://gap.example.com/hook',
        makeSecret(61).header,
        {
          user: 'u1',
          ttlMs: 4 * 60 * 60 * 1000
        }
      )
      await server.events.publish(GapEvent, { eventId: 'stream-gap-1', data: { n: 1 } })
      queue.pending.length = 0
      clock.advance(60 * 60 * 1000 + 1000)

      const ac = new AbortController()
      const reader = openSseReader(
        await server.fetch(
          modernRequest('events/stream', { name: 'gap.coalesce' }, { signal: ac.signal }),
          userContext('u1')
        )
      )
      await reader.next()
      await reader.cancel()
      ac.abort()

      expect(
        queue.pending.filter((m) => (m.body as { kind?: string }).kind === 'gap')
      ).toHaveLength(1)
      await queue.drainDue(runtime)
      expect(webhook!.deliveries.some((d) => d.json.type === 'gap')).toBe(true)

      // Coalesce pre-insert retentionMs + post-insert maxJournalSize gapJobs in one publish()
      const hubC = new SqliteHubNamespace()
      const queueC = new MockWorkersQueue(clock.now)
      const makeGapSrv = (maxJournalSize: number) =>
        createServer({
          name: 'gap-coalesce-srv',
          version: '1.0.0',
          events: [GapEvent],
          eventRuntime: workersEventRuntime({
            hub: hubC,
            queue: queueC,
            secretKey: makeAesKey(65).base64,
            strictlyPublicFetch: true,
            retentionMs: 2 * 60 * 60 * 1000,
            maxJournalSize
          }),
          resolvePrincipal: (ctx) => ctx.get(kUser)
        })

      const srvSeed = makeGapSrv(2)
      await subscribeWebhook(
        srvSeed,
        'gap.coalesce',
        'https://gap.example.com/c',
        makeSecret(63).header,
        {
          user: 'u1',
          ttlMs: 4 * 60 * 60 * 1000
        }
      )
      await srvSeed.events.publish(GapEvent, { eventId: 'c1', data: { n: 1 } })
      clock.advance(60 * 60 * 1000)
      await srvSeed.events.publish(GapEvent, { eventId: 'c2', data: { n: 2 } })
      queueC.pending.length = 0
      clock.advance(60 * 60 * 1000 + 1000)
      await makeGapSrv(1).events.publish(GapEvent, { eventId: 'c3', data: { n: 3 } })
      expect(
        queueC.pending.filter((m) => (m.body as { kind?: string }).kind === 'gap')
      ).toHaveLength(1)
    })

    it('rejects tampered queue messages and swapped SQLite ciphertexts using trusted AAD', async () => {
      const SecEvent = defineEvent({
        name: 'sec.aad',
        payloadSchema: z.object({ v: z.number() }),
        delivery: { webhook: true }
      })
      const { baseHub, queue, aesKey, runtime, server, webhook } = createWorkersFixture({
        name: 'srv-trusted',
        events: [SecEvent],
        keySeed: 71,
        runtimeOptions: { serverName: 'srv-trusted' }
      })
      const cipher = workersSecretCipher({ key: aesKey.base64 })
      const validSubId = (
        await subscribeWebhook(
          server,
          'sec.aad',
          'https://aad.example.com/hook',
          makeSecret(71).header
        )
      ).result.id as string

      const sealedForTrusted = await cipher.encrypt(makeSecret(71).bytes, {
        serverName: 'srv-trusted',
        subscriptionId: validSubId
      })
      const sealedForOther = await cipher.encrypt(makeSecret(71).bytes, {
        serverName: 'srv-other',
        subscriptionId: validSubId
      })
      const baseTerm = {
        kind: 'terminated',
        event: 'sec.aad',
        url: 'https://aad.example.com/hook',
        error: { code: EventErrorCode.Forbidden, message: 'Forbidden' }
      }

      const res = await queue.deliverRawBatch(runtime, [
        {
          ...baseTerm,
          subscriptionId: 'sub_attacker',
          webhookId: 'm1',
          sealedSecret: sealedForTrusted,
          aad: { serverName: 'srv-trusted', subscriptionId: validSubId }
        },
        { ...baseTerm, subscriptionId: validSubId, webhookId: 'm2', sealedSecret: sealedForOther },
        {
          ...baseTerm,
          subscriptionId: validSubId,
          webhookId: 'm3',
          sealedSecret: sealedForOther,
          aad: { serverName: 'srv-other', subscriptionId: validSubId }
        },
        { ...baseTerm, subscriptionId: validSubId, webhookId: 'm4', sealedSecret: sealedForTrusted }
      ])
      expect([...res.acked].sort((a, b) => a - b)).toEqual([0, 1, 2, 3])
      expect(res.retried).toEqual([])
      expect(webhook!.deliveries.map((d) => d.json.type)).toEqual(['terminated'])

      webhook!.deliveries.length = 0
      baseHub.partitions
        .get('sec.aad')!
        .db.prepare(
          'UPDATE webhook_subscriptions SET sealed_secret_json = ? WHERE subscription_id = ?'
        )
        .run(JSON.stringify(sealedForOther), validSubId)
      await server.events.publish(SecEvent, { eventId: 'ev-tampered', data: { v: 1 } })
      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toEqual([])
    })

    it('handles refresh crossing old TTL cleanly and rolls back on mid-flight expiry failure', async () => {
      let failActivate = false
      let advanceOnRefresh = false
      const subscribeTrace: Array<{
        readonly subscriptionId: string
        readonly isRefresh: boolean
      }> = []
      const unsubEvents: Array<any> = []
      const Ev = defineEvent({
        name: 'refresh.expiry',
        inputSchema: z.object({ channel: z.string() }),
        payloadSchema: z.object({ channel: z.string() }),
        matches: ({ args, event }) => args.channel === event.data.channel,
        delivery: {
          webhook: {
            maxTtlMs: 60_000,
            defaultTtlMs: 10_000,
            onSubscribe: ({ subscriptionId, isRefresh }) => {
              subscribeTrace.push({ subscriptionId, isRefresh })
              if (advanceOnRefresh) {
                clockRef.advance(2000)
              }
            },
            onUnsubscribe: (input, ctx) => {
              unsubEvents.push({ ...input, hasContext: ctx !== undefined })
            }
          }
        }
      })
      const hub = wrapHub(
        new SqliteHubNamespace(createWorkersHubFactory([Ev])),
        async (pathname, next) => {
          if (failActivate && pathname === '/subscribe-activate') {
            clockRef.advance(15_000)
            throw new Error('DO transient failure')
          }
          return next()
        }
      )
      const fixture = createWorkersFixture({
        name: 'refresh-expiry-srv',
        events: [Ev],
        hub,
        keySeed: 73
      })
      const clockRef = fixture.clock

      const idA = (
        await subscribeWebhook(
          fixture.server,
          'refresh.expiry',
          'https://re.example.com/a',
          makeSecret(73).header,
          { arguments: { channel: 'a' }, user: 'alice' }
        )
      ).result.id as string
      const idB = (
        await subscribeWebhook(
          fixture.server,
          'refresh.expiry',
          'https://re.example.com/b',
          makeSecret(74).header,
          { arguments: { channel: 'b' }, user: 'bob' }
        )
      ).result.id as string

      fixture.clock.advance(9000)
      advanceOnRefresh = true
      const refreshA = await subscribeWebhook(
        fixture.server,
        'refresh.expiry',
        'https://re.example.com/a',
        makeSecret(75).header,
        { arguments: { channel: 'a' }, user: 'alice' }
      )
      expect(refreshA.result.id).toBe(idA)
      expect(subscribeTrace[2]).toEqual({ subscriptionId: idA, isRefresh: true })
      expect(unsubEvents).toEqual([
        {
          subscriptionId: idB,
          event: 'refresh.expiry',
          args: { channel: 'b' },
          reason: 'expired',
          hasContext: false
        }
      ])
      expect(
        await fixture.runtime.hasActiveSubscription!({
          subscriptionId: idA,
          principal: 'alice',
          event: 'refresh.expiry'
        })
      ).toBe(true)

      advanceOnRefresh = false
      unsubEvents.length = 0
      failActivate = true
      expect(
        (
          await subscribeWebhook(
            fixture.server,
            'refresh.expiry',
            'https://re.example.com/a',
            makeSecret(76).header,
            { arguments: { channel: 'a' }, user: 'alice' }
          )
        ).error
      ).toBeDefined()
      expect(unsubEvents).toEqual([
        {
          subscriptionId: idA,
          event: 'refresh.expiry',
          args: { channel: 'a' },
          reason: 'expired',
          hasContext: false
        }
      ])
    })

    it('passes live HandleContext on interactive unsubscribe and parsed args on revoke and DO alarm expiry', async () => {
      const authCalls: Array<string> = []
      const unsubCalls: Array<any> = []
      const LifecycleEvent = defineEvent({
        name: 'life.cycle',
        inputSchema: z.object({ repo: z.string() }),
        payloadSchema: z.object({ repo: z.string() }),
        matches: ({ args, event }) => args.repo === event.data.repo,
        delivery: {
          webhook: {
            maxTtlMs: 60_000,
            defaultTtlMs: 5000,
            authorize: ({ action }) => {
              authCalls.push(action)
              return true
            },
            onUnsubscribe: (input, ctx) => {
              unsubCalls.push({ ...input, liveUser: ctx ? ctx.get(kUser) : undefined })
            }
          }
        }
      })
      const { clock, baseHub, server } = createWorkersFixture({
        name: 'lifecycle-srv',
        events: [LifecycleEvent],
        keySeed: 81
      })

      const sub1 = await subscribeWebhook(
        server,
        'life.cycle',
        'https://life.example.com/1',
        makeSecret(81).header,
        { arguments: { repo: 'org/interactive' }, user: 'alice' }
      )
      const sub2 = await subscribeWebhook(
        server,
        'life.cycle',
        'https://life.example.com/2',
        makeSecret(82).header,
        { arguments: { repo: 'org/revoked' }, user: 'bob' }
      )
      const sub3 = await subscribeWebhook(
        server,
        'life.cycle',
        'https://life.example.com/3',
        makeSecret(83).header,
        { arguments: { repo: 'org/expired' }, user: 'carol' }
      )

      expect(
        (
          await unsubscribeWebhook(server, 'life.cycle', 'https://life.example.com/1', {
            arguments: { repo: 'org/interactive' },
            user: 'alice'
          })
        ).result.resultType
      ).toBe('complete')
      expect(authCalls).toEqual(['subscribe', 'subscribe', 'subscribe', 'unsubscribe'])

      await server.events.revoke({ principal: 'bob', event: LifecycleEvent })
      clock.advance(10_000)
      await baseHub.partitions.get('life.cycle')!.getInstance().alarm()

      expect(unsubCalls).toEqual([
        {
          subscriptionId: sub1.result.id,
          event: 'life.cycle',
          args: { repo: 'org/interactive' },
          reason: 'unsubscribe',
          liveUser: 'alice'
        },
        {
          subscriptionId: sub2.result.id,
          event: 'life.cycle',
          args: { repo: 'org/revoked' },
          reason: 'revoked',
          liveUser: undefined
        },
        {
          subscriptionId: sub3.result.id,
          event: 'life.cycle',
          args: { repo: 'org/expired' },
          reason: 'expired',
          liveUser: undefined
        }
      ])
    })

    it('fails closed in cold DO isolate for non-empty canonicalArgs without matcher while allowing {} broadcast', async () => {
      const currentMs = 1_700_000_000_000
      const hub = new SqliteHubNamespace()
      const cipher = workersSecretCipher({ key: makeAesKey(91).base64 })
      const secret = makeSecret(91).bytes

      await seedHubSubscription(hub, cipher, secret, {
        subscriptionId: 'sub_cold_filtered',
        event: 'cold.filtered',
        serverName: 'cold-fail-closed-srv',
        canonicalArgs: '{"orderId":"order-A"}',
        url: 'https://cold.example.com/hook',
        currentMs,
        expiresAtMs: currentMs + 60_000
      })
      expect(
        (await publishToHub(hub, 'cold.filtered', 'cold_leak_1', { orderId: 'order-B' }, currentMs))
          .eventJobs
      ).toEqual([])
      expect(
        (await publishToHub(hub, 'cold.filtered', 'cold_leak_2', { orderId: 'order-A' }, currentMs))
          .eventJobs
      ).toEqual([])

      await seedHubSubscription(hub, cipher, secret, {
        subscriptionId: 'sub_cold_broadcast',
        event: 'cold.broadcast',
        serverName: 'cold-fail-closed-srv',
        canonicalArgs: '{}',
        url: 'https://cold.example.com/broadcast',
        currentMs,
        expiresAtMs: currentMs + 60_000
      })
      expect(
        (
          await publishToHub(hub, 'cold.broadcast', 'cold_bc_1', { ok: true }, currentMs)
        ).eventJobs.map((j) => j.subscriptionId)
      ).toEqual(['sub_cold_broadcast'])
    })

    it('createEventHub({ events }) runs matches and alarm() teardown in cold DO isolates', async () => {
      const clock = stubClock()
      const cipher = workersSecretCipher({ key: makeAesKey(92).base64 })
      const secret = makeSecret(92).bytes
      const unsubCalls: Array<any> = []

      const ColdOrderEvent = defineEvent({
        name: 'cold.hub.order',
        inputSchema: z.object({ orderId: z.string() }),
        payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
        matches: ({ args, event }) => args.orderId === event.data.orderId,
        delivery: {
          webhook: {
            maxTtlMs: 30_000,
            onUnsubscribe: (input) => {
              unsubCalls.push(input)
            }
          }
        }
      })
      const ColdGuardedEvent = defineEvent({
        name: 'cold.hub.guarded',
        payloadSchema: z.object({ important: z.boolean() }),
        matches: ({ event }) => event.data.important === true,
        delivery: { webhook: true }
      })

      const CustomHub = createEventHub({ events: [ColdOrderEvent, ColdGuardedEvent] })
      const hub = new SqliteHubNamespace((state) => new CustomHub(state, undefined))

      await seedHubSubscription(hub, cipher, secret, {
        subscriptionId: 'sub_cold_hub_1',
        event: 'cold.hub.order',
        serverName: 'cold-hub-srv',
        canonicalArgs: '{"orderId":"ord-42"}',
        url: 'https://cold-hub.example.com/hook',
        currentMs: clock.now(),
        expiresAtMs: clock.now() + 10_000
      })
      hub.restartAll()

      expect(
        (
          await publishToHub(
            hub,
            'cold.hub.order',
            'e_wrong',
            { orderId: 'ord-99', status: 'paid' },
            clock.now()
          )
        ).eventJobs
      ).toEqual([])
      const matched = await publishToHub(
        hub,
        'cold.hub.order',
        'e_match',
        { orderId: 'ord-42', status: 'paid' },
        clock.now()
      )
      expect(matched.eventJobs.map((j) => [j.subscriptionId, j.eventSeq])).toEqual([
        ['sub_cold_hub_1', matched.seq]
      ])

      await seedHubSubscription(hub, cipher, secret, {
        subscriptionId: 'sub_guarded_1',
        event: 'cold.hub.guarded',
        serverName: 'cold-hub-srv',
        canonicalArgs: '{}',
        url: 'https://cold-hub.example.com/guarded',
        currentMs: clock.now(),
        expiresAtMs: clock.now() + 60_000
      })
      expect(
        (await publishToHub(hub, 'cold.hub.guarded', 'g_skip', { important: false }, clock.now()))
          .eventJobs
      ).toEqual([])
      expect(
        (
          await publishToHub(hub, 'cold.hub.guarded', 'g_hit', { important: true }, clock.now())
        ).eventJobs.map((j) => j.subscriptionId)
      ).toEqual(['sub_guarded_1'])

      hub.restartAll()
      clock.advance(15_000)
      expect(await hub.triggerDueAlarms(clock.now())).toBe(1)
      expect(unsubCalls).toEqual([
        {
          subscriptionId: 'sub_cold_hub_1',
          event: 'cold.hub.order',
          args: { orderId: 'ord-42' },
          reason: 'expired'
        }
      ])
    })

    it('createEventsExtension inherits runtime.serverName, binds AAD, and works with handleRequest({ context })', async () => {
      const clock = stubClock()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(95)
      const secret95 = makeSecret(95)
      const verifierCipher = workersSecretCipher({ key: aesKey.base64 })
      const webhook = mockVerifiedWebhook()

      const unsubTrace: Array<any> = []
      let requireStepUp = false
      const stepUpAuthorize = () => {
        if (requireStepUp) {
          throw new Response('Step-up required', {
            status: 403,
            headers: { 'WWW-Authenticate': 'Bearer error="insufficient_scope"' }
          })
        }
        return true
      }
      const ExtEvent = defineEvent({
        name: 'ext.workers.inherit',
        inputSchema: z.object({ orderId: z.string() }),
        payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
        matches: ({ args, event }) => args.orderId === event.data.orderId,
        delivery: {
          poll: { authorize: stepUpAuthorize },
          webhook: {
            authorize: stepUpAuthorize,
            onUnsubscribe: (input, ctx) => {
              unsubTrace.push({
                event: input.event,
                args: input.args,
                reason: input.reason,
                hasCtx: ctx !== undefined
              })
            }
          }
        }
      })
      const hub = new SqliteHubNamespace(createWorkersHubFactory([ExtEvent]))

      const runtime = workersEventRuntime({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'inherited-workers-srv'
      })
      expect(runtime.serverName).toBe('inherited-workers-srv')

      const eventsExt = createEventsExtension({
        events: [ExtEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })
      const serve = (req: Request, user: string): Promise<Response> =>
        eventsExt.handleRequest(req, { context: createContext().set(kUser, user) }, (ext) =>
          createMcpHandler(
            () =>
              new McpServer(
                { name: 'inherited-workers-srv', version: '1.0.0' },
                { extensions: [ext] }
              ),
            { responseMode: 'auto' }
          ).fetch(req)
        )

      const subRes = await serve(
        modernRequest('events/subscribe', {
          name: 'ext.workers.inherit',
          arguments: { orderId: 'o-95' },
          delivery: {
            mode: 'webhook',
            url: 'https://ext-workers.example.com/hook',
            secret: secret95.header
          }
        }),
        'alice'
      )
      expect(subRes.status).toBe(200)
      const subId = ((await subRes.json()) as { result: { id: string } }).result.id

      const storedRow = hub.partitions
        .get('ext.workers.inherit')!
        .db.prepare(
          'SELECT server_name, sealed_secret_json FROM webhook_subscriptions WHERE subscription_id = ?'
        )
        .get(subId) as { server_name: string; sealed_secret_json: string }
      expect(storedRow.server_name).toBe('inherited-workers-srv')
      const sealed = JSON.parse(storedRow.sealed_secret_json)
      expect(
        Array.from(
          await verifierCipher.decrypt(sealed, {
            serverName: 'inherited-workers-srv',
            subscriptionId: subId
          })
        )
      ).toEqual(Array.from(secret95.bytes))
      await expect(
        verifierCipher.decrypt(sealed, { serverName: 'wrong-srv', subscriptionId: subId })
      ).rejects.toMatchObject({ name: 'OperationError' })

      await eventsExt.events.publish(ExtEvent, {
        eventId: 'ext_w_1',
        data: { orderId: 'o-95', status: 'paid' }
      })
      await eventsExt.events.publish(ExtEvent, {
        eventId: 'ext_w_other',
        data: { orderId: 'o-99', status: 'paid' }
      })
      await queue.drainDue(runtime)
      expect(webhook.deliveries.map((d) => d.json.eventId)).toEqual(['ext_w_1'])

      const unsubRes = await serve(
        modernRequest('events/unsubscribe', {
          name: 'ext.workers.inherit',
          arguments: { orderId: 'o-95' },
          delivery: { url: 'https://ext-workers.example.com/hook' }
        }),
        'alice'
      )
      expect(unsubRes.status).toBe(200)
      expect(unsubTrace).toEqual([
        {
          event: 'ext.workers.inherit',
          args: { orderId: 'o-95' },
          reason: 'unsubscribe',
          hasCtx: true
        }
      ])

      requireStepUp = true
      const stepUpRes = await serve(
        modernRequest('events/poll', {
          name: 'ext.workers.inherit',
          arguments: { orderId: 'o-95' },
          cursor: null
        }),
        'alice'
      )
      expect(stepUpRes.status).toBe(403)
      expect(stepUpRes.headers.get('www-authenticate')).toBe('Bearer error="insufficient_scope"')
    })

    it('keeps pointer-only Queue messages under 512 B for 200 KiB payloads and settles cleanly when event_journal row is evicted', async () => {
      const LargeEvent = defineEvent({
        name: 'large.payload',
        payloadSchema: z.object({ blob: z.string() }),
        delivery: { webhook: true }
      })
      const { baseHub, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'large-payload-srv',
        events: [LargeEvent],
        keySeed: 96,
        runtimeOptions: { serverName: 'large-payload-srv' }
      })
      const secret = makeSecret(96)
      const sub = await subscribeWebhook(
        server,
        'large.payload',
        'https://large.example.com/hook',
        secret.header
      )

      const blob = 'X'.repeat(200 * 1024)
      await server.events.publish(LargeEvent, {
        eventId: 'evt-200k',
        data: { blob },
        _meta: { source: 'large-test' }
      })
      expect(queue.pending).toHaveLength(1)
      const queueBody = queue.pending[0]!.body as Record<string, unknown>
      expect('occurrence' in queueBody).toBe(false)
      expect(new TextEncoder().encode(JSON.stringify(queueBody)).byteLength).toBeLessThan(512)

      await queue.drainDue(runtime)
      expect(queue.retries).toEqual([])
      const delivery = webhook!.deliveries[0]!
      expect(delivery.json).toMatchObject({
        eventId: 'evt-200k',
        name: 'large.payload',
        data: { blob },
        _meta: { source: 'large-test' }
      })
      expect(await verifySig(delivery, secret.bytes)).toBe(true)

      // Evicted event_journal row settles delivery, advances watermark, and acks without posting
      webhook!.deliveries.length = 0
      queue.ackedIds.length = 0
      await server.events.publish(LargeEvent, { eventId: 'ev-evicted', data: { blob: 'a' } })
      await server.events.publish(LargeEvent, { eventId: 'ev-live', data: { blob: 'b' } })
      const partition = baseHub.partitions.get('large.payload')!
      partition.db
        .prepare('DELETE FROM event_journal WHERE event_name = ? AND event_seq = 2')
        .run('large.payload')

      await queue.deliverIndex(runtime, 0)
      expect(webhook!.deliveries).toEqual([])
      expect(queue.ackedIds).toHaveLength(1)
      expect(
        Number(
          (
            partition.db
              .prepare('SELECT watermark_seq FROM webhook_subscriptions WHERE subscription_id = ?')
              .get(sub.result.id) as { watermark_seq: number }
          ).watermark_seq
        )
      ).toBe(2)

      await queue.drainDue(runtime)
      expect(webhook!.deliveries.map((d) => d.json.eventId)).toEqual(['ev-live'])
      expect(partition.db.prepare('SELECT * FROM webhook_deliveries').all()).toEqual([])
    })

    it('processes handleQueueBatch with bounded concurrency (5) so slow receivers do not block fast ones', async () => {
      let releaseSlow!: () => void
      const slowGate = new Promise<void>((r) => {
        releaseSlow = r
      })
      let fastDoneResolve!: () => void
      const fastDone = new Promise<void>((r) => {
        fastDoneResolve = r
      })
      let slowStartedResolve!: () => void
      const slowStarted = new Promise<void>((r) => {
        slowStartedResolve = r
      })
      const completedOrder: Array<string> = []
      const batchGates: Array<() => void> = []
      let inFlight = 0
      let maxInFlight = 0

      const ConcurrentEvent = defineEvent({
        name: 'concurrent.batch',
        payloadSchema: z.object({ tag: z.string() }),
        delivery: { webhook: true }
      })
      const { queue, runtime, server } = createWorkersFixture({
        name: 'concurrent-srv',
        events: [ConcurrentEvent],
        keySeed: 98,
        runtimeOptions: { serverName: 'concurrent-srv' },
        onDelivery: async ({ json }) => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          try {
            if (json.eventId === 'slow-1') {
              slowStartedResolve()
              await slowGate
              completedOrder.push('slow-1')
            } else if (json.eventId === 'fast-2') {
              completedOrder.push('fast-2')
              fastDoneResolve()
            } else {
              await new Promise<void>((r) => {
                batchGates.push(r)
              })
              completedOrder.push(json.eventId)
            }
            return new Response('ok', { status: 200 })
          } finally {
            inFlight -= 1
          }
        }
      })

      await subscribeWebhook(
        server,
        'concurrent.batch',
        'https://concurrent.example.com/hook',
        makeSecret(98).header
      )
      await server.events.publish(ConcurrentEvent, { eventId: 'slow-1', data: { tag: 'slow' } })
      await server.events.publish(ConcurrentEvent, { eventId: 'fast-2', data: { tag: 'fast' } })
      const firstBatch = queue.drainDue(runtime)
      await Promise.all([slowStarted, fastDone])
      expect(completedOrder).toEqual(['fast-2'])
      releaseSlow()
      await firstBatch
      expect(completedOrder).toEqual(['fast-2', 'slow-1'])

      completedOrder.length = 0
      maxInFlight = 0
      for (let i = 1; i <= 8; i += 1) {
        await server.events.publish(ConcurrentEvent, {
          eventId: `cap-${i}`,
          data: { tag: `c${i}` }
        })
      }
      const capBatch = queue.drainDue(runtime)
      while (batchGates.length < 5) {
        await new Promise((r) => {
          setTimeout(r, 1)
        })
      }
      await new Promise((r) => {
        setTimeout(r, 5)
      })
      expect(maxInFlight).toBe(5)
      expect(batchGates).toHaveLength(5)

      while (completedOrder.length < 8) {
        while (batchGates.length > 0) {
          batchGates.shift()!()
        }
        await new Promise((r) => {
          setTimeout(r, 1)
        })
      }
      await capBatch
      expect(maxInFlight).toBe(5)
      expect(completedOrder).toHaveLength(8)
    })

    it('supports hybrid events ({ poll: fn, webhook }) with workersEventRuntime and createEventHub', async () => {
      const pollCalls: Array<{ readonly accountId: string; readonly cursor: string | null }> = []
      const subscribeTrace: Array<any> = []
      const unsubscribeTrace: Array<any> = []

      const HybridEvent = defineEvent({
        name: 'hybrid.workers.order',
        inputSchema: z.object({ accountId: z.string() }),
        payloadSchema: z.object({ accountId: z.string(), status: z.string() }),
        matches: ({ args, event }) => args.accountId === event.data.accountId,
        delivery: {
          poll: async ({ args, cursor }) => {
            pollCalls.push({ accountId: args.accountId, cursor })
            return {
              events: [
                {
                  eventId: `polled_${pollCalls.length}`,
                  data: { accountId: args.accountId, status: 'live-snapshot' }
                }
              ],
              cursor: `poll_cursor_${pollCalls.length}`
            }
          },
          webhook: {
            maxTtlMs: 60_000,
            onSubscribe: (i) => {
              subscribeTrace.push({
                subscriptionId: i.subscriptionId,
                args: i.args,
                isRefresh: i.isRefresh
              })
            },
            onUnsubscribe: (i, ctx) => {
              unsubscribeTrace.push({
                subscriptionId: i.subscriptionId,
                event: i.event,
                args: i.args,
                reason: i.reason,
                hasCtx: ctx !== undefined
              })
            }
          }
        }
      })

      const CustomHub = createEventHub({ events: [HybridEvent] })
      const { baseHub, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'hybrid-workers-srv',
        events: [HybridEvent],
        keySeed: 99,
        hubFactory: (state) => new CustomHub(state, undefined),
        runtimeOptions: { serverName: 'hybrid-workers-srv' }
      })
      const hubGetSpy = vi.spyOn(baseHub, 'get')

      // 1. events/poll invokes poll: fn directly without touching DO SQLite
      const firstPoll = await rpc(
        server,
        'events/poll',
        { name: 'hybrid.workers.order', arguments: { accountId: 'acct-1' }, cursor: null },
        'alice'
      )
      expect(firstPoll.result.events).toMatchObject([
        { eventId: 'polled_1', data: { accountId: 'acct-1', status: 'live-snapshot' } }
      ])
      expect(firstPoll.result.cursor).toBe('poll_cursor_1')
      expect(hubGetSpy).not.toHaveBeenCalled()
      expect(baseHub.partitions.size).toBe(0)

      // 2. events/subscribe + publish after cold DO restart delivers matching event via pointer-only Queue
      const subBody = await subscribeWebhook(
        server,
        'hybrid.workers.order',
        'https://hybrid.example.com/hook',
        makeSecret(99).header,
        { arguments: { accountId: 'acct-1' } }
      )
      expect(subscribeTrace).toEqual([
        { subscriptionId: subBody.result.id, args: { accountId: 'acct-1' }, isRefresh: false }
      ])

      baseHub.restartAll()
      await server.events.publish(HybridEvent, {
        eventId: 'pub_other',
        data: { accountId: 'acct-2', status: 'shipped' }
      })
      await server.events.publish(HybridEvent, {
        eventId: 'pub_match',
        data: { accountId: 'acct-1', status: 'paid' }
      })

      expect(queue.pending).toHaveLength(1)
      expect(queue.pending[0]!.body).toMatchObject({
        kind: 'event',
        event: 'hybrid.workers.order',
        subscriptionId: subBody.result.id,
        eventSeq: 2
      })
      const queuedBody = queue.pending[0]!.body as Record<string, unknown>
      expect('occurrence' in queuedBody).toBe(false)
      expect('sealedSecret' in queuedBody).toBe(false)
      expect('url' in queuedBody).toBe(false)

      await queue.drainDue(runtime)
      expect(
        webhook!.deliveries.map((d) => ({ eventId: d.json.eventId, data: d.json.data }))
      ).toEqual([{ eventId: 'pub_match', data: { accountId: 'acct-1', status: 'paid' } }])

      // 3. Subsequent events/poll still bypasses DO SQLite
      hubGetSpy.mockClear()
      const secondPoll = await rpc(
        server,
        'events/poll',
        {
          name: 'hybrid.workers.order',
          arguments: { accountId: 'acct-1' },
          cursor: 'poll_cursor_1'
        },
        'alice'
      )
      expect(secondPoll.result.events.map((e: any) => e.eventId)).toEqual(['polled_2'])
      expect(secondPoll.result.cursor).toBe('poll_cursor_2')
      expect(pollCalls).toEqual([
        { accountId: 'acct-1', cursor: null },
        { accountId: 'acct-1', cursor: 'poll_cursor_1' }
      ])
      expect(hubGetSpy).not.toHaveBeenCalled()

      // 4. events/unsubscribe invokes onUnsubscribe with live HandleContext
      await unsubscribeWebhook(server, 'hybrid.workers.order', 'https://hybrid.example.com/hook', {
        arguments: { accountId: 'acct-1' }
      })
      expect(unsubscribeTrace).toEqual([
        {
          subscriptionId: subBody.result.id,
          event: 'hybrid.workers.order',
          args: { accountId: 'acct-1' },
          reason: 'unsubscribe',
          hasCtx: true
        }
      ])
    })

    it('supports lazy workersEventRuntime(() => ({ ... })) factory wiring with bindEvents before first resolution', async () => {
      const clock = stubClock()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(101)
      const secret = makeSecret(101)
      const webhook = mockVerifiedWebhook()
      const unsubCalls: Array<any> = []
      let factoryCalls = 0
      let envReady = false

      const LazyOrderEvent = defineEvent({
        name: 'lazy.order.updated',
        inputSchema: z.object({ orderId: z.string() }),
        payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
        matches: ({ args, event }) => args.orderId === event.data.orderId,
        delivery: {
          poll: true,
          webhook: {
            maxTtlMs: 30_000,
            onUnsubscribe: (input) => {
              unsubCalls.push(input)
            }
          }
        }
      })
      const hub = new SqliteHubNamespace(createWorkersHubFactory([LazyOrderEvent]))

      // Module top-level construction MUST NOT invoke the factory or touch env
      const lazyRuntime = workersEventRuntime(() => {
        factoryCalls += 1
        if (!envReady) {
          throw new Error('env accessed eagerly at module top-level!')
        }
        return {
          hub,
          queue,
          secretKey: aesKey.base64,
          strictlyPublicFetch: true,
          serverName: 'lazy-orders-srv'
        }
      })

      const server = createServer({
        name: 'lazy-orders-srv',
        version: '1.0.0',
        events: [LazyOrderEvent],
        eventRuntime: lazyRuntime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      expect(factoryCalls).toBe(0)
      expect(lazyRuntime.serverName).toBeUndefined()

      // First request resolves the factory lazily and syncs boundEvents hooks before hub calls
      envReady = true
      const sub = await subscribeWebhook(
        server,
        'lazy.order.updated',
        'https://lazy.example.com/hook',
        secret.header,
        {
          arguments: { orderId: 'o-lazy' },
          ttlMs: 5000,
          user: 'alice'
        }
      )
      expect(sub.result.id).toMatch(/^sub_/)
      expect(factoryCalls).toBeGreaterThanOrEqual(1)
      expect(lazyRuntime.serverName).toBe('lazy-orders-srv')

      // Bound matches predicate works even after DO restart (synced on resolution)
      hub.restartAll()
      const callsBeforePublish = factoryCalls
      await server.events.publish(LazyOrderEvent, {
        eventId: 'lazy-skip',
        data: { orderId: 'o-other', status: 'paid' }
      })
      await server.events.publish(LazyOrderEvent, {
        eventId: 'lazy-hit',
        data: { orderId: 'o-lazy', status: 'paid' }
      })
      expect(factoryCalls).toBeGreaterThan(callsBeforePublish)
      await queue.drainDue(lazyRuntime)
      expect(webhook.deliveries.map((d) => d.json.eventId)).toEqual(['lazy-hit'])
      expect(await verifySig(webhook.deliveries[0]!, secret.bytes)).toBe(true)

      // Bound onUnsubscribe hook works on DO alarm expiry
      clock.advance(6000)
      await hub.triggerDueAlarms(clock.now())
      expect(unsubCalls).toEqual([
        {
          subscriptionId: sub.result.id,
          event: 'lazy.order.updated',
          args: { orderId: 'o-lazy' },
          reason: 'expired'
        }
      ])

      // createEventsExtension without explicit serverName inherits lazy factory serverName cleanly
      let extFactoryCalls = 0
      const extLazyRuntime = workersEventRuntime(() => {
        extFactoryCalls += 1
        return {
          hub,
          queue,
          secretKey: aesKey.base64,
          strictlyPublicFetch: true,
          serverName: 'lazy-ext-srv'
        }
      })
      const ext = createEventsExtension({
        events: [LazyOrderEvent],
        eventRuntime: extLazyRuntime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })
      expect(extFactoryCalls).toBe(0)
      const extRes = await ext.handleRequest(
        modernRequest('events/subscribe', {
          name: 'lazy.order.updated',
          arguments: { orderId: 'o-ext' },
          delivery: { mode: 'webhook', url: 'https://lazy.example.com/ext', secret: secret.header }
        }),
        { context: createContext().set(kUser, 'bob') },
        (serverExt) =>
          createMcpHandler(
            () =>
              new McpServer(
                { name: 'lazy-ext-srv', version: '1.0.0' },
                { extensions: [serverExt] }
              ),
            {
              responseMode: 'auto'
            }
          ).fetch(
            modernRequest('events/subscribe', {
              name: 'lazy.order.updated',
              arguments: { orderId: 'o-ext' },
              delivery: {
                mode: 'webhook',
                url: 'https://lazy.example.com/ext',
                secret: secret.header
              }
            })
          )
      )
      expect(extRes.status).toBe(200)
      expect(extFactoryCalls).toBeGreaterThanOrEqual(1)

      // Lazy serverName mismatch throws on first resolution
      const mismatchRuntime = workersEventRuntime(() => ({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'factory-name'
      }))
      const mismatchServer = createServer({
        name: 'server-name',
        version: '1.0.0',
        events: [LazyOrderEvent],
        eventRuntime: mismatchRuntime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })
      await expect(
        mismatchServer.events.publish(LazyOrderEvent, {
          eventId: 'bad',
          data: { orderId: '1', status: 'x' }
        })
      ).rejects.toThrow(/serverName mismatch/i)

      // Lazy poll-only factory rejects events/subscribe with Unsupported and queue() with configuration error
      const pollOnlyLazy = workersEventRuntime(() => ({ hub }))
      const pollOnlyServer = createServer({
        name: 'poll-only-lazy',
        version: '1.0.0',
        events: [LazyOrderEvent],
        eventRuntime: pollOnlyLazy,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })
      const unsupportedSub = await subscribeWebhook(
        pollOnlyServer,
        'lazy.order.updated',
        'https://lazy.example.com/nope',
        secret.header,
        {
          arguments: { orderId: 'o-1' },
          user: 'alice'
        }
      )
      expect(unsupportedSub.error.code).toBe(EventErrorCode.Unsupported)
      await expect(pollOnlyLazy.queue({ messages: [] })).rejects.toThrow(
        /requires webhook delivery/i
      )
    })

    it('invokes onDelivery observer for delivered, retry, and failed outcomes across event/gap/terminated and isolates observer errors', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const observed: Array<WebhookDeliveryInfo> = []
      let throwMode: 'none' | 'sync' | 'async' = 'none'
      const scriptedResponses: Array<Response> = []

      const ObsEvent = defineEvent({
        name: 'obs.event',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })

      const { clock, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'obs-srv',
        events: [ObsEvent],
        keySeed: 102,
        runtimeOptions: {
          serverName: 'obs-srv',
          maxJournalSize: 2,
          maxRetryAttempts: 2,
          onDelivery: (info) => {
            observed.push(info)
            if (throwMode === 'sync') {
              throw new Error('sync observer boom')
            }
            if (throwMode === 'async') {
              return Promise.reject(new Error('async observer boom'))
            }
          }
        },
        onDelivery: () => scriptedResponses.shift() ?? new Response('ok', { status: 200 })
      })

      const sub = await subscribeWebhook(
        server,
        'obs.event',
        'https://obs.example.com/hook',
        makeSecret(102).header,
        {
          user: 'alice',
          ttlMs: 4 * 60 * 60 * 1000
        }
      )
      const subId = sub.result.id as string

      // 1. Delivered with sync throwing observer -> delivery still acks cleanly and receives HTTP status 200
      throwMode = 'sync'
      await server.events.publish(ObsEvent, { eventId: 'obs-ok', data: { n: 1 } })
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)
      expect(observed.at(-1)).toMatchObject({
        kind: 'event',
        event: 'obs.event',
        subscriptionId: subId,
        attempt: 1,
        outcome: 'delivered',
        status: 200
      })

      // 2. Retry (503) then retry exhaustion (503) with async throwing observer
      throwMode = 'async'
      scriptedResponses.push(
        new Response('busy', { status: 503 }),
        new Response('still busy', { status: 503 })
      )
      await server.events.publish(ObsEvent, { eventId: 'obs-503', data: { n: 2 } })
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(1)
      expect(observed.at(-1)).toMatchObject({
        kind: 'event',
        event: 'obs.event',
        subscriptionId: subId,
        attempt: 1,
        outcome: 'retry',
        reason: 'http_5xx',
        status: 503
      })

      clock.advance(2000)
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)
      expect(observed.at(-1)).toMatchObject({ kind: 'gap', outcome: 'delivered' })
      expect(observed.at(-2)).toMatchObject({
        kind: 'event',
        event: 'obs.event',
        subscriptionId: subId,
        attempt: 2,
        outcome: 'failed',
        reason: 'http_5xx',
        status: 503
      })

      // 3. Non-retryable 410 reports failed immediately with status: 410
      throwMode = 'none'
      scriptedResponses.push(new Response('gone', { status: 410 }))
      await server.events.publish(ObsEvent, { eventId: 'obs-410', data: { n: 3 } })
      await queue.drainDue(runtime)
      expect(observed.at(-1)).toMatchObject({ kind: 'gap', outcome: 'delivered' })
      expect(observed.at(-2)).toMatchObject({
        kind: 'event',
        event: 'obs.event',
        subscriptionId: subId,
        attempt: 1,
        outcome: 'failed',
        reason: 'http_4xx',
        status: 410
      })

      // 4. Gap envelope delivery observed with status: 200
      observed.length = 0
      await server.events.publish(ObsEvent, { eventId: 'obs-gap-1', data: { n: 11 } })
      clock.advance(60 * 60 * 1000 + 1000)
      await server.events.publish(ObsEvent, { eventId: 'obs-gap-2', data: { n: 12 } })
      await server.events.publish(ObsEvent, { eventId: 'obs-gap-3', data: { n: 13 } })
      await queue.drainDue(runtime)
      expect(
        observed.some(
          (item) => item.kind === 'gap' && item.outcome === 'delivered' && item.status === 200
        )
      ).toBe(true)

      // 5. Terminated envelope delivery observed with status: 200
      await server.events.revoke({ principal: 'alice', reason: 'done' })
      await queue.drainDue(runtime)
      expect(
        observed.some(
          (item) =>
            item.kind === 'terminated' && item.outcome === 'delivered' && item.status === 200
        )
      ).toBe(true)
      expect(webhook!.deliveries.some((d) => d.json.type === 'terminated')).toBe(true)
    })

    it('fences 3-phase webhook subscribe so concurrent unsubscribe mid-verification or mid-beforeActivate never resurrects the subscription', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(103)
      const secret = makeSecret(103)

      let pauseVerification: (() => void) | undefined
      let verificationStarted: (() => void) | undefined
      let holdVerification = false

      interceptWebhook(async (request) => {
        const json = JSON.parse(await request.text())
        if (json.type === 'verification') {
          if (holdVerification) {
            verificationStarted?.()
            await new Promise<void>((resolve) => {
              pauseVerification = resolve
            })
          }
          return Response.json({ challenge: json.challenge })
        }
        return new Response('ok', { status: 200 })
      })

      let holdBeforeActivate = false
      let beforeActivateStarted: (() => void) | undefined
      let pauseBeforeActivate: (() => void) | undefined
      const subscribedIds: Array<string> = []
      const rolledBackIds: Array<string> = []

      const FencedEvent = defineEvent({
        name: 'fenced.sub',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: {
          webhook: {
            onSubscribe: async ({ subscriptionId }) => {
              subscribedIds.push(subscriptionId)
              if (holdBeforeActivate) {
                beforeActivateStarted?.()
                await new Promise<void>((resolve) => {
                  pauseBeforeActivate = resolve
                })
              }
            },
            onUnsubscribe: ({ subscriptionId }) => {
              rolledBackIds.push(subscriptionId)
            }
          }
        }
      })

      const runtime = workersEventRuntime({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'fenced-srv'
      })
      const server = createServer({
        name: 'fenced-srv',
        version: '1.0.0',
        events: [FencedEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      // Case 1: unsubscribe arrives mid-verification (no active row yet, deletes pending_subscribes)
      holdVerification = true
      const verifyEntered = new Promise<void>((resolve) => {
        verificationStarted = resolve
      })
      const sub1Promise = subscribeWebhook(
        server,
        'fenced.sub',
        'https://fenced.example.com/v',
        secret.header,
        { user: 'alice' }
      )
      await verifyEntered

      const unsubMidVerify = await unsubscribeWebhook(
        server,
        'fenced.sub',
        'https://fenced.example.com/v',
        { user: 'alice' }
      )
      expect(unsubMidVerify.error.code).toBe(EventErrorCode.NotFound)

      holdVerification = false
      pauseVerification!()
      const sub1Res = await sub1Promise
      expect(sub1Res.error).toBeDefined()
      expect(subscribedIds).toHaveLength(1)
      expect(rolledBackIds).toEqual([subscribedIds[0]])
      expect(
        await runtime.hasActiveSubscription!({
          subscriptionId: subscribedIds[0]!,
          principal: 'alice',
          event: 'fenced.sub'
        })
      ).toBe(false)

      // Case 2: unsubscribe arrives mid-beforeActivate (onSubscribe) on a fresh subscribe
      subscribedIds.length = 0
      rolledBackIds.length = 0
      holdBeforeActivate = true
      const beforeActEntered = new Promise<void>((resolve) => {
        beforeActivateStarted = resolve
      })
      const sub2Promise = subscribeWebhook(
        server,
        'fenced.sub',
        'https://fenced.example.com/v',
        secret.header,
        { user: 'alice' }
      )
      await beforeActEntered

      const unsubMidActivate = await unsubscribeWebhook(
        server,
        'fenced.sub',
        'https://fenced.example.com/v',
        { user: 'alice' }
      )
      expect(unsubMidActivate.error.code).toBe(EventErrorCode.NotFound)

      holdBeforeActivate = false
      pauseBeforeActivate!()
      const sub2Res = await sub2Promise
      expect(sub2Res.error).toBeDefined()
      expect(subscribedIds).toHaveLength(1)
      expect(rolledBackIds).toEqual([subscribedIds[0]])
      expect(
        await runtime.hasActiveSubscription!({
          subscriptionId: subscribedIds[0]!,
          principal: 'alice',
          event: 'fenced.sub'
        })
      ).toBe(false)

      // Case 3: concurrent newer subscribe supersedes older in-flight subscribe without clobbering newer secret
      subscribedIds.length = 0
      rolledBackIds.length = 0
      holdBeforeActivate = true
      const raceEntered = new Promise<void>((resolve) => {
        beforeActivateStarted = resolve
      })
      const olderPromise = subscribeWebhook(
        server,
        'fenced.sub',
        'https://fenced.example.com/race',
        makeSecret(104).header,
        { user: 'bob' }
      )
      await raceEntered

      holdBeforeActivate = false
      const newerSecret = makeSecret(105)
      const newerRes = await subscribeWebhook(
        server,
        'fenced.sub',
        'https://fenced.example.com/race',
        newerSecret.header,
        { user: 'bob' }
      )
      expect(newerRes.result.id).toMatch(/^sub_/)

      pauseBeforeActivate!()
      const olderRes = await olderPromise
      expect(olderRes.error).toBeDefined()
      expect(rolledBackIds).toEqual([])
      expect(
        await runtime.hasActiveSubscription!({
          subscriptionId: newerRes.result.id,
          principal: 'bob',
          event: 'fenced.sub'
        })
      ).toBe(true)

      // Verify the active subscription retained the newer secret (not clobbered by older subscribe)
      const row = hub.partitions
        .get('fenced.sub')!
        .db.prepare(
          'SELECT sealed_secret_json FROM webhook_subscriptions WHERE subscription_id = ?'
        )
        .get(newerRes.result.id) as { sealed_secret_json: string }
      const verifierCipher = workersSecretCipher({ key: aesKey.base64 })
      const decrypted = await verifierCipher.decrypt(JSON.parse(row.sealed_secret_json), {
        serverName: 'fenced-srv',
        subscriptionId: newerRes.result.id
      })
      expect(Array.from(decrypted)).toEqual(Array.from(newerSecret.bytes))
    })

    it('applies 429 floor, bounded Retry-After, and ±20% jitter in queue() retries', async () => {
      const scriptedResponses: Array<Response> = []
      const RateLimitedEvent = defineEvent({
        name: 'rate.limited',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })
      const { clock, queue, runtime, server } = createWorkersFixture({
        name: 'rate-limit-srv',
        events: [RateLimitedEvent],
        keySeed: 106,
        runtimeOptions: { serverName: 'rate-limit-srv', maxRetryAttempts: 5 },
        onDelivery: () => scriptedResponses.shift() ?? new Response('ok', { status: 200 })
      })

      await subscribeWebhook(
        server,
        'rate.limited',
        'https://rl.example.com/hook',
        makeSecret(106).header,
        { user: 'alice' }
      )

      const randomSpy = vi.spyOn(Math, 'random')

      // 1. 429 without Retry-After -> 60s post-jitter minimum floor preserved even at random=0 (-20%) => 60s
      randomSpy.mockReturnValue(0)
      scriptedResponses.push(new Response('slow down', { status: 429 }))
      await server.events.publish(RateLimitedEvent, { eventId: 'rl-1', data: { n: 1 } })
      await queue.drainDue(runtime)
      expect(queue.retries.at(-1)!.delaySeconds).toBe(60)

      // 2. Next attempt: 429 without Retry-After at random=1 (+20%) => 72s
      randomSpy.mockReturnValue(1)
      scriptedResponses.push(new Response('slow down', { status: 429 }))
      clock.advance(60_000)
      await queue.drainDue(runtime)
      expect(queue.retries.at(-1)!.delaySeconds).toBe(72)

      // 3. Next attempt: 429 with Retry-After: 90 (within [60s, 120s]); at random=1 (+20%) => 108s
      randomSpy.mockReturnValue(1)
      scriptedResponses.push(
        new Response('slow down', { status: 429, headers: { 'retry-after': '90' } })
      )
      clock.advance(72_000)
      await queue.drainDue(runtime)
      expect(queue.retries.at(-1)!.delaySeconds).toBe(108)

      // 4. Next attempt: 429 with huge Retry-After: 99999 -> clamped to computedBase * 2 = 120s; at random=0.5 (0% jitter) => 120s
      randomSpy.mockReturnValue(0.5)
      scriptedResponses.push(
        new Response('slow down', { status: 429, headers: { 'retry-after': '99999' } })
      )
      clock.advance(108_000)
      await queue.drainDue(runtime)
      expect(queue.retries.at(-1)!.delaySeconds).toBe(120)

      // 5. Final delivery succeeds
      scriptedResponses.push(new Response('ok', { status: 200 }))
      clock.advance(120_000)
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)
    })

    it('renews an unclaimed subscription lease without changing its ID after denial', async () => {
      let allow = false
      let reused: unknown
      const event = defineEvent({
        name: 'lease.fresh',
        payloadSchema: z.object({}),
        delivery: {
          webhook: {
            authorize: () => {
              if (!allow) {
                return false as const
              }
              reused = lease()
              clock.advance(200)
              return true as const
            }
          }
        }
      })
      const { server, clock, baseHub } = createWorkersFixture({
        name: 'lease-fresh',
        events: [event]
      })
      const subscribe = () =>
        subscribeWebhook(
          server,
          event.name,
          'https://receiver.example.com/fresh',
          makeSecret(11).header
        )
      expect((await subscribe()).error.code).toBe(EventErrorCode.Forbidden)
      const lease = () =>
        baseHub.partitions
          .get(event.name)
          ?.db.prepare('SELECT operation_id FROM pending_subscribes')
          .get()
      const first = lease()
      expect(first).toBeDefined()
      clock.advance(59_900)
      allow = true
      const result = await subscribe()
      expect(reused).toEqual(first)
      expect(result.result?.id).toMatch(/^sub_/)
    })

    it('does not extend a claimed activation when a concurrent request is denied', async () => {
      let allow = true
      let entered!: () => void
      let resume!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      const event = defineEvent({
        name: 'lease.claimed',
        payloadSchema: z.object({}),
        delivery: {
          webhook: {
            authorize: () => allow,
            onSubscribe: async () => {
              entered()
              await gate
            }
          }
        }
      })
      const { server, clock } = createWorkersFixture({ name: 'lease-claimed', events: [event] })
      const subscribe = () =>
        subscribeWebhook(
          server,
          event.name,
          'https://receiver.example.com/claimed',
          makeSecret(12).header
        )
      const initial = subscribe()
      await started
      clock.advance(59_900)
      allow = false
      const denied = await subscribe()
      clock.advance(200)
      resume()
      expect(denied.error.code).toBe(EventErrorCode.Forbidden)
      expect((await initial).error?.code).toBe(ProtocolErrorCode.InternalError)
    })

    it('reuses the same gap ID if batch enqueue fails after event settlement', async () => {
      const event = defineEvent({
        name: 'enqueue.gap',
        payloadSchema: z.object({}),
        delivery: { webhook: true }
      })
      const { server, queue, runtime, webhook } = createWorkersFixture({
        name: 'gap-fallback',
        events: [event],
        runtimeOptions: { maxRetryAttempts: 1 },
        onDelivery: ({ json }) => new Response(null, { status: json.type === 'gap' ? 200 : 503 })
      })
      const url = 'https://receiver.example.com/enqueue'
      const secret = makeSecret(23)
      await subscribeWebhook(server, event.name, url, secret.header)
      await server.events.publish(event, { eventId: 'dropped', data: {} })
      const batch = vi
        .spyOn(queue, 'sendBatch')
        .mockRejectedValueOnce(new Error('temporary enqueue failure'))
      await queue.deliverIndex(runtime, 0)
      const attempted = Array.from(batch.mock.calls[0]?.[0] ?? [])[0]?.body
      expect(attempted).toMatchObject({ kind: 'gap' })
      expect(queue.pending.map((m) => m.body)).toEqual([attempted])
      await queue.drainDue(runtime)
      const gap = webhook?.deliveries.find((d) => d.json.type === 'gap')
      if (!gap) {
        throw new Error('Missing recovered gap')
      }
      expect(await verifySig(gap, secret.bytes)).toBe(true)
      expect(
        (await subscribeWebhook(server, event.name, url, secret.header)).result.truncated
      ).toBe(true)
    })

    it('surfaces a sustained gap queue outage and keeps the refresh truncation flag', async () => {
      const event = defineEvent({
        name: 'enqueue.outage',
        payloadSchema: z.object({}),
        delivery: { webhook: true }
      })
      const { server, queue, runtime } = createWorkersFixture({
        name: 'gap-outage',
        events: [event],
        runtimeOptions: { maxRetryAttempts: 1 },
        onDelivery: () => new Response(null, { status: 503 })
      })
      const url = 'https://receiver.example.com/outage'
      const secret = makeSecret(24)
      await subscribeWebhook(server, event.name, url, secret.header)
      await server.events.publish(event, { eventId: 'lost', data: {} })
      vi.spyOn(queue, 'sendBatch').mockRejectedValue(new Error('batch unavailable'))
      const retry = vi.spyOn(queue, 'send').mockRejectedValue(new Error('queue unavailable'))
      await expect(queue.deliverIndex(runtime, 0)).rejects.toThrow('queue unavailable')
      expect(retry).toHaveBeenCalledTimes(1)
      expect(
        (await subscribeWebhook(server, event.name, url, secret.header)).result.truncated
      ).toBe(true)
    })

    it.each(['replace', 'refresh'])(
      'checks gap identity across %s even at the same timestamp',
      async (action) => {
        const event = defineEvent({
          name: 'queued.gap',
          payloadSchema: z.object({}),
          delivery: { webhook: true }
        })
        const { server, queue, runtime, webhook, baseHub } = createWorkersFixture({
          name: 'queued-gap',
          events: [event],
          onDelivery: ({ json }) => new Response(null, { status: json.type === 'gap' ? 200 : 410 })
        })
        const url = 'https://receiver.example.com/queued'
        await subscribeWebhook(server, event.name, url, makeSecret(21).header)
        await server.events.publish(event, { eventId: 'failed', data: {} })
        await queue.deliverIndex(runtime, 0)
        expect(queue.pending[0]?.body).toMatchObject({ kind: 'gap' })
        if (action === 'replace') {
          await unsubscribeWebhook(server, event.name, url)
        }
        const secret = makeSecret(22)
        await subscribeWebhook(server, event.name, url, secret.header)
        baseHub.restartAll()
        await queue.drainDue(runtime)
        const gap = webhook?.deliveries.find((d) => d.json.type === 'gap')
        expect(gap ? await verifySig(gap, secret.bytes) : undefined).toBe(
          action === 'refresh' ? true : undefined
        )
      }
    )

    it('ignores an old 410 after a replacement subscription replays the same occurrence', async () => {
      let entered!: () => void
      let resume!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      const paused = new Promise<void>((resolve) => {
        resume = resolve
      })
      const event = defineEvent({
        name: 'replacement.alert',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })
      const { server, queue, runtime, webhook } = createWorkersFixture({
        name: 'replacement',
        events: [event],
        onDelivery: async () => {
          entered()
          await paused
          return new Response(null, { status: 410 })
        }
      })
      const url = 'https://receiver.example.com/replay'
      const initial = await subscribeWebhook(server, event.name, url, makeSecret(12).header)
      await server.events.publish(event, { eventId: 'replay', data: { n: 1 } })
      const pending = queue.deliverIndex(runtime, 0)
      await started
      await unsubscribeWebhook(server, event.name, url)
      const next = makeSecret(13)
      const replacement = await subscribeWebhook(server, event.name, url, next.header, {
        cursor: initial.result.cursor
      })
      expect(replacement.result.id).toBe(initial.result.id)
      resume()
      await pending
      const refresh = await subscribeWebhook(server, event.name, url, next.header)
      expect(refresh.result.truncated).toBe(false)
      expect(refresh.result.cursor).toBe(initial.result.cursor)
      await queue.deliverIndex(runtime, 0)
      const replay = webhook?.deliveries[1]
      if (!replay) {
        throw new Error('Missing replay')
      }
      expect(replay.json.eventId).toBe('replay')
      expect(await verifySig(replay, next.bytes)).toBe(true)
    })

    it('runs teardown for committed partitions even when another hub fails to revoke', async () => {
      const revoked: Array<string> = []
      const events = ['one', 'two'].map((name) =>
        defineEvent({
          name,
          payloadSchema: z.object({}),
          delivery: {
            webhook: {
              onUnsubscribe: () => {
                revoked.push(name)
              }
            }
          }
        })
      )
      let failOnce = true
      const hub = wrapHub(
        new SqliteHubNamespace(createWorkersHubFactory(events)),
        async (path, next) => {
          if (path === '/revoke' && failOnce) {
            failOnce = false
            throw new Error('hub unavailable')
          }
          return next()
        }
      )
      const { server } = createWorkersFixture({ name: 'partitions', events, hub })
      for (const event of events) {
        await subscribeWebhook(
          server,
          event.name,
          'https://receiver.example.com/partitions',
          makeSecret(20).header
        )
      }
      await expect(server.events.revoke({ principal: 'alice' })).rejects.toThrow('hub unavailable')
      expect(revoked).toHaveLength(1)
      expect(await server.events.revoke({ principal: 'alice' })).toEqual({ revokedCount: 1 })
      expect(new Set(revoked)).toEqual(new Set(['one', 'two']))
    })

    it('runs teardown after committed revocation even if the termination queue fails', async () => {
      const reasons: Array<string> = []
      const event = defineEvent({
        name: 'revoked.alert',
        payloadSchema: z.object({ n: z.number() }),
        delivery: {
          webhook: {
            onUnsubscribe: ({ reason }) => {
              reasons.push(reason)
            }
          }
        }
      })
      const { server, queue } = createWorkersFixture({ name: 'teardown', events: [event] })
      await subscribeWebhook(
        server,
        event.name,
        'https://receiver.example.com/cleanup',
        makeSecret(15).header
      )
      vi.spyOn(queue, 'sendBatch').mockRejectedValueOnce(new Error('queue unavailable'))
      await expect(server.events.revoke({ principal: 'alice' })).rejects.toThrow(
        'queue unavailable'
      )
      expect(await server.events.revoke({ principal: 'alice' })).toEqual({ revokedCount: 0 })
      expect(reasons).toEqual(['revoked'])
    })

    it('sets had_dropped_event on retry exhaustion and permanent failure, reporting truncated: true on next refresh and clearing it', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const scriptedResponses: Array<Response> = []
      const DropEvent = defineEvent({
        name: 'drop.tracking',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })
      const { clock, queue, runtime, server } = createWorkersFixture({
        name: 'drop-srv',
        events: [DropEvent],
        keySeed: 107,
        runtimeOptions: { serverName: 'drop-srv', maxRetryAttempts: 2 },
        onDelivery: () => scriptedResponses.shift() ?? new Response('ok', { status: 200 })
      })

      const secret = makeSecret(107)
      const url = 'https://drop.example.com/hook'
      await subscribeWebhook(server, 'drop.tracking', url, secret.header, { user: 'alice' })

      // 1. Intermediate 503 (not yet exhausted) does NOT set truncated on refresh
      scriptedResponses.push(
        new Response('err', { status: 503 }),
        new Response('err', { status: 503 })
      )
      await server.events.publish(DropEvent, { eventId: 'drop-exhaust', data: { n: 1 } })
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(1)

      const midRefresh = await subscribeWebhook(server, 'drop.tracking', url, secret.header, {
        user: 'alice'
      })
      expect(midRefresh.result.truncated).toBe(false)

      // 2. Exhaust retries -> sets had_dropped_event = 1
      clock.advance(2000)
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)

      // Next refresh returns truncated: true and clears had_dropped_event
      const afterExhaustRefresh = await subscribeWebhook(
        server,
        'drop.tracking',
        url,
        secret.header,
        { user: 'alice' }
      )
      expect(afterExhaustRefresh.result.truncated).toBe(true)

      // Subsequent refresh returns truncated: false
      const cleanRefresh = await subscribeWebhook(server, 'drop.tracking', url, secret.header, {
        user: 'alice'
      })
      expect(cleanRefresh.result.truncated).toBe(false)

      // 3. Permanent non-retryable 410 also sets had_dropped_event -> next refresh returns truncated: true and clears it
      scriptedResponses.push(new Response('gone', { status: 410 }))
      await server.events.publish(DropEvent, { eventId: 'drop-410', data: { n: 2 } })
      await queue.drainDue(runtime)

      const after410Refresh = await subscribeWebhook(server, 'drop.tracking', url, secret.header, {
        user: 'alice'
      })
      expect(after410Refresh.result.truncated).toBe(true)

      const after410Clean = await subscribeWebhook(server, 'drop.tracking', url, secret.header, {
        user: 'alice'
      })
      expect(after410Clean.result.truncated).toBe(false)
    })

    it('cancels in-flight subscribe when events.revoke({ principal }) arrives mid-verification', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(108)
      const secret = makeSecret(108)

      let verificationStarted!: () => void
      const verifyEntered = new Promise<void>((resolve) => {
        verificationStarted = resolve
      })
      let releaseVerification!: () => void

      interceptWebhook(async (request) => {
        const json = JSON.parse(await request.text())
        if (json.type === 'verification') {
          verificationStarted()
          await new Promise<void>((resolve) => {
            releaseVerification = resolve
          })
          return Response.json({ challenge: json.challenge })
        }
        return new Response('ok', { status: 200 })
      })

      const subscribedIds: Array<string> = []
      const unsubscribedIds: Array<string> = []
      const RevokeFenceEvent = defineEvent({
        name: 'revoke.fence',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: {
          webhook: {
            onSubscribe: ({ subscriptionId }) => {
              subscribedIds.push(subscriptionId)
            },
            onUnsubscribe: ({ subscriptionId }) => {
              unsubscribedIds.push(subscriptionId)
            }
          }
        }
      })

      const runtime = workersEventRuntime({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'revoke-fence-srv'
      })
      const server = createServer({
        name: 'revoke-fence-srv',
        version: '1.0.0',
        events: [RevokeFenceEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      const subPromise = subscribeWebhook(
        server,
        'revoke.fence',
        'https://revoke-fence.example.com/hook',
        secret.header,
        { user: 'alice' }
      )
      await verifyEntered

      // Revoking a different principal does NOT cancel alice's pending subscribe
      await server.events.revoke({ principal: 'bob', reason: 'Unrelated user' })
      const pendingBefore = hub.partitions
        .get('revoke.fence')!
        .db.prepare('SELECT principal FROM pending_subscribes')
        .all()
      expect(pendingBefore).toHaveLength(1)

      // Revoking alice deletes her pending_subscribes row and prevents activation
      await server.events.revoke({ principal: 'alice', reason: 'Account suspended' })
      const pendingAfter = hub.partitions
        .get('revoke.fence')!
        .db.prepare('SELECT principal FROM pending_subscribes')
        .all()
      expect(pendingAfter).toEqual([])

      releaseVerification()
      const subRes = await subPromise
      expect(subRes.error).toBeDefined()
      expect(subscribedIds).toHaveLength(1)
      expect(unsubscribedIds).toEqual([subscribedIds[0]])
      expect(
        await runtime.hasActiveSubscription!({
          subscriptionId: subscribedIds[0]!,
          principal: 'alice',
          event: 'revoke.fence'
        })
      ).toBe(false)
    })

    it('preserves winning subscription and skips onUnsubscribe when a concurrent fresh subscribe is superseded', async () => {
      const clock = stubClock()
      const RaceEvent = defineEvent({
        name: 'inline.race',
        inputSchema: z.object({ team: z.string() }),
        payloadSchema: z.object({ team: z.string() }),
        matches: ({ args, event }) => args.team === event.data.team,
        delivery: { webhook: true }
      })
      const hub = new SqliteHubNamespace(createWorkersHubFactory([RaceEvent]))
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(109)
      mockVerifiedWebhook()

      const runtime = workersEventRuntime({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'inline-race-srv'
      })

      let olderEntered!: () => void
      const olderGate = new Promise<void>((resolve) => {
        olderEntered = resolve
      })
      let releaseOlder!: () => void
      const rolledBackIds: Array<string> = []

      const olderPromise = runtime.subscribe!({
        subscriptionId: 'sub_inline_race',
        principal: 'alice',
        event: 'inline.race',
        canonicalArgs: JSON.stringify({ team: 'core' }),
        url: 'https://inline-race.example.com/hook',
        secret: makeSecret(109).bytes,
        cursor: null,
        expiresAtMs: clock.now() + 60_000,
        beforeActivate: async () => {
          olderEntered()
          await new Promise<void>((resolve) => {
            releaseOlder = resolve
          })
        },
        onUnsubscribe: ({ subscriptionId }) => {
          rolledBackIds.push(subscriptionId)
        }
      })

      await olderGate

      // Newer concurrent fresh subscribe wins
      const winner = await runtime.subscribe!({
        subscriptionId: 'sub_inline_race',
        principal: 'alice',
        event: 'inline.race',
        canonicalArgs: JSON.stringify({ team: 'core' }),
        url: 'https://inline-race.example.com/hook',
        secret: makeSecret(110).bytes,
        cursor: null,
        expiresAtMs: clock.now() + 60_000
      })
      expect(winner.id).toBe('sub_inline_race')

      // Older subscribe resumes, gets cancelled with stillActive: true, and does NOT invoke onUnsubscribe
      releaseOlder()
      await expect(olderPromise).rejects.toThrow(/cancelled or superseded/i)
      expect(rolledBackIds).toEqual([])
      expect(
        await runtime.hasActiveSubscription!({
          subscriptionId: 'sub_inline_race',
          principal: 'alice',
          event: 'inline.race'
        })
      ).toBe(true)

      // Publishing confirms the winning subscription still receives matching events via createEventHub({ events })
      queue.pending.length = 0
      await runtime.publish({
        occurrence: {
          eventId: 'skip',
          name: 'inline.race',
          timestamp: new Date(clock.now()).toISOString(),
          data: { team: 'other' }
        }
      })
      await runtime.publish({
        occurrence: {
          eventId: 'hit',
          name: 'inline.race',
          timestamp: new Date(clock.now()).toISOString(),
          data: { team: 'core' }
        }
      })
      expect(queue.pending).toHaveLength(1)
      expect(queue.pending[0]!.body).toMatchObject({
        kind: 'event',
        subscriptionId: 'sub_inline_race',
        eventSeq: 2
      })
    })

    it('fences /rollback-subscribe on operationId so a stale rollback never deletes a newer active subscription', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const aesKey = makeAesKey(111)
      const cipher = workersSecretCipher({ key: aesKey.base64 })
      const secret = makeSecret(111).bytes

      await seedHubSubscription(hub, cipher, secret, {
        subscriptionId: 'sub_rb_fence',
        event: 'rollback.fence',
        serverName: 'rb-srv',
        canonicalArgs: '{}',
        url: 'https://rb.example.com/hook',
        currentMs: clock.now(),
        expiresAtMs: clock.now() + 60_000
      })

      const stub = hub.get(hub.idFromName('rollback.fence'))
      const activeRow = hub.partitions
        .get('rollback.fence')!
        .db.prepare('SELECT operation_id FROM webhook_subscriptions WHERE subscription_id = ?')
        .get('sub_rb_fence') as { operation_id: string }
      expect(activeRow.operation_id).toBeTruthy()

      // Stale operationId MUST NOT delete the active subscription
      const staleRes = (await (
        await stub.fetch('https://mcp-event-hub/rollback-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscriptionId: 'sub_rb_fence',
            operationId: 'stale-operation-id'
          })
        })
      ).json()) as { rolledBack: boolean }
      expect(staleRes).toEqual({ rolledBack: false })
      expect(
        hub.partitions
          .get('rollback.fence')!
          .db.prepare('SELECT subscription_id FROM webhook_subscriptions')
          .all()
      ).toHaveLength(1)

      // Matching operationId deletes the subscription and returns rolledBack: true
      const validRes = (await (
        await stub.fetch('https://mcp-event-hub/rollback-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscriptionId: 'sub_rb_fence',
            operationId: activeRow.operation_id
          })
        })
      ).json()) as { rolledBack: boolean }
      expect(validRes).toEqual({ rolledBack: true })
      expect(
        hub.partitions
          .get('rollback.fence')!
          .db.prepare('SELECT subscription_id FROM webhook_subscriptions')
          .all()
      ).toEqual([])
    })

    it('allows createEventsExtension({ events, eventRuntime }) with neither setting serverName to deliver queued webhooks under "default"', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(112)
      const secret = makeSecret(112)
      const webhook = mockVerifiedWebhook()

      const DefaultNameEvent = defineEvent({
        name: 'default.srv.ev',
        payloadSchema: z.object({ msg: z.string() }),
        delivery: { webhook: true }
      })

      const runtime = workersEventRuntime({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true
      })
      const eventsExt = createEventsExtension({
        events: [DefaultNameEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      const subRes = await eventsExt.handleRequest(
        modernRequest('events/subscribe', {
          name: 'default.srv.ev',
          delivery: {
            mode: 'webhook',
            url: 'https://default-srv.example.com/hook',
            secret: secret.header
          }
        }),
        { context: createContext().set(kUser, 'alice') },
        (ext, req) =>
          createMcpHandler(
            () =>
              new McpServer({ name: 'default-srv-app', version: '1.0.0' }, { extensions: [ext] }),
            {
              responseMode: 'auto'
            }
          ).fetch(req)
      )
      expect(subRes.status).toBe(200)
      const subId = ((await subRes.json()) as { result: { id: string } }).result.id

      const stored = hub.partitions
        .get('default.srv.ev')!
        .db.prepare('SELECT server_name FROM webhook_subscriptions WHERE subscription_id = ?')
        .get(subId) as { server_name: string }
      expect(stored.server_name).toBe('default')

      await eventsExt.events.publish(DefaultNameEvent, { eventId: 'def-1', data: { msg: 'hello' } })
      await queue.drainDue(runtime)
      expect(webhook.deliveries.map((d) => d.json.eventId)).toEqual(['def-1'])
      expect(await verifySig(webhook.deliveries[0]!, secret.bytes)).toBe(true)
    })

    it('re-evaluates lazy workersEventRuntime(() => currentBindings) on each call to pick up updated isolated bindings', async () => {
      const clock = stubClock()
      const aesKey = makeAesKey(113)
      const secret = makeSecret(113)
      const webhook = mockVerifiedWebhook()
      const importKeySpy = vi.spyOn(crypto.subtle, 'importKey')

      const IsolatedEvent = defineEvent({
        name: 'iso.lazy.ev',
        inputSchema: z.object({ tag: z.string() }),
        payloadSchema: z.object({ tag: z.string() }),
        matches: ({ args, event }) => args.tag === event.data.tag,
        delivery: { webhook: true }
      })
      const isoHubFactory = createWorkersHubFactory([IsolatedEvent])

      let currentBindings = {
        hub: new SqliteHubNamespace(isoHubFactory),
        queue: new MockWorkersQueue(clock.now),
        serverName: 'iso-test-1'
      }

      const runtime = workersEventRuntime(() => ({
        hub: currentBindings.hub,
        queue: currentBindings.queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: currentBindings.serverName
      }))

      const ext = createEventsExtension({
        events: [IsolatedEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      const serveSub = (tag: string) =>
        ext.handleRequest(
          modernRequest('events/subscribe', {
            name: 'iso.lazy.ev',
            arguments: { tag },
            delivery: {
              mode: 'webhook',
              url: 'https://iso-lazy.example.com/hook',
              secret: secret.header
            }
          }),
          { context: createContext().set(kUser, 'alice') },
          (serverExt, req) =>
            createMcpHandler(
              () =>
                new McpServer(
                  { name: currentBindings.serverName, version: '1.0.0' },
                  { extensions: [serverExt] }
                ),
              {
                responseMode: 'auto'
              }
            ).fetch(req)
        )

      const countAesImports = () =>
        importKeySpy.mock.calls.filter(([, , alg]) =>
          typeof alg === 'string'
            ? alg === 'AES-GCM'
            : (alg as { readonly name?: string })?.name === 'AES-GCM'
        ).length

      // Test run 1: uses first DO namespace and queue
      expect((await serveSub('run-1')).status).toBe(200)
      await ext.events.publish(IsolatedEvent, { eventId: 'run1-evt', data: { tag: 'run-1' } })
      await currentBindings.queue.drainDue(runtime)
      expect(webhook.deliveries.map((d) => d.json.eventId)).toEqual(['run1-evt'])
      expect(countAesImports()).toBe(1)

      // Test run 2: swap to completely fresh isolated DO namespace, queue, and serverName with same secretKey
      const hub1 = currentBindings.hub
      currentBindings = {
        hub: new SqliteHubNamespace(isoHubFactory),
        queue: new MockWorkersQueue(clock.now),
        serverName: 'iso-test-2'
      }
      webhook.deliveries.length = 0

      expect((await serveSub('run-2')).status).toBe(200)
      await ext.events.publish(IsolatedEvent, { eventId: 'run2-skip', data: { tag: 'run-1' } })
      await ext.events.publish(IsolatedEvent, { eventId: 'run2-hit', data: { tag: 'run-2' } })
      await currentBindings.queue.drainDue(runtime)

      // Delivered via second isolated hub/queue, first hub untouched, and cached SecretCipher avoided re-importing AES key
      expect(webhook.deliveries.map((d) => d.json.eventId)).toEqual(['run2-hit'])
      expect(currentBindings.hub.partitions.has('iso.lazy.ev')).toBe(true)
      expect(
        hub1.partitions.get('iso.lazy.ev')!.db.prepare('SELECT event_id FROM event_journal').all()
      ).toEqual([{ event_id: 'run1-evt' }])
      expect(countAesImports()).toBe(1)
    })

    it('sets had_dropped_event on missing journal rows, evicted unsettled deliveries, and permanent gap failure, and enforces serverName consistency', async () => {
      const scriptedResponses: Array<Response> = []
      const DropAuditEvent = defineEvent({
        name: 'drop.audit',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { webhook: true }
      })
      const { clock, baseHub, queue, runtime, server } = createWorkersFixture({
        name: 'drop-audit-srv',
        events: [DropAuditEvent],
        keySeed: 114,
        runtimeOptions: { serverName: 'drop-audit-srv', maxJournalSize: 2, maxRetryAttempts: 2 },
        onDelivery: () => scriptedResponses.shift() ?? new Response('ok', { status: 200 })
      })

      const secret = makeSecret(114)
      const url = 'https://drop-audit.example.com/hook'
      await subscribeWebhook(server, 'drop.audit', url, secret.header, {
        user: 'alice',
        ttlMs: 4 * 60 * 60 * 1000
      })

      // 1. Missing journal row on /delivery-prepare sets had_dropped_event = 1
      await server.events.publish(DropAuditEvent, { eventId: 'da-missing', data: { n: 1 } })
      baseHub.partitions
        .get('drop.audit')!
        .db.prepare('DELETE FROM event_journal WHERE event_name = ?')
        .run('drop.audit')
      await queue.drainDue(runtime)
      const refreshAfterMissing = await subscribeWebhook(server, 'drop.audit', url, secret.header, {
        user: 'alice',
        ttlMs: 4 * 60 * 60 * 1000
      })
      expect(refreshAfterMissing.result.truncated).toBe(true)

      // 2. Orphaned unsettled eviction in evictUpToSeq past safety TTL sets had_dropped_event = 1 immediately
      await server.events.publish(DropAuditEvent, { eventId: 'da-evict-1', data: { n: 11 } })
      clock.advance(60 * 60 * 1000 + 1000)
      await server.events.publish(DropAuditEvent, { eventId: 'da-evict-2', data: { n: 12 } })
      await server.events.publish(DropAuditEvent, { eventId: 'da-evict-3', data: { n: 13 } })
      const refreshAfterEvict = await subscribeWebhook(server, 'drop.audit', url, secret.header, {
        user: 'alice',
        ttlMs: 4 * 60 * 60 * 1000
      })
      expect(refreshAfterEvict.result.truncated).toBe(true)

      // 3. Permanent failure (410) of a gap delivery also sets had_dropped_event = 1
      const gapIndex = queue.pending.findIndex((m) => (m.body as { kind?: string }).kind === 'gap')
      expect(gapIndex).toBeGreaterThanOrEqual(0)
      scriptedResponses.push(new Response('gone', { status: 410 }))
      await queue.deliverIndex(runtime, gapIndex)
      const refreshAfterGapFail = await subscribeWebhook(server, 'drop.audit', url, secret.header, {
        user: 'alice'
      })
      expect(refreshAfterGapFail.result.truncated).toBe(true)

      // 4. bindEvents and subscribe enforce serverName consistency
      const rtUnconfigured = workersEventRuntime({
        hub: baseHub,
        queue,
        secretKey: makeAesKey(114).base64,
        strictlyPublicFetch: true
      })
      rtUnconfigured.bindEvents!([], { serverName: 'bound-a' })
      expect(() => rtUnconfigured.bindEvents!([], { serverName: 'bound-b' })).toThrow(
        /serverName mismatch/i
      )
      await expect(
        rtUnconfigured.subscribe!({
          subscriptionId: 'sub_mismatch',
          principal: 'alice',
          event: 'drop.audit',
          serverName: 'bound-b',
          canonicalArgs: '{}',
          url,
          secret: secret.bytes,
          cursor: null,
          expiresAtMs: null
        })
      ).rejects.toThrow(/serverName mismatch/i)
    })

    it('does not double-invoke onUnsubscribe when refresh is cancelled without beforeActivate', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(115)
      mockVerifiedWebhook()

      let pauseActivate!: () => void
      let activateEntered!: () => void
      let holdNextActivate = false
      const wrappedHub = wrapHub(hub, async (pathname, next) => {
        if (holdNextActivate && pathname === '/subscribe-activate') {
          holdNextActivate = false
          activateEntered()
          await new Promise<void>((resolve) => {
            pauseActivate = resolve
          })
        }
        return next()
      })

      const unsubReasons: Array<string> = []
      const RefreshNoBeforeEvent = defineEvent({
        name: 'refresh.nobefore',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: {
          webhook: {
            maxTtlMs: 30_000,
            defaultTtlMs: 5000,
            onUnsubscribe: ({ reason }) => {
              unsubReasons.push(reason)
            }
          }
        }
      })

      const runtime = workersEventRuntime({
        hub: wrappedHub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'rnb-srv'
      })
      const server = createServer({
        name: 'rnb-srv',
        version: '1.0.0',
        events: [RefreshNoBeforeEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      const url = 'https://rnb.example.com/hook'
      await subscribeWebhook(server, 'refresh.nobefore', url, makeSecret(115).header, {
        user: 'alice'
      })

      // Start a refresh with no onSubscribe hook (beforeActivateRan === false); unsubscribe before activate runs
      holdNextActivate = true
      const enteredPromise = new Promise<void>((resolve) => {
        activateEntered = resolve
      })
      const refreshPromise = subscribeWebhook(
        server,
        'refresh.nobefore',
        url,
        makeSecret(116).header,
        { user: 'alice' }
      )
      await enteredPromise

      expect(
        (await unsubscribeWebhook(server, 'refresh.nobefore', url, { user: 'alice' })).result
          .resultType
      ).toBe('complete')
      expect(unsubReasons).toEqual(['unsubscribe'])

      pauseActivate()
      const refreshRes = await refreshPromise
      expect(refreshRes.error).toBeDefined()
      // Must NOT invoke onUnsubscribe a second time!
      expect(unsubReasons).toEqual(['unsubscribe'])
    })

    it('cleans up expired subscriptions once when publish enqueue fails', async () => {
      const { queue, clock, cleanup, expired, publish, subscribe } = await expiryFixture()
      await subscribe()
      clock.advance(1000)
      const failure = new Error('queue unavailable')
      vi.spyOn(queue, 'sendBatch').mockRejectedValueOnce(failure)
      await expect(publish()).rejects.toBe(failure)
      expect(cleanup).toEqual([expired])
      expect((await publish()).deduplicated).toBe(true)
      expect(cleanup).toEqual([expired])
    })

    it('cleans up expired subscriptions once when subscribe replay enqueue fails', async () => {
      const { queue, cleanup, expired, publish, subscribe } = await expiryFixture()
      await publish()
      vi.spyOn(queue, 'sendBatch').mockRejectedValueOnce(new Error('queue unavailable'))
      // Cross the old TTL in onSubscribe, after verification but before activation.
      expect((await subscribe(true)).error.code).toBe(ProtocolErrorCode.InternalError)
      const retry = await subscribe()
      expect(cleanup).toEqual([expired, { subscriptionId: retry.result.id, reason: 'unsubscribe' }])
    })

    it('recovers unsettled webhook deliveries on deduplicated publish retry after sendBatch failure and does not re-enqueue after settlement', async () => {
      const RetryEvent = defineEvent({
        name: 'retry.recover',
        payloadSchema: z.object({ seq: z.number() }),
        delivery: { poll: true, webhook: true }
      })

      const sqliteHub = new SqliteHubNamespace()
      const { queue, runtime, server, webhook } = createWorkersFixture({
        name: 'retry-recover-srv',
        events: [RetryEvent],
        keySeed: 120,
        hub: sqliteHub
      })

      const secret = makeSecret(120)
      const sub = await subscribeWebhook(
        server,
        'retry.recover',
        'https://retry.example.com/hook',
        secret.header,
        {
          user: 'alice'
        }
      )
      expect(sub.result.id).toBeTruthy()
      const subId = sub.result.id

      // 1. First publish commits to DO SQLite journal + webhook_deliveries (settled = 0), then queue.sendBatch fails
      const sendBatchSpy = vi
        .spyOn(queue, 'sendBatch')
        .mockRejectedValueOnce(new Error('transient queue outage'))
      await expect(
        server.events.publish(RetryEvent, { eventId: 'evt-retry-1', data: { seq: 1 } })
      ).rejects.toThrow('transient queue outage')
      expect(queue.allSent).toHaveLength(0)
      expect(queue.pending).toHaveLength(0)

      // 2. Retrying publish with the same eventId returns deduplicated: true AND re-enqueues the unsettled webhook job
      const retryRes = await server.events.publish(RetryEvent, {
        eventId: 'evt-retry-1',
        data: { seq: 1 }
      })
      expect(retryRes.deduplicated).toBe(true)
      expect(retryRes.eventId).toBe('evt-retry-1')
      expect(queue.pending).toHaveLength(1)
      expect(queue.allSent).toHaveLength(1)
      expect(queue.allSent[0]).toMatchObject({
        kind: 'event',
        subscriptionId: subId,
        event: 'retry.recover',
        eventSeq: 1
      })

      // 3. Queue consumer delivers once and settles delivery + advances watermark_seq
      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toHaveLength(1)
      expect(webhook!.deliveries[0]!.json.eventId).toBe('evt-retry-1')

      const db = sqliteHub.partitions.get('retry.recover')!.db
      const subRow = db
        .prepare('SELECT watermark_seq FROM webhook_subscriptions WHERE subscription_id = ?')
        .get(subId) as {
        watermark_seq: number
      }
      expect(subRow.watermark_seq).toBe(1)
      const unsettled = db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM webhook_deliveries WHERE subscription_id = ? AND settled = 0'
        )
        .get(subId) as {
        cnt: number
      }
      expect(unsettled.cnt).toBe(0)

      // 4. Retrying publish AGAIN after delivery has settled returns deduplicated: true with NO duplicate queue send
      const sentBefore = queue.allSent.length
      const postSettled = await server.events.publish(RetryEvent, {
        eventId: 'evt-retry-1',
        data: { seq: 1 }
      })
      expect(postSettled.deduplicated).toBe(true)
      expect(queue.allSent).toHaveLength(sentBefore)
      expect(queue.pending).toHaveLength(0)

      // 5. Subscription-scoped deduplicated publish retry also recovers unsettled job for that subscription only
      const subB = await subscribeWebhook(
        server,
        'retry.recover',
        'https://retry.example.com/hook-b',
        makeSecret(121).header,
        {
          user: 'bob'
        }
      )
      sendBatchSpy.mockRejectedValueOnce(new Error('transient queue outage 2'))
      await expect(
        server.events.publish(
          RetryEvent,
          { eventId: 'evt-scoped-2', data: { seq: 2 } },
          { subscriptionId: subId }
        )
      ).rejects.toThrow('transient queue outage 2')

      const scopedRetry = await server.events.publish(
        RetryEvent,
        { eventId: 'evt-scoped-2', data: { seq: 2 } },
        { subscriptionId: subId }
      )
      expect(scopedRetry.deduplicated).toBe(true)
      expect(queue.pending).toHaveLength(1)
      const queuedBody = queue.pending[0]!.body as {
        kind: string
        subscriptionId: string
        event: string
      }
      expect(queuedBody).toMatchObject({
        kind: 'event',
        subscriptionId: subId,
        event: 'retry.recover'
      })
      expect(queuedBody.subscriptionId).not.toBe(subB.result.id)

      await queue.drainDue(runtime)
      expect(webhook!.deliveries).toHaveLength(2)
      expect(webhook!.deliveries[1]!.json.eventId).toBe('evt-scoped-2')

      const sentAfterScoped = queue.allSent.length
      const scopedPostSettled = await server.events.publish(
        RetryEvent,
        { eventId: 'evt-scoped-2', data: { seq: 2 } },
        { subscriptionId: subId }
      )
      expect(scopedPostSettled.deduplicated).toBe(true)
      expect(queue.allSent).toHaveLength(sentAfterScoped)
    })

    it('dynamically hides webhook from events/list on lazy workersEventRuntime when queue/secretKey are absent and advertises it once present', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(122)
      const secret = makeSecret(122)
      mockVerifiedWebhook()

      const DynamicEvent = defineEvent({
        name: 'dynamic.modes',
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { poll: true, push: true, webhook: true }
      })

      let currentOptions: {
        hub: SqliteHubNamespace
        queue?: MockWorkersQueue
        secretKey?: string
        strictlyPublicFetch?: boolean
      } = { hub }

      const lazyRuntime = workersEventRuntime(() => currentOptions)
      const server = createServer({
        name: 'dynamic-lazy-srv',
        version: '1.0.0',
        events: [DynamicEvent],
        eventRuntime: lazyRuntime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      // 1. Without queue/secretKey: events/list omits 'webhook' and events/subscribe returns -32026 Unsupported
      const listNoWebhook = await rpc(server, 'events/list')
      expect(listNoWebhook.result.events).toHaveLength(1)
      expect(listNoWebhook.result.events[0].delivery).toEqual(['poll', 'push'])

      const subDenied = await subscribeWebhook(
        server,
        'dynamic.modes',
        'https://dyn.example.com/hook',
        secret.header,
        {
          user: 'alice'
        }
      )
      expect(subDenied.error.code).toBe(EventErrorCode.Unsupported)

      // 2. Whitespace-only secretKey also hides 'webhook' safely without crashing events/list
      currentOptions = { hub, queue, secretKey: '   ', strictlyPublicFetch: true }
      const listBlankSecret = await rpc(server, 'events/list')
      expect(listBlankSecret.result.events[0].delivery).toEqual(['poll', 'push'])

      // 3. Once queue + non-empty secretKey are configured: events/list includes 'webhook' and subscribe succeeds
      currentOptions = { hub, queue, secretKey: aesKey.base64, strictlyPublicFetch: true }
      const listWithWebhook = await rpc(server, 'events/list')
      expect(listWithWebhook.result.events[0].delivery).toEqual(['poll', 'push', 'webhook'])

      const subOk = await subscribeWebhook(
        server,
        'dynamic.modes',
        'https://dyn.example.com/hook',
        secret.header,
        {
          user: 'alice'
        }
      )
      expect(subOk.result.id).toBeTruthy()
    })

    it('omits webhook-only events from events/list when lazy runtime supportsWebhook() is false while keeping poll+webhook events with ["poll"]', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(123)

      const WebhookOnlyEvent = defineEvent({
        name: 'hook.only',
        payloadSchema: z.object({ id: z.string() }),
        delivery: { webhook: true }
      })
      const HybridPollWebhookEvent = defineEvent({
        name: 'poll.and.hook',
        payloadSchema: z.object({ id: z.string() }),
        delivery: {
          poll: async () => ({ events: [], cursor: 'c1' }),
          webhook: true
        }
      })
      const PollOnlyEvent = defineEvent({
        name: 'poll.only',
        payloadSchema: z.object({ id: z.string() }),
        delivery: { poll: true }
      })

      let currentOptions: {
        hub: SqliteHubNamespace
        queue?: MockWorkersQueue
        secretKey?: string
        strictlyPublicFetch?: boolean
      } = { hub }

      const lazyRuntime = workersEventRuntime(() => currentOptions)
      const server = createServer({
        name: 'omit-empty-delivery-srv',
        version: '1.0.0',
        events: [WebhookOnlyEvent, HybridPollWebhookEvent, PollOnlyEvent],
        eventRuntime: lazyRuntime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      // Without queue/secretKey: supportsWebhook() is false -> webhook-only event omitted (no empty delivery: [])
      const listNoWebhook = await rpc(server, 'events/list')
      expect(
        listNoWebhook.result.events.map((e: any) => ({ name: e.name, delivery: e.delivery }))
      ).toEqual([
        { name: 'poll.and.hook', delivery: ['poll'] },
        { name: 'poll.only', delivery: ['poll'] }
      ])
      expect(
        listNoWebhook.result.events.every(
          (e: any) => Array.isArray(e.delivery) && e.delivery.length > 0
        )
      ).toBe(true)

      // Once queue + secretKey are configured: supportsWebhook() is true -> all events advertised with full delivery modes
      currentOptions = { hub, queue, secretKey: aesKey.base64, strictlyPublicFetch: true }
      const listWithWebhook = await rpc(server, 'events/list')
      expect(
        listWithWebhook.result.events.map((e: any) => ({ name: e.name, delivery: e.delivery }))
      ).toEqual([
        { name: 'hook.only', delivery: ['webhook'] },
        { name: 'poll.and.hook', delivery: ['poll', 'webhook'] },
        { name: 'poll.only', delivery: ['poll'] }
      ])
    })

    it('keeps event_journal rows referenced by unsettled webhook_deliveries during journal eviction and cleans them up on settlement or unsubscribe', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      let failFirstEventOnce = true

      const BurstEvent = defineEvent({
        name: 'burst.pin',
        payloadSchema: z.object({ n: z.number() }),
        delivery: { poll: true, push: true, webhook: true }
      })

      const { clock, baseHub, queue, runtime, server, webhook } = createWorkersFixture({
        name: 'pin-journal-srv',
        events: [BurstEvent],
        keySeed: 124,
        runtimeOptions: { serverName: 'pin-journal-srv', maxJournalSize: 5, maxRetryAttempts: 4 },
        onDelivery: ({ json }) => {
          if (json.eventId === 'burst-1' && failFirstEventOnce) {
            failFirstEventOnce = false
            return new Response('rate limited', { status: 429 })
          }
          return new Response('ok', { status: 200 })
        }
      })

      const secret = makeSecret(124)
      await subscribeWebhook(server, 'burst.pin', 'https://burst.example.com/hook', secret.header, {
        user: 'alice'
      })
      const startPollCursor = (
        await rpc(server, 'events/poll', { name: 'burst.pin', cursor: null }, 'alice')
      ).result.cursor as string

      // 1. Publish event #1 -> attempt 1 returns 429 and schedules a 60s retry backoff
      await server.events.publish(BurstEvent, { eventId: 'burst-1', data: { n: 1 } })
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(1)
      expect(queue.retries.at(-1)!.delaySeconds).toBe(60)

      // 2. Publish 10 more events while event #1 is waiting in 60s retry backoff, pushing base_seq past event #1
      for (let i = 2; i <= 11; i += 1) {
        await server.events.publish(BurstEvent, { eventId: `burst-${i}`, data: { n: i } })
      }
      // Deliver events 2..11 (due immediately); event #1 is still delayed 60s
      await queue.drainDue(runtime)
      expect(webhook!.deliveries.filter((d) => d.json.eventId === 'burst-1')).toHaveLength(1)
      expect(webhook!.deliveries.filter((d) => d.json.eventId !== 'burst-1')).toHaveLength(10)

      // 3. events/poll MUST respect maxJournalSize=5 and NOT return pinned event #1 (base_seq=6, active rows 7..11)
      const pollRes = await rpc(
        server,
        'events/poll',
        { name: 'burst.pin', cursor: startPollCursor },
        'alice'
      )
      expect(pollRes.result.truncated).toBe(true)
      expect(pollRes.result.events.map((e: any) => e.eventId)).toEqual([
        'burst-7',
        'burst-8',
        'burst-9',
        'burst-10',
        'burst-11'
      ])

      // Verify event #1 is still pinned in event_journal alongside active rows 7..11 (total 6 rows)
      const db = baseHub.partitions.get('burst.pin')!.db
      const pinnedSeqsBefore = (
        db.prepare('SELECT event_seq FROM event_journal ORDER BY event_seq ASC').all() as Array<{
          event_seq: number
        }>
      ).map((r) => Number(r.event_seq))
      expect(pinnedSeqsBefore).toEqual([1, 7, 8, 9, 10, 11])

      // 4. Advance clock past 60s retry delay -> retry for event #1 fetches pinned payload and delivers successfully
      clock.advance(60_000)
      await queue.drainDue(runtime)
      expect(queue.pending).toHaveLength(0)
      expect(webhook!.deliveries.filter((d) => d.json.eventId === 'burst-1')).toHaveLength(2)

      // 5. After event #1 settles, its pinned event_journal row is immediately cleaned up (only active rows 7..11 remain)
      const seqsAfterSettle = (
        db.prepare('SELECT event_seq FROM event_journal ORDER BY event_seq ASC').all() as Array<{
          event_seq: number
        }>
      ).map((r) => Number(r.event_seq))
      expect(seqsAfterSettle).toEqual([7, 8, 9, 10, 11])
      expect(db.prepare('SELECT * FROM webhook_deliveries').all()).toEqual([])

      // 6. Unsubscribing also immediately cleans up any pinned evicted event_journal rows
      await server.events.publish(BurstEvent, { eventId: 'burst-12', data: { n: 12 } })
      for (let i = 13; i <= 17; i += 1) {
        await server.events.publish(BurstEvent, { eventId: `burst-${i}`, data: { n: i } })
      }
      // Seq 12 is evicted (base_seq=12) but pinned because its queue message has not been drained yet
      expect(
        db.prepare('SELECT event_seq FROM event_journal WHERE event_seq = 12').all()
      ).toHaveLength(1)

      await unsubscribeWebhook(server, 'burst.pin', 'https://burst.example.com/hook', {
        user: 'alice'
      })
      expect(db.prepare('SELECT event_seq FROM event_journal WHERE event_seq = 12').all()).toEqual(
        []
      )
    })

    it('replays { subscriptionId }-scoped occurrences published between /verification-check and /subscribe-activate on cursor: null', async () => {
      const clock = stubClock()
      const hub = new SqliteHubNamespace()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(125)
      const secret = makeSecret(125)
      const webhook = mockVerifiedWebhook()

      const AlertEvent = defineEvent({
        name: 'monitor.alert',
        payloadSchema: z.object({ kind: z.string() }),
        delivery: {
          webhook: {
            onSubscribe: async ({ subscriptionId }) => {
              // Simulate upstream firing an unscoped event AND a { subscriptionId }-scoped event
              // before /subscribe-activate commits.
              await serverRef.events.publish(AlertEvent, {
                eventId: 'unscoped-during-sub',
                data: { kind: 'unscoped' }
              })
              await serverRef.events.publish(
                AlertEvent,
                { eventId: 'scoped-during-sub', data: { kind: 'scoped-first' } },
                { subscriptionId }
              )
            }
          }
        }
      })

      const runtime = workersEventRuntime({
        hub,
        queue,
        secretKey: aesKey.base64,
        strictlyPublicFetch: true,
        serverName: 'monitor-replay-srv'
      })
      const serverRef = createServer({
        name: 'monitor-replay-srv',
        version: '1.0.0',
        events: [AlertEvent],
        eventRuntime: runtime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      const subRes = await subscribeWebhook(
        serverRef,
        'monitor.alert',
        'https://monitor.example.com/hook',
        secret.header,
        {
          user: 'alice',
          cursor: null
        }
      )
      const subId = subRes.result.id as string
      expect(subRes.result.truncated).toBe(false)

      // Only the { subscriptionId }-scoped occurrence should be enqueued via replayJobs (NOT the unscoped one)
      expect(queue.pending).toHaveLength(1)
      expect(queue.pending[0]!.body).toMatchObject({
        kind: 'event',
        subscriptionId: subId,
        event: 'monitor.alert',
        eventSeq: 2
      })

      await queue.drainDue(runtime)
      expect(
        webhook.deliveries.map((d) => ({ eventId: d.json.eventId, data: d.json.data }))
      ).toEqual([{ eventId: 'scoped-during-sub', data: { kind: 'scoped-first' } }])
      const subRow = hub.partitions
        .get('monitor.alert')!
        .db.prepare('SELECT watermark_seq FROM webhook_subscriptions WHERE subscription_id = ?')
        .get(subId) as { watermark_seq: number }
      expect(Number(subRow.watermark_seq)).toBe(2)
    })

    it('filters SSE replay and live fan-out hub-side using matches so non-matching streams never receive unmatched hub frames', async () => {
      const TenantEvent = defineEvent({
        name: 'sse.hub.filter',
        inputSchema: z.object({ tenant: z.string() }),
        payloadSchema: z.object({ tenant: z.string(), seq: z.number() }),
        matches: ({ args, event }) => args.tenant === event.data.tenant,
        delivery: { poll: true, push: true }
      })

      const CustomHub = createEventHub({ events: [TenantEvent] })
      const baseHub = new SqliteHubNamespace((state) => new CustomHub(state, undefined))

      // Spy on every raw HubStreamFrame sent from McpEventHub /stream to the Worker per connection
      const rawFramesByStream: Array<Array<any>> = []
      const spiedHub = wrapHub(baseHub, async (pathname, next) => {
        const res = await next()
        if (pathname !== '/stream' || !res.body) {
          return res
        }
        const frames: Array<any> = []
        rawFramesByStream.push(frames)
        const decoder = new TextDecoder('utf-8')
        let buf = ''
        const upstream = res.body.getReader()
        const tee = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = await upstream.read()
            if (chunk.done) {
              controller.close()
              return
            }
            buf += decoder.decode(chunk.value, { stream: true })
            while (true) {
              const idx = buf.indexOf('\n\n')
              if (idx < 0) {
                break
              }
              const raw = buf.slice(0, idx)
              buf = buf.slice(idx + 2)
              for (const line of raw.split('\n')) {
                if (line.startsWith('data:')) {
                  frames.push(JSON.parse(line.slice(5).trimStart()))
                }
              }
            }
            controller.enqueue(chunk.value)
          },
          cancel() {
            return upstream.cancel()
          }
        })
        return new Response(tee, { status: res.status, headers: res.headers })
      })

      const { server } = createWorkersFixture({
        name: 'sse-hub-filter-srv',
        events: [TenantEvent],
        hub: spiedHub,
        webhooks: false
      })

      const startCursor = (
        await rpc(server, 'events/poll', {
          name: 'sse.hub.filter',
          arguments: { tenant: 't1' },
          cursor: null
        })
      ).result.cursor as string

      // Publish mixed replay events and restart DO to confirm cold-isolate createEventHub filtering
      await server.events.publish(TenantEvent, {
        eventId: 'r-t1-1',
        data: { tenant: 't1', seq: 1 }
      })
      await server.events.publish(TenantEvent, {
        eventId: 'r-t2-1',
        data: { tenant: 't2', seq: 2 }
      })
      await server.events.publish(TenantEvent, {
        eventId: 'r-t1-2',
        data: { tenant: 't1', seq: 3 }
      })
      baseHub.restartAll()

      const acA = new AbortController()
      const readerA = openSseReader(
        await server.fetch(
          modernRequest(
            'events/stream',
            { name: 'sse.hub.filter', arguments: { tenant: 't1' }, cursor: startCursor },
            { id: 'hub-f-a', signal: acA.signal }
          ),
          userContext('alice')
        )
      )
      const acB = new AbortController()
      const readerB = openSseReader(
        await server.fetch(
          modernRequest(
            'events/stream',
            { name: 'sse.hub.filter', arguments: { tenant: 't2' }, cursor: startCursor },
            { id: 'hub-f-b', signal: acB.signal }
          ),
          userContext('bob')
        )
      )

      // Drain active + replay on both streams
      expect((await readerA.next()).method).toBe('notifications/events/active')
      expect((await readerA.next()).params.eventId).toBe('r-t1-1')
      expect((await readerA.next()).params.eventId).toBe('r-t1-2')

      expect((await readerB.next()).method).toBe('notifications/events/active')
      expect((await readerB.next()).params.eventId).toBe('r-t2-1')

      // Verify raw hub-to-worker init frames were already filtered hub-side
      expect(rawFramesByStream[0]![0].type).toBe('init')
      expect(rawFramesByStream[0]![0].replay.map((r: any) => r.occurrence.eventId)).toEqual([
        'r-t1-1',
        'r-t1-2'
      ])
      expect(rawFramesByStream[1]![0].type).toBe('init')
      expect(rawFramesByStream[1]![0].replay.map((r: any) => r.occurrence.eventId)).toEqual([
        'r-t2-1'
      ])

      // Publish live events -> each stream's raw hub pipe receives ONLY its matching event
      await server.events.publish(TenantEvent, {
        eventId: 'live-t1',
        data: { tenant: 't1', seq: 4 }
      })
      await server.events.publish(TenantEvent, {
        eventId: 'live-t2',
        data: { tenant: 't2', seq: 5 }
      })

      expect((await readerA.next()).params.eventId).toBe('live-t1')
      expect((await readerB.next()).params.eventId).toBe('live-t2')

      expect(
        rawFramesByStream[0]!.filter((f) => f.type === 'event').map((f) => f.occurrence.eventId)
      ).toEqual(['live-t1'])
      expect(
        rawFramesByStream[1]!.filter((f) => f.type === 'event').map((f) => f.occurrence.eventId)
      ).toEqual(['live-t2'])

      // Stream for tenant 't3' (zero matching replay events) receives empty init.replay AND active cursor advances to headSeq (seq 5)
      const acC = new AbortController()
      const readerC = openSseReader(
        await server.fetch(
          modernRequest(
            'events/stream',
            { name: 'sse.hub.filter', arguments: { tenant: 't3' }, cursor: startCursor },
            { id: 'hub-f-c', signal: acC.signal }
          ),
          userContext('carol')
        )
      )
      const activeC = await readerC.next()
      expect(activeC.method).toBe('notifications/events/active')
      expect(activeC.params.cursor).not.toBe(startCursor)
      expect(rawFramesByStream[2]![0].replay).toEqual([])
      expect(rawFramesByStream[2]![0].headSeq).toBe(5)

      await readerA.cancel()
      await readerB.cancel()
      await readerC.cancel()
      acA.abort()
      acB.abort()
      acC.abort()
    })

    it('lazy supportsWebhook() requires strictlyPublicFetch === true, gracefully disables webhooks on unset/blank secretKey, trims valid secretKey, and gates -32026 before validation/authorize', async () => {
      const clock = stubClock()
      const queue = new MockWorkersQueue(clock.now)
      const aesKey = makeAesKey(126)
      const secret = makeSecret(126)
      mockVerifiedWebhook()

      let authCalls = 0
      const GuardedEvent = defineEvent({
        name: 'lazy.gate',
        inputSchema: z.object({ tenant: z.string().min(3) }),
        payloadSchema: z.object({ tenant: z.string() }),
        matches: ({ args, event }) => args.tenant === event.data.tenant,
        delivery: {
          poll: true,
          webhook: {
            authorize: () => {
              authCalls += 1
              return true
            }
          }
        }
      })
      const hub = new SqliteHubNamespace(createWorkersHubFactory([GuardedEvent]))

      let opts: {
        hub: SqliteHubNamespace
        queue?: MockWorkersQueue
        secretKey?: string
        strictlyPublicFetch?: boolean
      } = { hub, queue, secretKey: aesKey.base64, strictlyPublicFetch: false }

      const lazyRuntime = workersEventRuntime(() => opts)
      const server = createServer({
        name: 'lazy-gate-srv',
        version: '1.0.0',
        events: [GuardedEvent],
        eventRuntime: lazyRuntime,
        resolvePrincipal: (ctx) => ctx.get(kUser)
      })

      // 1. strictlyPublicFetch: false -> supportsWebhook() is false, events/list omits 'webhook',
      //    and subscribe/unsubscribe with INVALID arguments return -32026 Unsupported BEFORE validation or authorize
      expect(lazyRuntime.supportsWebhook?.()).toBe(false)
      expect((await rpc(server, 'events/list')).result.events[0].delivery).toEqual(['poll'])

      const subDisabled = await subscribeWebhook(
        server,
        'lazy.gate',
        'http://invalid-non-https',
        'bad-secret',
        {
          arguments: { tenant: 'x' },
          user: 'alice'
        }
      )
      expect(subDisabled.error.code).toBe(EventErrorCode.Unsupported)
      const unsubDisabled = await unsubscribeWebhook(
        server,
        'lazy.gate',
        'http://invalid-non-https',
        {
          arguments: { tenant: 'x' },
          user: 'alice'
        }
      )
      expect(unsubDisabled.error.code).toBe(EventErrorCode.Unsupported)
      expect(authCalls).toBe(0)

      // 2. strictlyPublicFetch omitted -> still false
      opts = { hub, queue, secretKey: aesKey.base64 }
      expect(lazyRuntime.supportsWebhook?.()).toBe(false)

      // 3. queue bound + unset or blank secretKey on lazy runtime -> gracefully degrades to poll/push only without throwing
      opts = { hub, queue, strictlyPublicFetch: true }
      expect(lazyRuntime.supportsWebhook?.()).toBe(false)
      expect(
        (
          await rpc(server, 'events/poll', {
            name: 'lazy.gate',
            arguments: { tenant: 'acme' },
            cursor: null
          })
        ).result.events
      ).toEqual([])
      expect(
        (
          await subscribeWebhook(
            server,
            'lazy.gate',
            'https://lazy-gate.example.com/hook',
            secret.header,
            { arguments: { tenant: 'acme' } }
          )
        ).error.code
      ).toBe(EventErrorCode.Unsupported)

      opts = { hub, queue, secretKey: '   \n\t ', strictlyPublicFetch: true }
      expect(lazyRuntime.supportsWebhook?.()).toBe(false)
      expect(
        (
          await rpc(server, 'events/poll', {
            name: 'lazy.gate',
            arguments: { tenant: 'acme' },
            cursor: null
          })
        ).result.events
      ).toEqual([])

      // 4. Trimmed Base64 secretKey + strictlyPublicFetch: true -> enables webhooks and works end-to-end
      opts = { hub, queue, secretKey: `  ${aesKey.base64}\n`, strictlyPublicFetch: true }
      expect(lazyRuntime.supportsWebhook?.()).toBe(true)
      expect((await rpc(server, 'events/list')).result.events[0].delivery).toEqual([
        'poll',
        'webhook'
      ])

      const subOk = await subscribeWebhook(
        server,
        'lazy.gate',
        'https://lazy-gate.example.com/hook',
        secret.header,
        {
          arguments: { tenant: 'acme' },
          user: 'alice'
        }
      )
      expect(subOk.result.id).toMatch(/^sub_/)
      expect(authCalls).toBe(1)
    })

    it('throws an actionable error when workersEventRuntime.revoke({ principal }) is called without event on an unattached runtime', async () => {
      const hub = new SqliteHubNamespace()
      const runtime = workersEventRuntime({ hub })
      await expect(runtime.revoke({ principal: 'alice' })).rejects.toThrow(
        /requires the runtime to be attached/i
      )
    })

    it('filters events/poll hub-side in a single DO RPC when createEventHub({ events }) has the event bound', async () => {
      const TenantPollEvent = defineEvent({
        name: 'poll.hub.filter',
        inputSchema: z.object({ tenant: z.string() }),
        payloadSchema: z.object({ tenant: z.string(), n: z.number() }),
        matches: ({ args, event }) => args.tenant === event.data.tenant,
        delivery: { poll: true }
      })

      const baseHub = new SqliteHubNamespace(createWorkersHubFactory([TenantPollEvent]))
      const pollResponses: Array<any> = []
      const spiedHub = wrapHub(baseHub, async (pathname, next) => {
        const res = await next()
        if (pathname === '/poll') {
          const cloned = await res.clone().json()
          pollResponses.push(cloned)
        }
        return res
      })

      const { server } = createWorkersFixture({
        name: 'poll-hub-filter-srv',
        events: [TenantPollEvent],
        hub: spiedHub,
        webhooks: false
      })

      const initial = await rpc(server, 'events/poll', {
        name: 'poll.hub.filter',
        arguments: { tenant: 't1' },
        cursor: null
      })
      const startCursor = initial.result.cursor as string

      for (let i = 1; i <= 5; i += 1) {
        await server.events.publish(TenantPollEvent, {
          eventId: `other-${i}`,
          data: { tenant: 't2', n: i }
        })
      }
      await server.events.publish(TenantPollEvent, {
        eventId: 'match-1',
        data: { tenant: 't1', n: 100 }
      })
      for (let i = 6; i <= 10; i += 1) {
        await server.events.publish(TenantPollEvent, {
          eventId: `other-${i}`,
          data: { tenant: 't2', n: i }
        })
      }
      await server.events.publish(TenantPollEvent, {
        eventId: 'match-2',
        data: { tenant: 't1', n: 200 }
      })

      // Restart DO to confirm cold-isolate hub-side filtering works via createEventHub({ events })
      baseHub.restartAll()
      pollResponses.length = 0

      // Request maxEvents: 1 -> DO evaluates matches internally and returns ONLY matching events in 1 RPC with hasMore: true
      const page1 = await rpc(server, 'events/poll', {
        name: 'poll.hub.filter',
        arguments: { tenant: 't1' },
        cursor: startCursor,
        maxEvents: 1
      })
      expect(pollResponses).toHaveLength(1)
      expect(pollResponses[0].filteredInHub).toBe(true)
      expect(pollResponses[0].events.map((e: any) => e.eventId)).toEqual(['match-1'])
      expect(page1.result.events.map((e: any) => e.eventId)).toEqual(['match-1'])
      expect(page1.result.hasMore).toBe(true)

      const page2 = await rpc(server, 'events/poll', {
        name: 'poll.hub.filter',
        arguments: { tenant: 't1' },
        cursor: page1.result.cursor,
        maxEvents: 10
      })
      expect(pollResponses).toHaveLength(2)
      expect(pollResponses[1].filteredInHub).toBe(true)
      expect(page2.result.events.map((e: any) => e.eventId)).toEqual(['match-2'])
      expect(page2.result.hasMore).toBe(false)
    })
  })
})
