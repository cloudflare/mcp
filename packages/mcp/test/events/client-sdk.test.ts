// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion */
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  ProtocolErrorCode
} from '@modelcontextprotocol/server'
import { createServer, tool, withPrincipal } from '../../src/index.js'
import { EVENTS_EXTENSION_ID, event } from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { SECRET_A, createEchoWebhookHandler, makeSecret, verifySig } from './helpers.js'

const EventsListResultSchema = z.object({
  events: z.array(
    z.object({
      name: z.string(),
      delivery: z.array(z.string())
    })
  )
})

const EventsPollResultSchema = z.object({
  events: z.array(
    z.object({
      eventId: z.string(),
      name: z.string(),
      timestamp: z.string(),
      data: z.record(z.string(), z.unknown())
    })
  ),
  cursor: z.string().nullable(),
  hasMore: z.boolean()
})

const EventsSubscribeResultSchema = z.object({
  id: z.string(),
  cursor: z.string().nullable(),
  refreshBefore: z.string().optional(),
  truncated: z.boolean().optional()
})

const EventsUnsubscribeResultSchema = z.object({})

describe('MCP Events Beta — @modelcontextprotocol/client StreamableHTTPClientTransport smoke test', () => {
  const clients: Array<Client> = []

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.close().catch(() => {})
    }
  })

  it('completes tools + events/list + events/poll + events/subscribe + events/unsubscribe over real StreamableHTTPClientTransport with Mcp-Method/Mcp-Name header mirroring', async () => {
    const PingTool = tool({
      name: 'ping',
      handle: () => ({ content: [{ type: 'text', text: 'pong' }] })
    })

    const OrderUpdated = event({
      name: 'order.updated',
      inputSchema: z.object({ orderId: z.string() }),
      payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
      matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
      delivery: { poll: true, push: true, webhook: true }
    })

    const echo = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: echo.handler })
    const server = createServer({
      name: 'sdk-smoke-server',
      version: '1.0.0',
      tools: [PingTool],
      events: [OrderUpdated],
      eventRuntime: runtime
    })

    const observedSdkHeaders: Array<{
      readonly method: string
      readonly contentType: string | null
      readonly accept: string | null
      readonly protocolVersion: string | null
    }> = []

    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: async (input, init) => {
        const original = new Request(input, init)
        if (original.method !== 'POST') {
          return server.fetch(original, { context: withPrincipal('alice') })
        }

        const rawText = await original.text()
        const headers = new Headers(original.headers)
        let bodyToSend = rawText

        try {
          const parsed = JSON.parse(rawText) as {
            method?: string
            params?: Record<string, unknown>
          }
          if (typeof parsed.method === 'string' && parsed.method.startsWith('events/')) {
            // Mirror SEP-2243 routing headers and modern protocol metadata for events/* calls
            headers.set('mcp-protocol-version', '2026-07-28')
            headers.set('mcp-method', parsed.method)
            const eventName = parsed.params?.name
            if (typeof eventName === 'string' && eventName.length > 0) {
              headers.set('mcp-name', eventName)
            }
            const nextParams = {
              ...parsed.params,
              _meta: {
                ...(typeof parsed.params?._meta === 'object' &&
                  parsed.params?._meta !== null &&
                  parsed.params._meta),
                [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
                [CLIENT_CAPABILITIES_META_KEY]: {
                  extensions: { [EVENTS_EXTENSION_ID]: {} }
                }
              }
            }
            bodyToSend = JSON.stringify({ ...parsed, params: nextParams })
            observedSdkHeaders.push({
              method: parsed.method,
              contentType: original.headers.get('content-type'),
              accept: original.headers.get('accept'),
              protocolVersion: original.headers.get('mcp-protocol-version')
            })
          }
        } catch {
          // Pass non-JSON bodies through unchanged
        }

        const forwarded = new Request(original.url, {
          method: original.method,
          headers,
          body: bodyToSend
        })
        return server.fetch(forwarded, { context: withPrincipal('alice') })
      }
    })

    const client = new Client({ name: 'sdk-smoke-client', version: '1.0.0' })
    clients.push(client)
    await client.connect(transport)

    // 1. Standard MCP tools work alongside the beta events extension
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['ping'])
    expect((await client.callTool({ name: 'ping' })).content).toEqual([
      { type: 'text', text: 'pong' }
    ])

    // 2. events/list over real Client + StreamableHTTPClientTransport
    const listed = await client.request(
      { method: 'events/list', params: {} },
      EventsListResultSchema
    )
    expect(listed.events).toEqual([
      { name: 'order.updated', delivery: ['poll', 'push', 'webhook'] }
    ])

    // 3. events/poll initial cursor + published event replay
    const poll0 = await client.request(
      {
        method: 'events/poll',
        params: { name: 'order.updated', arguments: { orderId: 'ord-42' }, cursor: null }
      },
      EventsPollResultSchema
    )
    expect(poll0.events).toEqual([])
    expect(poll0.cursor).toBeTruthy()

    await server.events.publish(OrderUpdated, {
      eventId: 'ev-other',
      data: { orderId: 'ord-99', status: 'paid' }
    })
    await server.events.publish(OrderUpdated, {
      eventId: 'ev-42',
      data: { orderId: 'ord-42', status: 'shipped' }
    })

    const poll1 = await client.request(
      {
        method: 'events/poll',
        params: { name: 'order.updated', arguments: { orderId: 'ord-42' }, cursor: poll0.cursor }
      },
      EventsPollResultSchema
    )
    expect(poll1.events.map((e) => ({ eventId: e.eventId, data: e.data }))).toEqual([
      { eventId: 'ev-42', data: { orderId: 'ord-42', status: 'shipped' } }
    ])

    // 4. events/subscribe -> verified webhook delivery -> events/unsubscribe
    const secret = makeSecret(1)
    expect(secret.header).toBe(SECRET_A)
    const sub = await client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.updated',
          arguments: { orderId: 'ord-42' },
          delivery: {
            mode: 'webhook',
            url: 'https://sdk-smoke.example.com/hook',
            secret: secret.header
          }
        }
      },
      EventsSubscribeResultSchema
    )
    expect(sub.id).toMatch(/^sub_/)

    await server.events.publish(OrderUpdated, {
      eventId: 'ev-hook-42',
      data: { orderId: 'ord-42', status: 'delivered' }
    })
    await runtime.flush()
    expect(echo.deliveries).toHaveLength(1)
    expect(echo.deliveries[0]!.json.eventId).toBe('ev-hook-42')
    expect(await verifySig(echo.deliveries[0]!, secret.bytes)).toBe(true)

    const unsub = await client.request(
      {
        method: 'events/unsubscribe',
        params: {
          name: 'order.updated',
          arguments: { orderId: 'ord-42' },
          delivery: { mode: 'webhook', url: 'https://sdk-smoke.example.com/hook' }
        }
      },
      EventsUnsubscribeResultSchema
    )
    expect(unsub).toEqual({})

    // Verify actual headers sent by the SDK StreamableHTTPClientTransport for every events/* call
    expect(observedSdkHeaders.map((h) => h.method)).toEqual([
      'events/list',
      'events/poll',
      'events/poll',
      'events/subscribe',
      'events/unsubscribe'
    ])
    for (const h of observedSdkHeaders) {
      expect(h.contentType).toContain('application/json')
      expect(h.accept).toContain('application/json')
      expect(h.accept).toContain('text/event-stream')
      expect(h.protocolVersion).toBeTruthy()
    }

    // 5. Verify a raw pre-2026-07-28 client without protocol upgrade receives -32601 MethodNotFound on events/list
    const legacyTransport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: (input, init) => server.fetch(new Request(input, init))
    })
    const legacyClient = new Client({ name: 'legacy-client', version: '1.0.0' })
    clients.push(legacyClient)
    await legacyClient.connect(legacyTransport)

    await expect(
      legacyClient.request({ method: 'events/list', params: {} }, EventsListResultSchema)
    ).rejects.toMatchObject({
      code: ProtocolErrorCode.MethodNotFound
    })
  })
})
