import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { event } from '../../src/beta/events/index.js'
import { validateAndCanonicalizeWebhookUrl } from '../../src/beta/events/webhook/index.js'
import { SECRET_A, createWorkersFixture, mockVerifiedWebhook, subscribeWebhook } from './helpers.js'

describe('B1-B6 Bug Regression Tests', () => {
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

  it('B2: Workers hub matches sees schema-transformed values (Set transform) identically to memory runtime', async () => {
    const tagged = event({
      name: 'b2.tagged',
      inputSchema: z.object({
        tags: z.array(z.string()).transform((list) => new Set(list))
      }),
      payloadSchema: z.object({ tag: z.string() }),
      matches: ({ args, event: ev }) =>
        typeof args.tags.has === 'function' && args.tags.has(ev.data.tag),
      delivery: {
        poll: { authorize: () => true },
        webhook: { authorize: () => true }
      }
    })
    const fixture = createWorkersFixture({ name: 'b2-do', events: [tagged] })
    const hook = mockVerifiedWebhook()

    const sub = await subscribeWebhook(
      fixture.server,
      'b2.tagged',
      'https://hooks.example.com/b2',
      SECRET_A,
      { user: 'user:b2', arguments: { tags: ['urgent', 'billing'] } }
    )
    expect(sub.error).toBeUndefined()

    await fixture.server.events.publish(tagged, { eventId: 'hit', data: { tag: 'urgent' } })
    await fixture.server.events.publish(tagged, { eventId: 'miss', data: { tag: 'low' } })

    await fixture.queue.drainDue(fixture.runtime)
    expect(hook.deliveries).toHaveLength(1)
  })
})
