/* oxlint-disable typescript/no-unsafe-call */
import { McpServer, ProtocolErrorCode, createMcpHandler } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createEventsExtension, defineEvent } from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { DEFAULT_MAX_EVENTS, decodeCursor } from '../../src/beta/events/shared.js'
import { validateAndCanonicalizeWebhookUrl } from '../../src/beta/events/webhook/index.js'
import { createContext, createContextKey, createServer } from '../../src/index.js'
import {
  SECRET_A,
  createEchoWebhookHandler,
  createWorkersFixture,
  mockVerifiedWebhook,
  modernRequest,
  openSseReader,
  rpc,
  subscribeWebhook,
  unsubscribeWebhook,
  userContext
} from './helpers.js'

describe('B1-B6 & Reconciliation Regression Tests', () => {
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
    const ev = defineEvent({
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
    const tagged = defineEvent({
      name: 'filter.set',
      inputSchema: z.object({
        tags: z.array(z.string()).transform((list) => new Set(list))
      }),
      payloadSchema: z.object({ tag: z.string() }),
      matches: ({ args, event }) => args.tags.has(event.data.tag),
      delivery: { poll: true, push: true, webhook: true }
    })
    const directDate = defineEvent({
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
    const transformed = defineEvent({
      name: 'filter.json_transform',
      inputSchema: z.object({
        // String -> number transform fails if parsed a second time by the hub!
        minCode: z.string().transform((value) => Number.parseInt(value, 10)),
        region: z.string().default('us')
      }),
      payloadSchema: z.object({ code: z.number(), region: z.string() }),
      matches: ({ args, event }) =>
        typeof args.minCode === 'number' &&
        event.data.code >= args.minCode &&
        event.data.region === args.region,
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
    const ev = defineEvent({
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
    const filtered = defineEvent({
      name: 'sse.quiet_filtered',
      inputSchema: z.object({ channel: z.string() }),
      payloadSchema: z.object({ channel: z.string() }),
      matches: ({ args, event }) => args.channel === event.data.channel,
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
})
