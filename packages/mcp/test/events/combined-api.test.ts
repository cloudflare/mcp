/* oxlint-disable typescript/no-unsafe-call */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { EventError, EventErrorCode, event, eventsOf } from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { ToolError, createServer, tool } from '../../src/index.js'
import type { Source } from '../../src/index.js'
import {
  SECRET_A,
  SECRET_B,
  createWorkersFixture,
  mockVerifiedWebhook,
  rpc,
  subscribeWebhook
} from './helpers.js'

describe('Combined Events API (E1 Option A + E2 + E4 + E5 + E6)', () => {
  const orderUpdated = event({
    name: 'order.updated',
    inputSchema: z.object({ orderId: z.string() }),
    payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
    matches: ({ args, event: ev }) => ev.data.orderId === args.orderId,
    delivery: {
      poll: { authorize: () => true },
      push: { authorize: () => true },
      webhook: { authorize: () => true }
    }
  })

  const feedItems = event({
    name: 'feed.items',
    inputSchema: z.object({ mode: z.enum(['ok', 'forbid', 'exhaust', 'toolerr', 'overlimit']) }),
    payloadSchema: z.object({ seq: z.number() }),
    delivery: {
      poll: {
        handle: async ({ args }) => {
          if (args.mode === 'forbid') {
            throw new EventError('forbidden', { data: { reason: 'denied' } })
          }
          if (args.mode === 'exhaust') {
            throw new EventError('resource_exhausted', { data: { retryAfterMs: 1000 } })
          }
          if (args.mode === 'toolerr') {
            throw new ToolError('upstream 500')
          }
          if (args.mode === 'overlimit') {
            return { events: [{ data: { seq: 1 } }, { data: { seq: 2 } }], cursor: 'c1' }
          }
          return { events: [{ data: { seq: 1 } }], cursor: 'c1', nextPollMs: 2000 }
        }
      }
    }
  })

  it('composes Source.events alongside tools + top-level events, enforces eventModes & webhookUrlPolicy, and supports tool-like poll.handle + EventError', async () => {
    const updateOrder = tool({
      name: 'update_order',
      inputSchema: z.object({ orderId: z.string(), status: z.string() }),
      handle: async ({ orderId, status }, ctx) => {
        const res = await eventsOf(ctx).publish(orderUpdated, {
          eventId: `ord:${orderId}:${status}`,
          data: { orderId, status }
        })
        return { content: [{ type: 'text', text: res.eventId }] }
      }
    })

    const ordersSource: Source = { tools: [updateOrder], events: [orderUpdated] }
    const server = createServer({
      name: 'combined',
      version: '1.0.0',
      events: [feedItems],
      sources: [ordersSource],
      webhookUrlPolicy: (url) => url.hostname.endsWith('.allowed.example.com')
    })

    const list = await rpc(server, 'events/list', {}, 'user:a')
    expect(list.result?.events.map((e: { name: string }) => e.name)).toEqual([
      'feed.items',
      'order.updated'
    ])

    // Tool-like poll.handle + EventError + non-challenge ToolError -> InternalError + maxEvents validation
    expect(
      (
        await rpc(
          server,
          'events/poll',
          { name: 'feed.items', arguments: { mode: 'forbid' } },
          'user:a'
        )
      ).error
    ).toMatchObject({ code: EventErrorCode.Forbidden, data: { reason: 'denied' } })
    expect(
      (
        await rpc(
          server,
          'events/poll',
          { name: 'feed.items', arguments: { mode: 'exhaust' } },
          'user:a'
        )
      ).error
    ).toMatchObject({ code: EventErrorCode.ResourceExhausted })
    expect(
      (
        await rpc(
          server,
          'events/poll',
          { name: 'feed.items', arguments: { mode: 'toolerr' } },
          'user:a'
        )
      ).error
    ).toMatchObject({ code: -32_603, message: 'Internal error' })
    expect(
      (
        await rpc(
          server,
          'events/poll',
          { name: 'feed.items', arguments: { mode: 'overlimit' }, maxEvents: 1 },
          'user:a'
        )
      ).error
    ).toMatchObject({ code: -32_603 })

    // Server webhookUrlPolicy blocks disallowed host
    const blocked = await rpc(
      server,
      'events/subscribe',
      {
        name: 'order.updated',
        arguments: { orderId: 'o1' },
        delivery: { mode: 'webhook', url: 'https://evil.example.com/cb', secret: SECRET_A }
      },
      'user:a'
    )
    expect(blocked.error).toMatchObject({
      code: EventErrorCode.CallbackEndpointError,
      data: { reason: 'invalid_url' }
    })

    // Duplicate across top-level events and source throws synchronously
    expect(() =>
      createServer({
        name: 'dup',
        version: '1.0.0',
        events: [orderUpdated],
        sources: [ordersSource]
      })
    ).toThrow(/Duplicate event name: order\.updated/)
  })

  it('preserves EventError message and data thrown inside authorize()', async () => {
    const guarded = event({
      name: 'guarded.ev',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        poll: {
          authorize: () => {
            throw new EventError('forbidden', {
              message: 'Account access denied',
              data: { accountId: 'acc_1' }
            })
          }
        }
      }
    })
    const server = createServer({ name: 'auth-err', version: '1.0.0', events: [guarded] })
    const res = await rpc(server, 'events/poll', { name: 'guarded.ev' }, 'user:a')
    expect(res.error).toMatchObject({
      code: EventErrorCode.Forbidden,
      message: 'Account access denied',
      data: { accountId: 'acc_1' }
    })
  })

  it('supports server eventModes allowlist and public principalPrefix revocation across memory + Workers DO', async () => {
    const pollOnly = createServer({
      name: 'poll-only',
      version: '1.0.0',
      events: [orderUpdated],
      eventModes: ['poll']
    })
    const list = await rpc(pollOnly, 'events/list', {}, 'user:a')
    expect(list.result?.events[0]?.delivery).toEqual(['poll'])

    // Memory + Workers DO prefix revocation
    const memServer = createServer({
      name: 'prefix-mem',
      version: '1.0.0',
      events: [orderUpdated],
      eventRuntime: memoryEventRuntime()
    })
    const fixture = createWorkersFixture({ name: 'prefix-do', events: [orderUpdated] })
    mockVerifiedWebhook()

    for (const srv of [memServer, fixture.server]) {
      await subscribeWebhook(srv, 'order.updated', 'https://hooks.example.com/cb', SECRET_A, {
        user: 'org/acme_1/u1',
        arguments: { orderId: 'o1' }
      })
      await subscribeWebhook(srv, 'order.updated', 'https://hooks.example.com/cb', SECRET_B, {
        user: 'org/acme_1/u2',
        arguments: { orderId: 'o1' }
      })
      await subscribeWebhook(srv, 'order.updated', 'https://hooks.example.com/cb', SECRET_A, {
        user: 'org/acmeX1/u3',
        arguments: { orderId: 'o1' }
      })

      await expect(srv.events.revoke({ principalPrefix: '  ' })).rejects.toThrow(/non-empty/)
      const revoked = await srv.events.revoke({
        principalPrefix: 'org/acme_1/',
        reason: 'org_disconnected'
      })
      expect(revoked.revokedCount).toBe(2)
      const untouched = await srv.events.revoke({ principal: 'org/acmeX1/u3' })
      expect(untouched.revokedCount).toBe(1)
    }
  })
})
