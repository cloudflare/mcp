import { describe, expect, it } from 'vitest'
import { EVENTS_EXTENSION_ID, EventErrorCode } from '@cloudflare/mcp/beta/events'
import { memoryEventRuntime } from '@cloudflare/mcp/beta/events/memory'
import { createMemoryProvisioner } from '../src/events.ts'
import workerEntry, { McpEventHub } from '../src/index.ts'
import type { Env } from '../src/index.ts'
import { createDemoWorker, createEventsServer } from '../src/server.ts'
import { makeBase64Key, makeWebhookSecret, mcpPost, verifyWebhookSignature } from './helpers.ts'

const UPSTREAM_SECRET = 'test-upstream-secret'

describe('example-events reference Worker', () => {
  it('advertises events extension and lists all three event patterns', async () => {
    const { server, events } = createEventsServer({
      eventRuntime: memoryEventRuntime({ fetch: async () => new Response(null, { status: 204 }) })
    })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET })

    const discoverRes = await app.fetch(mcpPost('server/discover'))
    expect(discoverRes.status).toBe(200)
    const discoverBody = (await discoverRes.json()) as {
      result: { capabilities: { extensions?: Record<string, unknown> } }
    }
    expect(discoverBody.result.capabilities.extensions?.[EVENTS_EXTENSION_ID]).toEqual({
      listChanged: false
    })

    const listRes = await app.fetch(mcpPost('events/list'))
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      result: {
        events: ReadonlyArray<{
          name: string
          description?: string
          delivery: ReadonlyArray<string>
        }>
      }
    }
    const byName = new Map(listBody.result.events.map((e) => [e.name, e.delivery]))
    expect(byName.get('order.updated')).toEqual(['poll', 'push', 'webhook'])
    expect(byName.get('upstream.activity')).toEqual(['poll'])
    expect(byName.get('alert.issue')).toEqual(['poll', 'webhook'])
    for (const ev of listBody.result.events) {
      expect(ev.description).toBeTruthy()
      expect(ev.description!.length).toBeLessThanOrEqual(400)
    }
  })

  it('publishes thin order.updated doorbell from update_order, filters by orderId, and pairs with get_order', async () => {
    const { server, events } = createEventsServer({ eventRuntime: memoryEventRuntime() })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET })

    // Initial poll establishes cursor.
    const initialRes = await app.fetch(
      mcpPost('events/poll', { name: 'order.updated', arguments: { orderId: 'ord_1' } })
    )
    const initial = (await initialRes.json()) as { result: { events: unknown[]; cursor: string } }
    expect(initial.result.events).toEqual([])

    // Trigger updates for two different orders via the MCP tool (with extra detail stored out-of-band).
    const call1 = await app.fetch(
      mcpPost('tools/call', {
        name: 'update_order',
        arguments: { orderId: 'ord_1', status: 'paid', version: 1, notes: 'Priority shipping' }
      })
    )
    expect(call1.status).toBe(200)
    const call2 = await app.fetch(
      mcpPost('tools/call', {
        name: 'update_order',
        arguments: { orderId: 'ord_2', status: 'fulfilled', version: 1 }
      })
    )
    expect(call2.status).toBe(200)

    // Poll for ord_1 returns only the thin doorbell for ord_1 (no bulky notes field).
    const pollRes = await app.fetch(
      mcpPost('events/poll', {
        name: 'order.updated',
        arguments: { orderId: 'ord_1' },
        cursor: initial.result.cursor
      })
    )
    const polled = (await pollRes.json()) as {
      result: { events: ReadonlyArray<{ eventId: string; data: Record<string, unknown> }> }
    }
    expect(polled.result.events).toHaveLength(1)
    expect(polled.result.events[0]!.eventId).toBe('order_ord_1:v1')
    expect(polled.result.events[0]!.data).toEqual({ orderId: 'ord_1', status: 'paid', version: 1 })

    // Companion read tool returns full order details including notes.
    const readRes = await app.fetch(
      mcpPost('tools/call', {
        name: 'get_order',
        arguments: { orderId: 'ord_1' }
      })
    )
    expect(readRes.status).toBe(200)
    const readBody = (await readRes.json()) as {
      result: { content: ReadonlyArray<{ text: string }> }
    }
    expect(JSON.parse(readBody.result.content[0]!.text)).toMatchObject({
      orderId: 'ord_1',
      status: 'paid',
      version: 1,
      notes: 'Priority shipping'
    })
  })

  it('serves stateless direct-pull upstream.activity with live HandleContext pagination', async () => {
    const { server, events } = createEventsServer({ eventRuntime: memoryEventRuntime() })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET })

    const page1Res = await app.fetch(
      mcpPost('events/poll', {
        name: 'upstream.activity',
        arguments: { project: 'mcp' },
        maxEvents: 2
      })
    )
    const page1 = (await page1Res.json()) as {
      result: { events: ReadonlyArray<{ eventId: string }>; cursor: string; hasMore: boolean }
    }
    expect(page1.result.events.map((e) => e.eventId)).toEqual(['act_1', 'act_2'])
    expect(page1.result.hasMore).toBe(true)

    const page2Res = await app.fetch(
      mcpPost('events/poll', {
        name: 'upstream.activity',
        arguments: { project: 'mcp' },
        cursor: page1.result.cursor,
        maxEvents: 2
      })
    )
    const page2 = (await page2Res.json()) as {
      result: { events: ReadonlyArray<{ eventId: string }>; hasMore: boolean }
    }
    expect(page2.result.events.map((e) => e.eventId)).toEqual(['act_3'])
    expect(page2.result.hasMore).toBe(false)
  })

  it('returns -32024 Forbidden for anonymous callers and sanitizes X-Demo-Scopes in WWW-Authenticate', async () => {
    const { server, events } = createEventsServer({ eventRuntime: memoryEventRuntime() })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET })

    // Anonymous caller on upstream.activity -> -32024 Forbidden (not 403 insufficient_scope).
    const anonActivityRes = await app.fetch(
      mcpPost(
        'events/poll',
        { name: 'upstream.activity', arguments: { project: 'mcp' } },
        { 'x-demo-user': null }
      )
    )
    expect(anonActivityRes.status).toBe(200)
    expect(await anonActivityRes.json()).toMatchObject({
      error: { code: EventErrorCode.Forbidden }
    })

    // Anonymous caller on alert.issue -> -32024 Forbidden (not 403 insufficient_scope).
    const anonAlertRes = await app.fetch(
      mcpPost(
        'events/poll',
        { name: 'alert.issue', arguments: { accountId: 'acct_1' } },
        { 'x-demo-user': null }
      )
    )
    expect(anonAlertRes.status).toBe(200)
    expect(await anonAlertRes.json()).toMatchObject({ error: { code: EventErrorCode.Forbidden } })

    // Authenticated caller with malformed/injected X-Demo-Scopes gets sanitized WWW-Authenticate.
    const injectedScopeRes = await app.fetch(
      mcpPost(
        'events/poll',
        { name: 'alert.issue', arguments: { accountId: 'acct_1' } },
        { 'x-demo-scopes': 'valid.scope bad"injected\\token' }
      )
    )
    expect(injectedScopeRes.status).toBe(403)
    const wwwAuth = injectedScopeRes.headers.get('www-authenticate') ?? ''
    expect(wwwAuth).toContain('scope="valid.scope alerts.read"')
    expect(wwwAuth).not.toContain('injected')
  })

  it('enforces step-up, TTL clamping, provisioned webhooks, scoped ingress, and revocation on alert.issue', async () => {
    let clockMs = Date.parse('2026-12-10T12:00:00.000Z')
    const now = () => clockMs
    const webhookSecret = makeWebhookSecret()
    const provisioner = createMemoryProvisioner()

    const receivedDeliveries: Array<{
      readonly headers: Headers
      readonly rawBody: string
      readonly json: Record<string, unknown>
    }> = []
    const runtime = memoryEventRuntime({
      now,
      fetch: async (request) => {
        const rawBody = await request.text()
        const json = JSON.parse(rawBody) as Record<string, unknown>
        if (json.type === 'verification') {
          return Response.json({ challenge: json.challenge })
        }
        receivedDeliveries.push({ headers: new Headers(request.headers), rawBody, json })
        return new Response('ok', { status: 200 })
      }
    })

    const { server, events } = createEventsServer({ eventRuntime: runtime, provisioner, now })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET, now })

    // 1. Missing `alerts.write` triggers HTTP 403 step-up challenge via thrown `Response` / `stepUp`.
    const stepUpRes = await app.fetch(
      mcpPost(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_1', service: 'api-worker' },
          delivery: {
            mode: 'webhook',
            url: 'https://hooks.example.com/alerts',
            secret: webhookSecret.raw
          }
        },
        { 'x-demo-scopes': 'alerts.read' }
      )
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toContain('insufficient_scope')
    expect(stepUpRes.headers.get('www-authenticate')).toContain('alerts.write')

    // 2. Unauthorized account returns -32024 Forbidden with denial reason.
    const forbiddenRes = await app.fetch(
      mcpPost(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_other' },
          delivery: {
            mode: 'webhook',
            url: 'https://hooks.example.com/alerts',
            secret: webhookSecret.raw
          }
        },
        { 'x-demo-accounts': 'acct_1' }
      )
    )
    const forbiddenBody = (await forbiddenRes.json()) as {
      error: { code: number; message: string }
    }
    expect(forbiddenBody.error.code).toBe(EventErrorCode.Forbidden)
    expect(forbiddenBody.error.message).toContain('acct_other')

    // 3. Subscribe with a 5-minute live token clamps refreshBefore to 5 minutes and provisions upstream.
    const subRes = await app.fetch(
      mcpPost(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_1', service: 'api-worker' },
          delivery: {
            mode: 'webhook',
            url: 'https://hooks.example.com/alerts',
            secret: webhookSecret.raw
          },
          ttlMs: 60 * 60 * 1000
        },
        {
          'x-demo-accounts': 'acct_1',
          'x-demo-token-ttl-ms': String(5 * 60 * 1000)
        }
      )
    )
    const subBody = (await subRes.json()) as { result: { id: string; refreshBefore: string } }
    const subscriptionId = subBody.result.id
    expect(subscriptionId).toMatch(/^sub_/)
    expect(subBody.result.refreshBefore).toBe(new Date(clockMs + 5 * 60 * 1000).toISOString())
    expect(provisioner.active.get(subscriptionId)).toEqual({
      accountId: 'acct_1',
      service: 'api-worker',
      refreshCount: 0
    })

    // 3b. Refresh invokes onSubscribe with `isRefresh: true`.
    const refreshRes = await app.fetch(
      mcpPost(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_1', service: 'api-worker' },
          delivery: {
            mode: 'webhook',
            url: 'https://hooks.example.com/alerts',
            secret: webhookSecret.raw
          },
          ttlMs: 60 * 60 * 1000
        },
        {
          'x-demo-accounts': 'acct_1',
          'x-demo-token-ttl-ms': String(5 * 60 * 1000)
        }
      )
    )
    expect(refreshRes.status).toBe(200)
    expect(provisioner.active.get(subscriptionId)?.refreshCount).toBe(1)

    // 4. Unauthenticated inbound webhook is rejected with 401.
    const unauthIngress = await app.fetch(
      new Request(`http://localhost:5173/webhooks/upstream/${subscriptionId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'corr_1',
          accountId: 'acct_1',
          service: 'api-worker',
          severity: 'critical',
          summary: 'Elevated 5xx error rate'
        })
      })
    )
    expect(unauthIngress.status).toBe(401)

    // 4b. Malformed percent-encoding in subscriptionId path returns 400 (not 500).
    const badPathIngress = await app.fetch(
      new Request('http://localhost:5173/webhooks/upstream/%E0%A4%A', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'corr_bad',
          accountId: 'acct_1',
          service: 'api-worker',
          severity: 'info',
          summary: 'Malformed path test'
        })
      })
    )
    expect(badPathIngress.status).toBe(400)

    // 5. Authenticated inbound webhook delivers signed Standard Webhooks POST to that subscription.
    const ingressRes = await app.fetch(
      new Request(`http://localhost:5173/webhooks/upstream/${subscriptionId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'corr_1',
          accountId: 'acct_1',
          service: 'api-worker',
          severity: 'critical',
          summary: 'Elevated 5xx error rate'
        })
      })
    )
    expect(ingressRes.status).toBe(202)
    await runtime.flush()

    expect(receivedDeliveries).toHaveLength(1)
    const delivery = receivedDeliveries[0]!
    expect(delivery.headers.get('x-mcp-subscription-id')).toBe(subscriptionId)
    expect(delivery.json).toMatchObject({
      eventId: 'acct_1:corr_1',
      name: 'alert.issue',
      data: { accountId: 'acct_1', service: 'api-worker', severity: 'critical' }
    })

    const validSignature = await verifyWebhookSignature({
      secret: webhookSecret.bytes,
      webhookId: delivery.headers.get('webhook-id')!,
      timestampSec: delivery.headers.get('webhook-timestamp')!,
      rawBody: delivery.rawBody,
      signatureHeader: delivery.headers.get('webhook-signature')!
    })
    expect(validSignature).toBe(true)

    // 6. POST /admin/revoke rejects missing or wrong X-Upstream-Secret with 401.
    const revokeMissingRes = await app.fetch(
      new Request('http://localhost:5173/admin/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ principal: 'user_alice', event: 'alert.issue' })
      })
    )
    expect(revokeMissingRes.status).toBe(401)

    const revokeWrongRes = await app.fetch(
      new Request('http://localhost:5173/admin/revoke', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': 'wrong-secret'
        },
        body: JSON.stringify({ principal: 'user_alice', event: 'alert.issue' })
      })
    )
    expect(revokeWrongRes.status).toBe(401)

    // 7. Authenticated revocation terminates the subscription, calls background onUnsubscribe, and sends `terminated`.
    clockMs += 1_000
    const revokeRes = await app.fetch(
      new Request('http://localhost:5173/admin/revoke', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          principal: 'user_alice',
          event: 'alert.issue',
          reason: 'Account access removed'
        })
      })
    )
    expect(revokeRes.status).toBe(200)
    expect(await revokeRes.json()).toEqual({ revokedCount: 1 })
    expect(provisioner.active.has(subscriptionId)).toBe(false)
    expect(provisioner.deprovisioned).toContainEqual({
      subscriptionId,
      event: 'alert.issue',
      accountId: 'acct_1',
      reason: 'revoked',
      hadContext: false
    })

    await runtime.flush()
    expect(receivedDeliveries).toHaveLength(2)
    expect(receivedDeliveries[1]!.json).toMatchObject({
      type: 'terminated',
      error: { code: EventErrorCode.Forbidden }
    })
  })

  it('isolates subscriptionId-scoped publications from other subscribers and events/poll callers', async () => {
    const secretA = makeWebhookSecret(11)
    const secretB = makeWebhookSecret(29)
    const deliveriesByUrl = new Map<string, Array<Record<string, unknown>>>()

    const runtime = memoryEventRuntime({
      fetch: async (request) => {
        const json = (await request.json()) as Record<string, unknown>
        if (json.type === 'verification') {
          return Response.json({ challenge: json.challenge })
        }
        const bucket = deliveriesByUrl.get(request.url) ?? []
        bucket.push(json)
        deliveriesByUrl.set(request.url, bucket)
        return new Response('ok', { status: 200 })
      }
    })

    const { server, events } = createEventsServer({ eventRuntime: runtime })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET })

    // Establish an events/poll cursor on acct_1 before publication.
    const pollBeforeRes = await app.fetch(
      mcpPost('events/poll', { name: 'alert.issue', arguments: { accountId: 'acct_1' } })
    )
    const pollBefore = (await pollBeforeRes.json()) as { result: { cursor: string } }

    // Subscribe two different subscribers on the exact same accountId.
    const subARes = await app.fetch(
      mcpPost(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_1' },
          delivery: { mode: 'webhook', url: 'https://hooks.example.com/sub-a', secret: secretA.raw }
        },
        { 'x-demo-user': 'user_alice' }
      )
    )
    const subAId = ((await subARes.json()) as { result: { id: string } }).result.id

    const subBRes = await app.fetch(
      mcpPost(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_1' },
          delivery: { mode: 'webhook', url: 'https://hooks.example.com/sub-b', secret: secretB.raw }
        },
        { 'x-demo-user': 'user_bob' }
      )
    )
    expect(subBRes.status).toBe(200)

    // Publish a subscription-scoped alert targeted strictly to subAId.
    const ingressRes = await app.fetch(
      new Request(`http://localhost:5173/webhooks/upstream/${subAId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'scoped_1',
          accountId: 'acct_1',
          service: 'api-worker',
          severity: 'warning',
          summary: 'Scoped alert only for sub A'
        })
      })
    )
    expect(ingressRes.status).toBe(202)
    await runtime.flush()

    // Only subscriber A receives the occurrence; subscriber B and events/poll do not.
    expect(deliveriesByUrl.get('https://hooks.example.com/sub-a')).toHaveLength(1)
    expect(deliveriesByUrl.get('https://hooks.example.com/sub-b') ?? []).toHaveLength(0)

    const pollAfterRes = await app.fetch(
      mcpPost('events/poll', {
        name: 'alert.issue',
        arguments: { accountId: 'acct_1' },
        cursor: pollBefore.result.cursor
      })
    )
    const pollAfter = (await pollAfterRes.json()) as { result: { events: ReadonlyArray<unknown> } }
    expect(pollAfter.result.events).toEqual([])
  })

  it('silently expires finite-TTL subscriptions, runs deprovision, and emits no terminated webhook', async () => {
    let clockMs = Date.parse('2026-12-10T14:00:00.000Z')
    const now = () => clockMs
    const webhookSecret = makeWebhookSecret(41)
    const provisioner = createMemoryProvisioner()
    const receivedDeliveries: Array<Record<string, unknown>> = []

    const runtime = memoryEventRuntime({
      now,
      fetch: async (request) => {
        const json = (await request.json()) as Record<string, unknown>
        if (json.type === 'verification') {
          return Response.json({ challenge: json.challenge })
        }
        receivedDeliveries.push(json)
        return new Response('ok', { status: 200 })
      }
    })

    const { server, events } = createEventsServer({ eventRuntime: runtime, provisioner, now })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET, now })

    const ttlMs = 60_000
    const subRes = await app.fetch(
      mcpPost('events/subscribe', {
        name: 'alert.issue',
        arguments: { accountId: 'acct_expire' },
        delivery: {
          mode: 'webhook',
          url: 'https://hooks.example.com/expire',
          secret: webhookSecret.raw
        },
        ttlMs
      })
    )
    const subBody = (await subRes.json()) as { result: { id: string; refreshBefore: string } }
    const subscriptionId = subBody.result.id
    expect(subBody.result.refreshBefore).toBe(new Date(clockMs + ttlMs).toISOString())
    expect(provisioner.active.has(subscriptionId)).toBe(true)

    // Advance past refreshBefore and flush runtime maintenance.
    clockMs += ttlMs + 1_000
    await runtime.flush()

    expect(provisioner.active.has(subscriptionId)).toBe(false)
    expect(provisioner.deprovisioned).toContainEqual({
      subscriptionId,
      event: 'alert.issue',
      accountId: 'acct_expire',
      reason: 'expired',
      hadContext: false
    })
    expect(receivedDeliveries).toEqual([])
  })

  it('unsubscribes by compound key via delivery.webhook.authorize action=unsubscribe and passes live context to onUnsubscribe', async () => {
    const webhookSecret = makeWebhookSecret()
    const provisioner = createMemoryProvisioner()
    const runtime = memoryEventRuntime({
      fetch: async (request) => {
        const body = (await request.json()) as Record<string, unknown>
        if (body.type === 'verification') {
          return Response.json({ challenge: body.challenge })
        }
        return new Response('ok', { status: 200 })
      }
    })

    const { server, events } = createEventsServer({ eventRuntime: runtime, provisioner })
    const app = createDemoWorker({ server, events, upstreamWebhookSecret: UPSTREAM_SECRET })

    const subRes = await app.fetch(
      mcpPost('events/subscribe', {
        name: 'alert.issue',
        arguments: { accountId: 'acct_2' },
        delivery: {
          mode: 'webhook',
          url: 'https://hooks.example.com/unsub',
          secret: webhookSecret.raw
        }
      })
    )
    const subBody = (await subRes.json()) as { result: { id: string } }
    const subscriptionId = subBody.result.id
    expect(provisioner.active.has(subscriptionId)).toBe(true)

    // Interactive unsubscribe is protected by principal ownership (not `delivery.webhook.authorize`),
    // allowing an authenticated caller without `alerts.write` to clean up their webhook
    // and passing the live request `HandleContext` to `onUnsubscribe`.
    const unsubRes = await app.fetch(
      mcpPost(
        'events/unsubscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_2' },
          delivery: { url: 'https://hooks.example.com/unsub' }
        },
        { 'x-demo-scopes': 'alerts.read' }
      )
    )
    expect(unsubRes.status).toBe(200)
    expect(await unsubRes.json()).toMatchObject({ result: { resultType: 'complete' } })
    expect(provisioner.active.has(subscriptionId)).toBe(false)
    expect(provisioner.deprovisioned).toContainEqual({
      subscriptionId,
      event: 'alert.issue',
      accountId: 'acct_2',
      reason: 'unsubscribe',
      hadContext: true
    })
  })

  it('smokes Worker entrypoint /health and createEventHub McpEventHub instantiation with stubbed bindings', async () => {
    const stubEnv = {
      EVENT_HUB: {
        idFromName: (name: string) => ({ toString: () => name, name }),
        get: () => ({ fetch: async () => new Response('not-used', { status: 500 }) })
      },
      EVENT_QUEUE: {
        send: async () => {}
      },
      MCP_EVENTS_SECRET: makeBase64Key(),
      UPSTREAM_WEBHOOK_SECRET: UPSTREAM_SECRET
    } as unknown as Env

    const healthRes = await workerEntry.fetch(
      new Request('https://example.workers.dev/health') as unknown as Parameters<
        typeof workerEntry.fetch
      >[0]
    )
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ ok: true })

    // Verify `createEventHub`-created `McpEventHub` instantiates cleanly with a minimal DurableObjectState stub.
    const stubState = {
      storage: {
        sql: {
          exec: () => ({
            toArray: () => [],
            [Symbol.iterator]: function* () {}
          })
        },
        setAlarm: async () => {},
        deleteAlarm: async () => {}
      }
    } as unknown as DurableObjectState

    const hub = new McpEventHub(stubState, stubEnv)
    expect(hub).toBeInstanceOf(McpEventHub)
    expect(typeof hub.fetch).toBe('function')
    expect(typeof hub.alarm).toBe('function')
  })
})
