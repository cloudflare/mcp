// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-unsafe-dictionary-type, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  createMcpHandler
} from '@modelcontextprotocol/server'
// oxlint-disable-next-line import/no-namespace -- The test inspects the module’s complete public export surface.
import * as rootExports from '../../src/index.js'
import {
  ToolError,
  createContextKey,
  createContext,
  createServer,
  withPrincipal,
  principalOf
} from '../../src/index.js'
import {
  EVENTS_EXTENSION_ID,
  EventErrorCode,
  createEventsExtension,
  event
} from '../../src/beta/events/index.js'
import type { EventCallInfo, EventRuntime } from '../../src/beta/events/index.js'
import type { RuntimePollInput, RuntimeRevokeInput } from '../../src/beta/events/runtime.js'
import { decodeMcpHeaderValue, valueAtPath } from '../../src/beta/events/headers.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { createResourceAuth, oauthContext } from '../../src/oauth/workers.js'
import { accessToken, authOf, stepUp, withAuth, tokenProps } from '../../src/oauth/index.js'
import { mcpRequest } from './helpers.js'
import {
  SECRET_A,
  base64Sentinel,
  createEchoWebhookHandler,
  modernRequest,
  sendModern
} from './helpers.js'

describe('MCP Events Beta — capabilities & events/list', () => {
  it('never re-exports beta event symbols from the stable package root', () => {
    expect('event' in rootExports).toBe(false)
    expect('createEventsExtension' in rootExports).toBe(false)
    expect('memoryEventRuntime' in rootExports).toBe(false)
    expect('EVENTS_EXTENSION_ID' in rootExports).toBe(false)
    expect('EventErrorCode' in rootExports).toBe(false)
  })

  it('advertises io.modelcontextprotocol/events in server/discover only when events are configured', async () => {
    const ping = event({
      name: 'system.ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })

    const withEvents = createServer({ name: 'with-events', version: '1.0.0', events: [ping] })
    const discoveredWith = await sendModern(withEvents, 'server/discover')
    expect(discoveredWith.status).toBe(200)
    expect(discoveredWith.body.result.capabilities.extensions?.[EVENTS_EXTENSION_ID]).toEqual({
      listChanged: false
    })

    const withoutEvents = createServer({ name: 'no-events', version: '1.0.0' })
    const discoveredWithout = await sendModern(withoutEvents, 'server/discover')
    expect(discoveredWithout.status).toBe(200)
    expect(
      discoveredWithout.body.result.capabilities.extensions?.[EVENTS_EXTENSION_ID]
    ).toBeUndefined()

    const listOnNoEvents = await sendModern(withoutEvents, 'events/list')
    expect(listOnNoEvents.body.error?.code).toBe(ProtocolErrorCode.MethodNotFound)
  })

  it('does not advertise events on legacy 2025-06-18 initialize and returns -32601 on older revisions', async () => {
    const ping = event({
      name: 'system.ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })
    const server = createServer({ name: 'test', version: '1.0.0', events: [ping] })

    const initResp = await server.fetch(
      mcpRequest('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'legacy', version: '1.0.0' }
      })
    )
    const initJson = (await initResp.json()) as {
      result: { capabilities: { extensions?: Record<string, unknown> } }
    }
    expect(initJson.result.capabilities.extensions?.[EVENTS_EXTENSION_ID]).toBeUndefined()

    // Legacy 2025-06-18 events/list and events/poll -> -32601
    for (const version of ['2025-06-18', '2025-11-25']) {
      const listResp = await server.fetch(
        mcpRequest('events/list', {}, { headers: { 'mcp-protocol-version': version } })
      )
      expect(((await listResp.json()) as { error: { code: number } }).error.code).toBe(
        ProtocolErrorCode.MethodNotFound
      )

      const pollResp = await server.fetch(
        mcpRequest(
          'events/poll',
          { name: 'system.ping', cursor: null },
          { headers: { 'mcp-protocol-version': version } }
        )
      )
      expect(((await pollResp.json()) as { error: { code: number } }).error.code).toBe(
        ProtocolErrorCode.MethodNotFound
      )
    }

    // Modern requests still work on the same server instance after legacy requests.
    const modernList = await sendModern(server, 'events/list')
    expect(modernList.status).toBe(200)
    expect(modernList.body.result.events).toHaveLength(1)
  })

  it('lists Standard Schema and plain JSON Schema events with only implemented delivery modes', async () => {
    const orderUpdated = event({
      name: 'order.updated',
      title: 'Order updated',
      description: 'Fires when an order changes status.',
      inputSchema: z.object({ orderId: z.string() }),
      payloadSchema: z.object({
        orderId: z.string(),
        status: z.enum(['placed', 'paid']),
        priority: z.number().default(1)
      }),
      matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
      delivery: { poll: true },
      _meta: { vendor: 'acme' }
    })

    const rawAlert = event({
      name: 'alert.raw',
      description: 'JSON Schema event.',
      inputSchema: {
        type: 'object',
        properties: { severity: { type: 'string' } },
        required: ['severity']
      },
      payloadSchema: {
        type: 'object',
        properties: { severity: { type: 'string' }, message: { type: 'string' } },
        required: ['severity', 'message']
      },
      matches: ({ args, occurrence }) => args.severity === occurrence.data.severity,
      delivery: { poll: true }
    })

    const directFeed = event({
      name: 'feed.direct',
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: { handle: async () => ({ events: [], cursor: null }) }
      }
    })

    const server = createServer({
      name: 'events-list-test',
      version: '1.0.0',
      events: [orderUpdated, rawAlert, directFeed]
    })

    const { status, body } = await sendModern(server, 'events/list')
    expect(status).toBe(200)
    expect(body.result.resultType).toBe('complete')
    expect(body.result.nextCursor).toBeUndefined()
    expect(body.result.events).toHaveLength(3)

    expect(body.result.events[0]).toMatchObject({
      name: 'order.updated',
      title: 'Order updated',
      description: 'Fires when an order changes status.',
      delivery: ['poll'],
      inputSchema: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId']
      },
      payloadSchema: {
        type: 'object',
        properties: {
          orderId: { type: 'string' },
          status: { type: 'string', enum: ['placed', 'paid'] },
          priority: { type: 'number', default: 1 }
        },
        required: ['orderId', 'status', 'priority']
      },
      _meta: { vendor: 'acme' }
    })

    expect(body.result.events[1]).toMatchObject({
      name: 'alert.raw',
      delivery: ['poll'],
      inputSchema: {
        type: 'object',
        properties: { severity: { type: 'string' } },
        required: ['severity']
      },
      payloadSchema: {
        type: 'object',
        properties: { severity: { type: 'string' }, message: { type: 'string' } },
        required: ['severity', 'message']
      }
    })

    expect(body.result.events[2]).toMatchObject({
      name: 'feed.direct',
      delivery: ['poll'],
      inputSchema: { type: 'object' }
    })
  })

  it('rejects duplicate event names, non-object schemas, and missing runtime matches', () => {
    const a = event({
      name: 'dup.event',
      payloadSchema: z.object({ x: z.number() }),
      delivery: { poll: true }
    })
    expect(() => createServer({ name: 't', version: '1', events: [a, a] })).toThrow(
      'Duplicate event name: dup.event'
    )

    const nonObjectPayload = event({
      name: 'bad.payload',
      payloadSchema: z.string(),
      delivery: { poll: true }
    })
    expect(() => createServer({ name: 't', version: '1', events: [nonObjectPayload] })).toThrow(
      /must describe an object/
    )

    const missingMatches = {
      name: 'bad.matches',
      inputSchema: z.object({ id: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      delivery: { poll: true }
    } as never
    expect(() => createServer({ name: 't', version: '1', events: [missingMatches] })).toThrow(
      /must provide a matches predicate/
    )

    const topLevelAuthorize = {
      name: 'bad.auth',
      payloadSchema: z.object({ ok: z.boolean() }),
      authorize: () => true,
      delivery: { poll: true }
    } as never
    expect(() => createServer({ name: 't', version: '1', events: [topLevelAuthorize] })).toThrow(
      /cannot define top-level authorize/
    )

    const invalidDelivery = {
      name: 'bad.delivery',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: null
    } as never
    expect(() => createServer({ name: 't', version: '1', events: [invalidDelivery] })).toThrow(
      /Invalid delivery configuration/
    )

    for (const invalidName of [
      '',
      'Order.Updated',
      '1event',
      '.leading.dot',
      'bad event',
      'a/b',
      'a'.repeat(101)
    ]) {
      const invalid = event({
        name: invalidName,
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { poll: true }
      })
      expect(() => createServer({ name: 't', version: '1', events: [invalid] })).toThrow(
        /Invalid event name/
      )
    }
  })
})

describe('MCP Events Beta — journaled events/poll', () => {
  const OrderUpdated = event({
    name: 'order.updated',
    inputSchema: z.object({ orderId: z.string() }),
    payloadSchema: z.object({
      orderId: z.string(),
      status: z.enum(['placed', 'paid', 'fulfilled']),
      priority: z.number().default(1)
    }),
    matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
    delivery: { poll: true }
  })

  it('starts from now on cursor: null or omitted cursor, then delivers matching events incrementally', async () => {
    let clock = Date.parse('2026-12-08T12:00:00.000Z')
    const runtime = memoryEventRuntime({ now: () => clock })
    const server = createServer({
      name: 'orders',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    // Published before initial poll — must NOT be replayed on cursor: null or absent cursor.
    await server.events.publish(OrderUpdated, {
      eventId: 'order_1:v0',
      data: { orderId: 'order_1', status: 'placed' }
    })

    const initialNull = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'order_1' },
      cursor: null
    })
    expect(initialNull.status).toBe(200)
    expect(initialNull.body.result).toMatchObject({
      resultType: 'complete',
      events: [],
      truncated: false,
      hasMore: false,
      nextPollMs: 30_000
    })
    expect(typeof initialNull.body.result.cursor).toBe('string')

    // Absent cursor behaves identically to cursor: null.
    const initialAbsent = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'order_1' }
    })
    expect(initialAbsent.body.result.events).toEqual([])
    expect(initialAbsent.body.result.cursor).toBe(initialNull.body.result.cursor)

    // Publish matching and non-matching occurrences.
    clock += 1000
    const pub1 = await server.events.publish(OrderUpdated, {
      eventId: 'order_1:v1',
      data: { orderId: 'order_1', status: 'paid' },
      _meta: { source: 'stripe' }
    })
    expect(pub1.deduplicated).toBe(false)

    // Duplicate eventId is deduplicated idempotently.
    const pubDup = await server.events.publish(OrderUpdated, {
      eventId: 'order_1:v1',
      data: { orderId: 'order_1', status: 'paid' }
    })
    expect(pubDup.deduplicated).toBe(true)

    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'order_2:v1',
      data: { orderId: 'order_2', status: 'paid' }
    })

    // Subscription-scoped occurrence must not leak into unscoped polls.
    clock += 1000
    await server.events.publish(
      OrderUpdated,
      {
        eventId: 'order_1:scoped',
        data: { orderId: 'order_1', status: 'fulfilled' }
      },
      { subscriptionId: 'sub_only' }
    )

    const poll1 = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'order_1' },
      cursor: initialNull.body.result.cursor
    })
    expect(poll1.body.result).toMatchObject({
      resultType: 'complete',
      truncated: false,
      hasMore: false,
      nextPollMs: 30_000,
      events: [
        {
          eventId: 'order_1:v1',
          name: 'order.updated',
          timestamp: '2026-12-08T12:00:01.000Z',
          data: { orderId: 'order_1', status: 'paid', priority: 1 },
          _meta: { source: 'stripe' }
        }
      ]
    })
    // Per wire spec, poll occurrences do NOT carry a per-event cursor field.
    expect('cursor' in poll1.body.result.events[0]).toBe(false)

    // Polling again with the advanced cursor sees no duplicates.
    const poll2 = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'order_1' },
      cursor: poll1.body.result.cursor
    })
    expect(poll2.body.result.events).toEqual([])
    expect(poll2.body.result.hasMore).toBe(false)
  })

  it('paginates with maxEvents and sets hasMore accurately across non-matching trailing events', async () => {
    const server = createServer({
      name: 'orders',
      version: '1.0.0',
      events: [OrderUpdated]
    })

    const init = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    let cursor: string = init.body.result.cursor

    await server.events.publish(OrderUpdated, {
      eventId: 'e1',
      data: { orderId: 'o1', status: 'placed' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'e2',
      data: { orderId: 'o2', status: 'placed' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'e3',
      data: { orderId: 'o1', status: 'paid' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'e4',
      data: { orderId: 'o1', status: 'fulfilled' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'e5',
      data: { orderId: 'o2', status: 'paid' }
    })

    const page1 = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor,
      maxEvents: 2
    })
    expect(page1.body.result.events.map((e: { eventId: string }) => e.eventId)).toEqual([
      'e1',
      'e3'
    ])
    expect(page1.body.result.hasMore).toBe(true)
    cursor = page1.body.result.cursor

    // Page 2 gets e4; e5 is for o2 (non-matching), so hasMore MUST be false!
    const page2 = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor,
      maxEvents: 2
    })
    expect(page2.body.result.events.map((e: { eventId: string }) => e.eventId)).toEqual(['e4'])
    expect(page2.body.result.hasMore).toBe(false)

    // Omitting maxEvents uses the default cap of 100 events per poll response.
    cursor = page2.body.result.cursor
    for (let i = 0; i < 105; i += 1) {
      await server.events.publish(OrderUpdated, {
        eventId: `bulk_${i}`,
        data: { orderId: 'o1', status: 'paid' }
      })
    }
    const defaultPage1 = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor
    })
    expect(defaultPage1.body.result.events).toHaveLength(100)
    expect(defaultPage1.body.result.hasMore).toBe(true)

    const defaultPage2 = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: defaultPage1.body.result.cursor
    })
    expect(defaultPage2.body.result.events).toHaveLength(5)
    expect(defaultPage2.body.result.hasMore).toBe(false)
  })

  it('bounds replay with maxAgeMs and reports truncated: true when older events are skipped', async () => {
    let clock = Date.parse('2026-12-08T12:00:00.000Z')
    const runtime = memoryEventRuntime({ now: () => clock })
    const server = createServer({
      name: 'orders',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    const init = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: null
    })

    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'old',
      data: { orderId: 'o1', status: 'placed' }
    })

    clock += 10_000
    await server.events.publish(OrderUpdated, {
      eventId: 'recent',
      data: { orderId: 'o1', status: 'paid' }
    })

    clock += 2000 // now = +13_000; old is 12_000ms ago, recent is 2_000ms ago
    const bounded = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: init.body.result.cursor,
      maxAgeMs: 5000
    })
    expect(bounded.body.result.truncated).toBe(true)
    expect(bounded.body.result.events.map((e: { eventId: string }) => e.eventId)).toEqual([
      'recent'
    ])
  })

  it('does not set truncated: true from maxAgeMs when only non-matching tenants have expired events', async () => {
    let clock = Date.parse('2026-12-08T12:00:00.000Z')
    const runtime = memoryEventRuntime({ now: () => clock })
    const server = createServer({
      name: 'orders',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    const initA = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'tenant_a' },
      cursor: null
    })

    // Expired event belongs to tenant_b only.
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'b_old',
      data: { orderId: 'tenant_b', status: 'placed' }
    })

    // Recent event belongs to tenant_a.
    clock += 10_000
    await server.events.publish(OrderUpdated, {
      eventId: 'a_recent',
      data: { orderId: 'tenant_a', status: 'paid' }
    })

    clock += 2000 // b_old is 12_000ms ago (> 5_000ms), a_recent is 2_000ms ago (<= 5_000ms)
    const pollA = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'tenant_a' },
      cursor: initA.body.result.cursor,
      maxAgeMs: 5000
    })
    expect(pollA.body.result.truncated).toBe(false)
    expect(pollA.body.result.events.map((e: { eventId: string }) => e.eventId)).toEqual([
      'a_recent'
    ])

    // Now tenant_a itself has an expired event -> truncated: true.
    const cA = pollA.body.result.cursor
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'a_old',
      data: { orderId: 'tenant_a', status: 'fulfilled' }
    })
    clock += 10_000
    const pollAExpired = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'tenant_a' },
      cursor: cA,
      maxAgeMs: 5000
    })
    expect(pollAExpired.body.result.truncated).toBe(true)
    expect(pollAExpired.body.result.events).toEqual([])
  })

  it('reports truncated: true when a cursor falls outside maxJournalSize or retentionMs', async () => {
    let clock = Date.parse('2026-12-08T12:00:00.000Z')
    const runtime = memoryEventRuntime({ maxJournalSize: 2, retentionMs: 10_000, now: () => clock })
    const server = createServer({
      name: 'orders',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    const init = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: null
    })

    await server.events.publish(OrderUpdated, {
      eventId: 'e1',
      data: { orderId: 'o1', status: 'placed' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'e2',
      data: { orderId: 'o1', status: 'paid' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'e3',
      data: { orderId: 'o1', status: 'fulfilled' }
    })

    // e1 was evicted by maxJournalSize: 2
    const afterSizeEvict = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: init.body.result.cursor
    })
    expect(afterSizeEvict.body.result.truncated).toBe(true)
    expect(afterSizeEvict.body.result.events.map((e: { eventId: string }) => e.eventId)).toEqual([
      'e2',
      'e3'
    ])

    // Now test retentionMs eviction
    const c2 = afterSizeEvict.body.result.cursor
    clock += 1000
    await server.events.publish(OrderUpdated, {
      eventId: 'e4',
      data: { orderId: 'o1', status: 'placed' }
    })
    clock += 20_000 // e4 expired beyond retentionMs: 10_000
    await server.events.publish(OrderUpdated, {
      eventId: 'e5',
      data: { orderId: 'o1', status: 'paid' }
    })

    const afterTimeEvict = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: c2
    })
    expect(afterTimeEvict.body.result.truncated).toBe(true)
    expect(afterTimeEvict.body.result.events.map((e: { eventId: string }) => e.eventId)).toEqual([
      'e5'
    ])

    // Cursor from a different runtime epoch (e.g. after server restart) reports truncated: true and resets cleanly.
    const restartedServer = createServer({
      name: 'orders',
      version: '1.0.0',
      events: [OrderUpdated],
      eventRuntime: memoryEventRuntime()
    })
    const afterRestart = await sendModern(restartedServer, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: c2
    })
    expect(afterRestart.body.result.truncated).toBe(true)
    expect(afterRestart.body.result.events).toEqual([])
    expect(typeof afterRestart.body.result.cursor).toBe('string')
  })

  it('validates payloads on publish and arguments on events/poll for both Standard Schema and JSON Schema', async () => {
    const jsonEvent = event({
      name: 'json.alert',
      inputSchema: {
        type: 'object',
        properties: { severity: { type: 'string', enum: ['P1', 'P2'] } },
        required: ['severity']
      },
      payloadSchema: {
        type: 'object',
        properties: { severity: { type: 'string' }, count: { type: 'integer' } },
        required: ['severity', 'count']
      },
      matches: ({ args, occurrence }) => args.severity === occurrence.data.severity,
      delivery: { poll: true }
    })

    const server = createServer({
      name: 'test',
      version: '1.0.0',
      events: [OrderUpdated, jsonEvent]
    })

    await expect(
      server.events.publish(jsonEvent, { data: { severity: 'P1', count: 'not-a-number' } })
    ).rejects.toThrow(/Invalid payload for event json.alert/)

    const badArgs = await sendModern(server, 'events/poll', {
      name: 'json.alert',
      arguments: { severity: 'P9' },
      cursor: null
    })
    expect(badArgs.body.error.code).toBe(ProtocolErrorCode.InvalidParams)

    const unknownEvent = await sendModern(server, 'events/poll', {
      name: 'does.not.exist',
      cursor: null
    })
    expect(unknownEvent.body.error.code).toBe(EventErrorCode.NotFound)
    expect(unknownEvent.body.error.data).toEqual({ kind: 'event' })

    const badCursor = await sendModern(server, 'events/poll', {
      name: 'order.updated',
      arguments: { orderId: 'o1' },
      cursor: 'not-a-valid-cursor'
    })
    expect(badCursor.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
  })
})

describe('MCP Events Beta — direct-pull events/poll', () => {
  it('invokes delivery.poll with validated arguments, cursor, limits, and live HandleContext', async () => {
    const kToken = createContextKey<string | undefined>(undefined, { description: 'token' })
    const seen: Array<{
      args: unknown
      cursor: string | null
      maxEvents?: number
      maxAgeMs?: number
      token?: string
    }> = []

    const RepoActivity = event({
      name: 'repo.activity',
      inputSchema: z.object({ owner: z.string(), repo: z.string() }),
      payloadSchema: z.object({ id: z.string(), actor: z.string() }),
      delivery: {
        poll: {
          handle: async ({ args, cursor, maxEvents, maxAgeMs }, ctx) => {
            const token = ctx.get(kToken)
            seen.push({
              args,
              cursor,
              ...(maxEvents !== undefined && { maxEvents }),
              ...(maxAgeMs !== undefined && { maxAgeMs }),
              ...(token !== undefined && { token })
            })
            return {
              events: [
                {
                  eventId: 'gh_1',
                  timestamp: '2026-12-08T12:00:00.000Z',
                  data: { id: 'gh_1', actor: 'octocat' }
                }
              ],
              cursor: 'gh_cursor_2',
              hasMore: true,
              nextPollMs: 15_000
            }
          }
        }
      }
    })

    const server = createServer({ name: 'github', version: '1.0.0', events: [RepoActivity] })
    const response = await server.fetch(
      modernRequest('events/poll', {
        name: 'repo.activity',
        arguments: { owner: 'cloudflare', repo: 'workers-sdk' },
        cursor: 'gh_cursor_1',
        maxEvents: 10,
        maxAgeMs: 60_000
      }),
      { context: createContext().set(kToken, 'gho_live_token') }
    )
    const body = (await response.json()) as { result: Record<string, unknown> }

    expect(response.status).toBe(200)
    expect(body.result).toEqual({
      resultType: 'complete',
      events: [
        {
          eventId: 'gh_1',
          name: 'repo.activity',
          timestamp: '2026-12-08T12:00:00.000Z',
          data: { id: 'gh_1', actor: 'octocat' }
        }
      ],
      cursor: 'gh_cursor_2',
      truncated: false,
      hasMore: true,
      nextPollMs: 15_000,
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'github', version: '1.0.0' } }
    })
    expect(seen).toEqual([
      {
        args: { owner: 'cloudflare', repo: 'workers-sdk' },
        cursor: 'gh_cursor_1',
        maxEvents: 10,
        maxAgeMs: 60_000,
        token: 'gho_live_token'
      }
    ])

    // Direct-pull events reject publish() at runtime as well as compile time.
    await expect(
      server.events.publish(RepoActivity as never, { data: { id: '1', actor: 'a' } })
    ).rejects.toThrow(/Cannot publish to direct-pull event/)
  })

  it('supports direct-pull delivery.poll object form { handle } with fail-closed auth inside handle', async () => {
    const handlerCalls: Array<unknown> = []
    const authCalls: Array<unknown> = []

    const RepoFeed = event({
      name: 'repo.feed',
      inputSchema: z.object({ repo: z.string(), limit: z.coerce.number().default(5) }),
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: {
          handle: async ({ args }) => {
            authCalls.push(args)
            if (args.repo === 'forbidden') {
              throw new ProtocolError(EventErrorCode.Forbidden, 'Repository access denied')
            }
            handlerCalls.push(args)
            return {
              events: [{ eventId: 'ev_1', data: { id: `${args.repo}:${args.limit}` } }],
              cursor: 'next_1'
            }
          }
        }
      }
    })

    const server = createServer({ name: 'github', version: '1.0.0', events: [RepoFeed] })

    // Invalid args fail validation BEFORE authorize or handler run
    const invalid = await sendModern(server, 'events/poll', {
      name: 'repo.feed',
      arguments: { repo: 123 },
      cursor: null
    })
    expect(invalid.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    expect(authCalls).toEqual([])
    expect(handlerCalls).toEqual([])

    // Denied by authorize -> -32024 with reason, handler NOT called
    const denied = await sendModern(server, 'events/poll', {
      name: 'repo.feed',
      arguments: { repo: 'forbidden' },
      cursor: null
    })
    expect(denied.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(denied.body.error.message).toBe('Repository access denied')
    expect(authCalls).toEqual([{ repo: 'forbidden', limit: 5 }])
    expect(handlerCalls).toEqual([])

    // Allowed -> handler runs with validated args
    const allowed = await sendModern(server, 'events/poll', {
      name: 'repo.feed',
      arguments: { repo: 'mcp' },
      cursor: null
    })
    expect(allowed.status).toBe(200)
    expect(allowed.body.result.events[0].data).toEqual({ id: 'mcp:5' })
    expect(handlerCalls).toEqual([{ repo: 'mcp', limit: 5 }])

    // Direct-pull { handler, authorize } still rejects publish() at runtime
    await expect(server.events.publish(RepoFeed as never, { data: { id: '1' } })).rejects.toThrow(
      /Cannot publish to direct-pull event/
    )
  })
})

describe('MCP Events Beta — authorize, stepUp, principalOf & revoke', () => {
  it('validates inputSchema before calling delivery.poll.authorize and handles allow, deny, reason, ProtocolError, fail-closed errors, and thrown Response', async () => {
    let mode:
      | 'allow-bool'
      | 'allow-obj'
      | 'deny-bool'
      | 'deny-obj'
      | 'deny-reason'
      | 'throw-protocol'
      | 'throw-error'
      | 'throw-response' = 'allow-bool'
    const seenArgs: Array<unknown> = []

    const Protected = event({
      name: 'secret.event',
      inputSchema: z.object({ tenant: z.string(), tier: z.number().default(1) }),
      payloadSchema: z.object({ tenant: z.string() }),
      matches: ({ args, occurrence }) => args.tenant === occurrence.data.tenant,
      delivery: {
        poll: {
          authorize: async ({ args }) => {
            seenArgs.push(args)
            switch (mode) {
              case 'allow-bool':
                return true
              case 'allow-obj':
                return { allow: true }
              case 'deny-bool':
                return false
              case 'deny-obj':
                return { allow: false }
              case 'deny-reason':
                return { allow: false, reason: 'Tenant mismatch' }
              case 'throw-protocol':
                throw new ProtocolError(EventErrorCode.ResourceExhausted, 'Too many polls')
              case 'throw-error':
                throw new Error('secret internal database details')
              case 'throw-response':
                throw new Response('Step-up needed', {
                  status: 403,
                  headers: {
                    'www-authenticate': 'Bearer error="insufficient_scope", scope="alerts:read"'
                  }
                })
            }
          }
        }
      }
    })

    const server = createServer({ name: 'auth-test', version: '1.0.0', events: [Protected] })

    // Invalid arguments fail validation (-32602) BEFORE delivery.poll.authorize is invoked
    const invalidArgs = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 42 },
      cursor: null
    })
    expect(invalidArgs.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    expect(seenArgs).toEqual([])

    // Empty string cursor fails params schema validation (-32602) BEFORE delivery.poll.authorize is invoked
    const emptyCursor = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 'a' },
      cursor: ''
    })
    expect(emptyCursor.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    expect(seenArgs).toEqual([])

    // Empty params.name falls through routing middleware to params schema validation (-32602), not -32020
    const emptyName = await sendModern(
      server,
      'events/poll',
      { name: '', cursor: null },
      { mcpName: null }
    )
    expect(emptyName.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    expect(seenArgs).toEqual([])

    mode = 'allow-bool'
    expect(
      (
        await sendModern(server, 'events/poll', {
          name: 'secret.event',
          arguments: { tenant: 'a' },
          cursor: null
        })
      ).body.result.events
    ).toEqual([])
    expect(seenArgs).toEqual([{ tenant: 'a', tier: 1 }])

    mode = 'allow-obj'
    expect(
      (
        await sendModern(server, 'events/poll', {
          name: 'secret.event',
          arguments: { tenant: 'a' },
          cursor: null
        })
      ).body.result.events
    ).toEqual([])

    mode = 'deny-bool'
    const denied1 = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(denied1.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(denied1.body.error.message).toBe('Forbidden')

    mode = 'deny-obj'
    const denied2 = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(denied2.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(denied2.body.error.message).toBe('Forbidden')

    mode = 'deny-reason'
    const denied3 = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(denied3.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(denied3.body.error.message).toBe('Tenant mismatch')

    mode = 'throw-protocol'
    const protoErr = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(protoErr.body.error.code).toBe(EventErrorCode.ResourceExhausted)
    expect(protoErr.body.error.message).toBe('Too many polls')

    mode = 'throw-error'
    const failedClosed = await sendModern(server, 'events/poll', {
      name: 'secret.event',
      arguments: { tenant: 'a' },
      cursor: null
    })
    expect(failedClosed.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(failedClosed.body.error.message).not.toContain('secret internal database details')

    mode = 'throw-response'
    const stepUpResp = await server.fetch(
      modernRequest('events/poll', {
        name: 'secret.event',
        arguments: { tenant: 'a' },
        cursor: null
      })
    )
    expect(stepUpResp.status).toBe(403)
    expect(stepUpResp.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="alerts:read"'
    )
    expect(await stepUpResp.text()).toBe('Step-up needed')
  })

  it.each(['server', 'extension'])(
    'returns HTTP challenges without exposing tool errors via %s',
    async (adapter) => {
      const spec = event({
        name: 'alerts.secure',
        payloadSchema: z.object({}),
        delivery: { poll: { authorize: (_, ctx) => stepUp(ctx, ['alerts:read']) } }
      })
      const direct = event({
        name: 'alerts.direct',
        payloadSchema: z.object({}),
        delivery: { poll: { handle: (_, ctx) => stepUp(ctx, ['alerts:read']) } }
      })
      const events = [spec, direct]
      const server = createServer({ name: 'secured', version: '1', events })
      const extension = createEventsExtension({ events })
      const send = (context: ReturnType<typeof withPrincipal>, name: string = spec.name) => {
        const request = modernRequest('events/poll', { name, cursor: null })
        return adapter === 'server'
          ? server.fetch(request, { context })
          : extension.handleRequest(request, { context }, (ext, req) =>
              createMcpHandler(
                () => new McpServer({ name: 'secured', version: '1' }, { extensions: [ext] }),
                { responseMode: 'json' }
              ).fetch(req)
            )
      }
      const toolClient = oauthContext({
        auth: {
          token: 'tok',
          audience: 'https://mcp.example.com/mcp',
          scope: [],
          clientId: 'https://chatgpt.com/oauth/codex/client.json'
        }
      })
      expect(() => stepUp(toolClient, ['alerts:read'])).toThrow(ToolError)
      const directResponse = await send(toolClient, direct.name)
      expect(directResponse.status).toBe(403)
      expect(directResponse.headers.get('www-authenticate')).toContain('insufficient_scope')
      const provider = await send(toolClient)
      expect(provider.status).toBe(403)
      expect(provider.headers.get('www-authenticate')).toContain('insufficient_scope')
      const header = 'Bearer error="insufficient_scope", scope="alerts:read"'
      const custom = await send(
        withAuth({
          onStepUp: () => new ToolError('private', { _meta: { 'mcp/www_authenticate': [header] } })
        })
      )
      expect(custom.status).toBe(403)
      expect(custom.headers.get('www-authenticate')).toBe(header)
      expect(await custom.text()).toBe('')
      const unrelated = await send(withAuth({ onStepUp: () => new ToolError('private') }))
      expect(await unrelated.json()).toMatchObject({
        error: { code: -32_603, message: 'Internal error' }
      })
    }
  )

  it('preserves stepUp(ctx) Response without inferring a principal with createResourceAuth', async () => {
    const RESOURCE = 'https://mcp.example.com/mcp'
    const observedPrincipals: Array<string | undefined> = []
    const baseRuntime = memoryEventRuntime()
    const spyRuntime: EventRuntime = {
      publish: (input) => baseRuntime.publish(input),
      poll: (input: RuntimePollInput) => {
        observedPrincipals.push(input.principal)
        return baseRuntime.poll(input)
      },
      revoke: (input) => baseRuntime.revoke(input)
    }

    const Alerts = event({
      name: 'alerts.fired',
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: {
          authorize: (_input, ctx) => {
            if (!authOf(ctx)?.scopes.includes('alerts:read')) {
              stepUp(ctx, ['alerts:read'], 'Reading alerts requires alerts:read')
            }
            return true
          }
        }
      }
    })

    const DirectAlerts = event({
      name: 'alerts.direct',
      payloadSchema: z.object({ token: z.string() }),
      delivery: {
        poll: {
          handle: (_req, ctx) => ({
            events: [{ eventId: '1', data: { token: accessToken(ctx) } }],
            cursor: null
          })
        }
      }
    })

    const server = createServer({
      name: 'oauth-events',
      version: '1.0.0',
      events: [Alerts, DirectAlerts],
      eventRuntime: spyRuntime
    })

    const expiresAt = Math.floor(Date.now() / 1000) + 120
    const auth = createResourceAuth({
      resource: RESOURCE,
      authorizationServers: ['https://issuer.example.com'],
      scopes: ['read:user', 'alerts:read'],
      requiredScopes: ['read:user'],
      validateToken: () => async (_resource, token) => ({
        audience: RESOURCE,
        scope: token === 'full' ? ['read:user', 'alerts:read'] : ['read:user'],
        userId: 'alice',
        clientId: 'test-client',
        expiresAt,
        props: tokenProps({ accessToken: 'upstream-tok', tokenType: 'bearer', raw: {} })
      })
    })
    const worker = {
      async fetch(req: Request) {
        const result = await auth.authenticate(req, {})
        if (!result.ok) {
          return result.response
        }
        expect(result.auth.expiresAt).toBe(expiresAt)
        return server.fetch(req, { context: result.context })
      }
    }
    const req1 = modernRequest(
      'events/poll',
      { name: 'alerts.fired', cursor: null },
      { headers: { authorization: 'Bearer minimal' } }
    )
    const res1 = await worker.fetch(new Request(RESOURCE, req1))
    expect(res1.status).toBe(403)
    expect(res1.headers.get('www-authenticate')).toContain('insufficient_scope')
    expect(res1.headers.get('www-authenticate')).toContain('alerts:read')

    // 2. Token with alerts:read -> allowed, but userId does not establish ownership

    const req2 = modernRequest(
      'events/poll',
      { name: 'alerts.fired', cursor: null },
      { headers: { authorization: 'Bearer full' } }
    )
    const res2 = await worker.fetch(new Request(RESOURCE, req2))
    expect(res2.status).toBe(200)
    expect(observedPrincipals).toEqual([undefined])

    // 3. Direct-pull event accesses live upstream token via accessToken(ctx)
    const req3 = modernRequest(
      'events/poll',
      { name: 'alerts.direct', cursor: null },
      { headers: { authorization: 'Bearer full' } }
    )
    const res3 = await worker.fetch(new Request(RESOURCE, req3))
    expect(res3.status).toBe(200)
    expect(
      ((await res3.json()) as { result: { events: Array<{ data: { token: string } }> } }).result
        .events[0]?.data.token
    ).toBe('upstream-tok')
  })

  it('uses an explicit principal and forwards server.events.revoke to EventRuntime', async () => {
    const polls: Array<string | undefined> = []
    const revokes: Array<RuntimeRevokeInput> = []
    const base = memoryEventRuntime()
    const runtime: EventRuntime = {
      publish: (input) => base.publish(input),
      poll: (input) => {
        polls.push(input.principal)
        return base.poll(input)
      },
      revoke: async (input) => {
        revokes.push(input)
        return { revokedCount: 2 }
      }
    }

    const Ping = event({
      name: 'system.ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })

    const server = createServer({
      name: 'custom-principal',
      version: '1.0.0',
      events: [Ping],
      eventRuntime: runtime
    })

    const res = await server.fetch(
      modernRequest('events/poll', { name: 'system.ping', cursor: null }),
      {
        context: withPrincipal('acct_42')
      }
    )
    expect(res.status).toBe(200)
    expect(polls).toEqual(['acct_42'])

    const revoke1 = await server.events.revoke({
      principal: 'acct_42',
      event: Ping,
      reason: 'Access revoked'
    })
    expect(revoke1).toEqual({ revokedCount: 2 })
    const revoke2 = await server.events.revoke({ principal: 'acct_42' })
    expect(revoke2).toEqual({ revokedCount: 2 })
    expect(revokes).toEqual([
      { principal: 'acct_42', event: 'system.ping', reason: 'Access revoked' },
      { principal: 'acct_42' }
    ])
  })

  it('never treats OAuth or SDK identifiers as principals', async () => {
    const observedPrincipals: Array<string | undefined> = []
    const base = memoryEventRuntime()
    const spyRuntime: EventRuntime = {
      publish: (input) => base.publish(input),
      poll: (input) => {
        observedPrincipals.push(input.principal)
        return base.poll(input)
      },
      revoke: (input) => base.revoke(input)
    }

    const Ping = event({
      name: 'system.ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })

    // 1. createServer with OAuth metadata only
    const server = createServer({
      name: 'principal-norm',
      version: '1.0.0',
      events: [Ping],
      eventRuntime: spyRuntime
    })

    await server.fetch(modernRequest('events/poll', { name: 'system.ping', cursor: null }), {
      context: withAuth({ auth: { scopes: [], userId: '', clientId: 'client_fallback' } })
    })
    await server.fetch(modernRequest('events/poll', { name: 'system.ping', cursor: null }), {
      context: withAuth({ auth: { scopes: [], userId: '', clientId: '' } })
    })
    expect(observedPrincipals).toEqual([undefined, undefined])

    // 2. SDK authInfo bridging in createEventsExtension
    observedPrincipals.length = 0
    const eventsExt = createEventsExtension({ events: [Ping], eventRuntime: spyRuntime })
    const callWithAuthInfo = (authInfo: {
      token: string
      clientId: string
      scopes: Array<string>
      extra?: Record<string, unknown>
    }) =>
      eventsExt.handleRequest(
        modernRequest('events/poll', { name: 'system.ping', cursor: null }),
        (ext, req) =>
          createMcpHandler(
            () => new McpServer({ name: 'sdk-auth-host', version: '1.0.0' }, { extensions: [ext] }),
            { responseMode: 'json' }
          ).fetch(req, { authInfo })
      )

    await callWithAuthInfo({
      token: 'tok',
      clientId: 'client_1',
      scopes: [],
      extra: { userId: 'alice', sub: 'subject' }
    })
    await callWithAuthInfo({ token: 'tok', clientId: 'client_2', scopes: [] })

    expect(observedPrincipals).toEqual([undefined, undefined])
  })

  it('bridges finite authInfo.expiresAt onto authOf(ctx) in createEventsExtension', async () => {
    const observedExpiries: Array<number | undefined> = []
    const Ping = event({
      name: 'system.ping_expiry',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        poll: {
          authorize(_input, ctx) {
            expect(principalOf(ctx)).toBe('account:42')
            observedExpiries.push(authOf(ctx)?.expiresAt)
            return true
          }
        }
      }
    })

    const eventsExt = createEventsExtension({ events: [Ping] })
    const callWithExpiry = (expiresAt?: number) =>
      eventsExt.handleRequest(
        modernRequest('events/poll', { name: 'system.ping_expiry', cursor: null }),
        { context: withPrincipal('account:42') },
        (ext, req) =>
          createMcpHandler(
            () =>
              new McpServer({ name: 'sdk-auth-expiry', version: '1.0.0' }, { extensions: [ext] }),
            { responseMode: 'json' }
          ).fetch(req, {
            authInfo: {
              token: 'tok',
              clientId: 'c1',
              scopes: [],
              ...(expiresAt !== undefined && { expiresAt })
            }
          })
      )

    await callWithExpiry(1_800_000_000)
    await callWithExpiry(undefined)
    await callWithExpiry(Number.NaN)
    await callWithExpiry(Number.POSITIVE_INFINITY)

    expect(observedExpiries).toEqual([1_800_000_000, undefined, undefined, undefined])
  })
})

describe('MCP Events Beta — HTTP routing header validation (-32020)', () => {
  const RegionEvent = event({
    name: 'region.alert',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'string', 'x-mcp-header': 'Region' },
        severity: { type: ['string', 'null'], 'x-mcp-header': 'Severity' }
      },
      required: ['region']
    },
    payloadSchema: {
      type: 'object',
      properties: { region: { type: 'string' } }
    },
    matches: ({ args, occurrence }) => args.region === occurrence.data.region,
    delivery: { poll: true }
  })

  const server = createServer({ name: 'headers-test', version: '1.0.0', events: [RegionEvent] })

  it('rejects Mcp-Name on events/list with HTTP 400 and -32020', async () => {
    const res = await sendModern(server, 'events/list', {}, { mcpName: 'region.alert' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe(EventErrorCode.HeaderMismatch)
  })

  it('rejects missing or mismatched Mcp-Name on events/poll with HTTP 400 and -32020', async () => {
    const missing = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { mcpName: null, headers: { 'mcp-param-region': 'us-west1' } }
    )
    expect(missing.status).toBe(400)
    expect(missing.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const mismatch = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { mcpName: 'wrong.event', headers: { 'mcp-param-region': 'us-west1' } }
    )
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const badBase64 = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { mcpName: '=?base64?!!!invalid!!!?=', headers: { 'mcp-param-region': 'us-west1' } }
    )
    expect(badBase64.status).toBe(400)
    expect(badBase64.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Valid Base64 sentinel Mcp-Name succeeds!
    const validBase64 = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { mcpName: base64Sentinel('region.alert'), headers: { 'mcp-param-region': 'us-west1' } }
    )
    expect(validBase64.status).toBe(200)
    expect(validBase64.body.result.events).toEqual([])
  })

  it('rejects missing or mismatched Mcp-Method with HTTP 400 and -32020 (even when params are invalid)', async () => {
    const mismatch = await sendModern(server, 'events/list', {}, { mcpMethod: 'events/poll' })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const missing = await sendModern(server, 'events/list', {}, { mcpMethod: null })
    expect(missing.status).toBe(400)
    expect(missing.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Mismatched Mcp-Method + invalid params must still return HTTP 400 -32020, not -32602.
    const mismatchWithInvalidParams = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', maxEvents: -1 },
      { mcpMethod: 'events/list', mcpName: 'region.alert' }
    )
    expect(mismatchWithInvalidParams.status).toBe(400)
    expect(mismatchWithInvalidParams.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Mismatched Mcp-Name + invalid params on events/poll must return HTTP 400 -32020 before params validation.
    const nameMismatchWithInvalidParams = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', maxEvents: -1 },
      { mcpName: 'other.event' }
    )
    expect(nameMismatchWithInvalidParams.status).toBe(400)
    expect(nameMismatchWithInvalidParams.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Present Mcp-Name + invalid cursor type on events/list must return HTTP 400 -32020 before params validation.
    const listNameWithInvalidParams = await sendModern(
      server,
      'events/list',
      { cursor: 12_345 },
      { mcpName: 'region.alert' }
    )
    expect(listNameWithInvalidParams.status).toBe(400)
    expect(listNameWithInvalidParams.body.error.code).toBe(EventErrorCode.HeaderMismatch)
  })

  it('validates x-mcp-header Mcp-Param-* headers on events/poll', async () => {
    const missingParam = await sendModern(server, 'events/poll', {
      name: 'region.alert',
      arguments: { region: 'us-west1' },
      cursor: null
    })
    expect(missingParam.status).toBe(400)
    expect(missingParam.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    const mismatchParam = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { headers: { 'mcp-param-region': 'eu-central1' } }
    )
    expect(mismatchParam.status).toBe(400)
    expect(mismatchParam.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Present Mcp-Param-* header when body argument is omitted -> HTTP 400 -32020.
    const headerWhenOmitted = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { headers: { 'mcp-param-region': 'us-west1', 'mcp-param-severity': 'P1' } }
    )
    expect(headerWhenOmitted.status).toBe(400)
    expect(headerWhenOmitted.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Present Mcp-Param-* header when body argument is null -> HTTP 400 -32020.
    const headerWhenNull = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1', severity: null }, cursor: null },
      { headers: { 'mcp-param-region': 'us-west1', 'mcp-param-severity': 'P1' } }
    )
    expect(headerWhenNull.status).toBe(400)
    expect(headerWhenNull.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // Absent Mcp-Param-* header when optional body argument is null -> 200 OK.
    const absentWhenNull = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1', severity: null }, cursor: null },
      { headers: { 'mcp-param-region': 'us-west1' } }
    )
    expect(absentWhenNull.status).toBe(200)
    expect(absentWhenNull.body.result.events).toEqual([])

    const matchingParam = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: 'us-west1' }, cursor: null },
      { headers: { 'mcp-param-region': 'us-west1' } }
    )
    expect(matchingParam.status).toBe(200)
    expect(matchingParam.body.result.events).toEqual([])
  })

  it('rejects overlapping base64 sentinel "=?base64?=" and ignores Object.prototype keys in valueAtPath', async () => {
    // Direct unit checks
    expect(decodeMcpHeaderValue('=?base64?=')).toBeUndefined()
    expect(decodeMcpHeaderValue('=?base64??=')).toBe('')
    expect(valueAtPath({}, ['toString'])).toBeUndefined()
    expect(valueAtPath({}, ['constructor'])).toBeUndefined()
    expect(valueAtPath({}, ['__proto__'])).toBeUndefined()
    expect(valueAtPath(Object.create({ inherited: 'x' }), ['inherited'])).toBeUndefined()
    expect(valueAtPath({ nested: { own: 'ok' } }, ['nested', 'own'])).toBe('ok')

    // End-to-end: '=?base64?=' must be rejected with HTTP 400 -32020 even when body value is ""
    const overlappingSentinel = await sendModern(
      server,
      'events/poll',
      { name: 'region.alert', arguments: { region: '' }, cursor: null },
      { headers: { 'mcp-param-region': '=?base64?=' } }
    )
    expect(overlappingSentinel.status).toBe(400)
    expect(overlappingSentinel.body.error.code).toBe(EventErrorCode.HeaderMismatch)

    // End-to-end: prototype keys in x-mcp-header paths are treated as absent
    const ProtoEvent = event({
      name: 'proto.event',
      inputSchema: {
        type: 'object',
        properties: {
          toString: { type: 'string', 'x-mcp-header': 'ToString' }
        }
      },
      payloadSchema: { type: 'object', properties: {} },
      matches: () => true,
      delivery: { poll: true }
    })
    const protoServer = createServer({ name: 'proto-test', version: '1.0.0', events: [ProtoEvent] })

    const absentProto = await sendModern(protoServer, 'events/poll', {
      name: 'proto.event',
      arguments: {},
      cursor: null
    })
    expect(absentProto.status).toBe(200)

    const headerWithAbsentProto = await sendModern(
      protoServer,
      'events/poll',
      { name: 'proto.event', arguments: {}, cursor: null },
      { headers: { 'mcp-param-tostring': 'anything' } }
    )
    expect(headerWithAbsentProto.status).toBe(400)
    expect(headerWithAbsentProto.body.error.code).toBe(EventErrorCode.HeaderMismatch)
    expect(headerWithAbsentProto.body.error.message).toContain('is absent in the body')
  })
})

describe('MCP Events Beta — createEventsExtension & handleRequest', () => {
  it('supports eventsExt.handleRequest(...) with stepUp 403 WWW-Authenticate capture, SEP-2243 400 capture, and normal poll', async () => {
    const kScope = createContextKey<string | undefined>(undefined, { description: 'scope' })
    const observedPrincipals: Array<string | undefined> = []

    const baseRuntime = memoryEventRuntime()
    const spyRuntime: EventRuntime = {
      publish: (input) => baseRuntime.publish(input),
      poll: (input) => {
        observedPrincipals.push(input.principal)
        return baseRuntime.poll(input)
      },
      revoke: (input) => baseRuntime.revoke(input)
    }

    const Alert = event({
      name: 'alert.raised',
      inputSchema: z.object({ project: z.string() }),
      payloadSchema: z.object({ project: z.string(), level: z.string() }),
      matches: ({ args, occurrence }) => args.project === occurrence.data.project,
      delivery: {
        poll: {
          authorize: ({ args }, ctx) => {
            if (ctx.get(kScope) !== 'alerts:read') {
              throw new Response('Insufficient scope', {
                status: 403,
                headers: {
                  'www-authenticate': `Bearer error="insufficient_scope", scope="alerts:read", resource="${args.project}"`
                }
              })
            }
            return true
          }
        }
      }
    })

    const eventsExt = createEventsExtension({
      events: [Alert],
      eventRuntime: spyRuntime
    })

    const fetchWithHandleRequest = (
      request: Request,
      options?: { readonly context?: ReturnType<typeof createContext> }
    ) =>
      eventsExt.handleRequest(request, options, (ext) =>
        createMcpHandler(
          () => new McpServer({ name: 'raw-sdk-host', version: '1.0.0' }, { extensions: [ext] }),
          { responseMode: 'json' }
        ).fetch(request)
      )

    // 1. Step-up 403 WWW-Authenticate Response is captured and returned directly
    const stepUpReq = modernRequest('events/poll', {
      name: 'alert.raised',
      arguments: { project: 'proj-alpha' },
      cursor: null
    })
    const stepUpRes = await fetchWithHandleRequest(stepUpReq, {
      context: withPrincipal('user_1').set(kScope, 'basic')
    })
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="alerts:read", resource="proj-alpha"'
    )
    expect(await stepUpRes.text()).toBe('Insufficient scope')
    expect(observedPrincipals).toEqual([])

    // 2. SEP-2243 HTTP 400 -32020 Response is captured and returned with status 400
    const badHeaderReq = modernRequest(
      'events/poll',
      { name: 'alert.raised', arguments: { project: 'proj-alpha' }, cursor: null },
      { mcpName: 'wrong.event' }
    )
    const badHeaderRes = await fetchWithHandleRequest(badHeaderReq, undefined)
    expect(badHeaderRes.status).toBe(400)
    const badHeaderBody = (await badHeaderRes.json()) as { error: { code: number } }
    expect(badHeaderBody.error.code).toBe(EventErrorCode.HeaderMismatch)

    // 3. Authorized poll succeeds, publishes & delivers matching occurrence, and resolves principal
    const initReq = modernRequest('events/poll', {
      name: 'alert.raised',
      arguments: { project: 'proj-alpha' },
      cursor: null
    })
    const ctxValues = withPrincipal('user_1').set(kScope, 'alerts:read')
    const initRes = await fetchWithHandleRequest(initReq, { context: ctxValues })
    expect(initRes.status).toBe(200)
    const initBody = (await initRes.json()) as {
      result: { cursor: string; events: Array<unknown> }
    }
    expect(initBody.result.events).toEqual([])
    expect(observedPrincipals).toEqual(['user_1'])

    await eventsExt.events.publish(Alert, {
      eventId: 'a1',
      data: { project: 'proj-alpha', level: 'critical' }
    })

    const nextReq = modernRequest('events/poll', {
      name: 'alert.raised',
      arguments: { project: 'proj-alpha' },
      cursor: initBody.result.cursor
    })
    const nextRes = await fetchWithHandleRequest(nextReq, { context: ctxValues })
    expect(nextRes.status).toBe(200)
    const nextBody = (await nextRes.json()) as {
      result: { events: Array<{ eventId: string; data: { level: string } }> }
    }
    expect(nextBody.result.events).toHaveLength(1)
    expect(nextBody.result.events[0]?.eventId).toBe('a1')
    expect(nextBody.result.events[0]?.data.level).toBe('critical')

    // 4. Only handleRequest and events are exposed (legacy .extension and .forRequest are removed)
    expect('extension' in eventsExt).toBe(false)
    expect('forRequest' in eventsExt).toBe(false)
  })

  it('supports the 2-arg handleRequest(request, (ext, req) => ...) overload forwarding request', async () => {
    const Protected = event({
      name: 'twoarg.alert',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        poll: {
          authorize: () => {
            throw new Response('Challenge', {
              status: 403,
              headers: {
                'www-authenticate': 'Bearer error="insufficient_scope", scope="twoarg:read"'
              }
            })
          }
        }
      }
    })
    const Open = event({
      name: 'twoarg.open',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })

    const eventsExt = createEventsExtension({ events: [Protected, Open] })
    const forwarded: Array<Request> = []

    // 1. Normal poll through 2-arg overload
    const openReq = modernRequest('events/poll', { name: 'twoarg.open', cursor: null })
    const openRes = await eventsExt.handleRequest(openReq, (ext, req) => {
      forwarded.push(req)
      return createMcpHandler(
        () => new McpServer({ name: 'two-arg-host', version: '1.0.0' }, { extensions: [ext] }),
        { responseMode: 'json' }
      ).fetch(req)
    })
    expect(forwarded[0]).toBe(openReq)
    expect(openRes.status).toBe(200)
    const openBody = (await openRes.json()) as { result: { events: Array<unknown> } }
    expect(openBody.result.events).toEqual([])

    // 2. Thrown 403 Response intercepted through 2-arg overload
    const deniedReq = modernRequest('events/poll', { name: 'twoarg.alert', cursor: null })
    const deniedRes = await eventsExt.handleRequest(deniedReq, (ext, req) => {
      forwarded.push(req)
      return createMcpHandler(
        () => new McpServer({ name: 'two-arg-host', version: '1.0.0' }, { extensions: [ext] }),
        { responseMode: 'json' }
      ).fetch(req)
    })
    expect(forwarded[1]).toBe(deniedReq)
    expect(deniedRes.status).toBe(403)
    expect(deniedRes.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="twoarg:read"'
    )
    expect(await deniedRes.text()).toBe('Challenge')
  })
})

describe('MCP Events Beta — onCall telemetry observer', () => {
  it('observes ok, ProtocolError, and CallbackEndpointError calls with safe metadata on createEventsExtension', async () => {
    let clock = 1_700_000_000_000
    let verifyStatus = 200
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({
      now: () => clock,
      fetch: async (req) => {
        if (verifyStatus !== 200) {
          return new Response('bad challenge', { status: verifyStatus })
        }
        return hook.handler(req)
      }
    })

    const ObservedEvent = event({
      name: 'obs.order',
      inputSchema: z.object({ secretFilter: z.string() }),
      payloadSchema: z.object({ secretFilter: z.string() }),
      matches: ({ args, occurrence }) => args.secretFilter === occurrence.data.secretFilter,
      delivery: {
        poll: {
          authorize: ({ args }) => {
            clock += 7
            return args.secretFilter !== 'forbidden'
          }
        },
        webhook: true
      }
    })

    const observedCalls: Array<{ info: EventCallInfo; actor: string | undefined }> = []
    const obsExt = createEventsExtension({
      events: [ObservedEvent],
      eventRuntime: runtime,
      onCall: (info, ctx) => {
        observedCalls.push({ info, actor: principalOf(ctx) })
      }
    })
    const callObs = (req: Request, principal: string) =>
      obsExt.handleRequest(req, { context: withPrincipal(principal) }, (serverExt, forwarded) =>
        createMcpHandler(
          () =>
            new McpServer({ name: 'obs-server', version: '1.0.0' }, { extensions: [serverExt] }),
          { responseMode: 'json' }
        ).fetch(forwarded)
      )

    // 1. events/list ok (no eventName)
    await callObs(modernRequest('events/list'), 'alice')
    expect(observedCalls.at(-1)).toEqual({
      info: { method: 'events/list', outcome: 'ok', durationMs: 0 },
      actor: 'alice'
    })

    // 2. events/poll ok (records durationMs and never exposes args/url/secret)
    await callObs(
      modernRequest('events/poll', {
        name: 'obs.order',
        arguments: { secretFilter: 'top-secret' },
        cursor: null
      }),
      'alice'
    )
    const pollOk = observedCalls.at(-1)!
    expect(pollOk.info).toEqual({
      method: 'events/poll',
      eventName: 'obs.order',
      outcome: 'ok',
      durationMs: 7
    })
    expect(JSON.stringify(pollOk.info)).not.toContain('top-secret')

    // 3. events/poll denied -> outcome: 'error', errorCode: -32024
    await callObs(
      modernRequest('events/poll', {
        name: 'obs.order',
        arguments: { secretFilter: 'forbidden' },
        cursor: null
      }),
      'bob'
    )
    expect(observedCalls.at(-1)).toEqual({
      info: {
        method: 'events/poll',
        eventName: 'obs.order',
        outcome: 'error',
        errorCode: EventErrorCode.Forbidden,
        durationMs: 7
      },
      actor: 'bob'
    })

    // 4. events/subscribe verification failure -> outcome: 'error', errorCode: -32027, callbackErrorReason: 'challenge_failed'
    verifyStatus = 500
    await callObs(
      modernRequest('events/subscribe', {
        name: 'obs.order',
        arguments: { secretFilter: 'ok' },
        delivery: { mode: 'webhook', url: 'https://obs.example.com/hook', secret: SECRET_A }
      }),
      'alice'
    )
    const subErr = observedCalls.at(-1)!
    expect(subErr.info).toEqual({
      method: 'events/subscribe',
      eventName: 'obs.order',
      outcome: 'error',
      errorCode: EventErrorCode.CallbackEndpointError,
      callbackErrorReason: 'challenge_failed',
      durationMs: 0
    })
    expect(JSON.stringify(subErr.info)).not.toContain('obs.example.com')
    expect(JSON.stringify(subErr.info)).not.toContain(SECRET_A)

    // 5. Observer errors (sync throw and async rejection) and slow observers never fail or delay RPC responses
    let mode: 'sync-throw' | 'async-reject' | 'slow' = 'sync-throw'
    let releaseSlow!: () => void
    const slowBlocker = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const ext = createEventsExtension({
      events: [ObservedEvent],
      onCall: () => {
        if (mode === 'sync-throw') {
          throw new Error('observer sync failure')
        }
        if (mode === 'async-reject') {
          return Promise.reject(new Error('observer async failure'))
        }
        return slowBlocker
      }
    })

    for (const nextMode of ['sync-throw', 'async-reject', 'slow'] as const) {
      mode = nextMode
      const res = await ext.handleRequest(modernRequest('events/list'), (serverExt, req) =>
        createMcpHandler(
          () => new McpServer({ name: 'obs-ext', version: '1.0.0' }, { extensions: [serverExt] }),
          { responseMode: 'json' }
        ).fetch(req)
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as { result: { events: Array<unknown> } }
      expect(body.result.events).toHaveLength(1)
    }
    releaseSlow()
  })
})
