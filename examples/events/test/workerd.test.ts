import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import type { Env } from '../src/index.ts'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer } from '@cloudflare/mcp'
import { EventErrorCode, event } from '@cloudflare/mcp/beta/events'
import type { DirectPushItem } from '@cloudflare/mcp/beta/events'
import { z } from 'zod'
import {
  buildMcpRequestInit,
  createSseReader,
  makeWebhookSecret,
  verifyWebhookSignature,
  waitFor
} from './helpers.ts'

const UPSTREAM_SECRET = 'workerd-test-upstream-secret'
const WEBHOOK_USER_AGENT = 'mcp-events-example/1.0'
const RECEIVER_URL = 'https://receiver.example.com/hook'

interface CapturedWebhookRequest {
  readonly url: string
  readonly headers: Headers
  readonly rawBody: string
  readonly json: Record<string, unknown>
}

describe('example-events in workerd', () => {
  const verifications: Array<CapturedWebhookRequest> = []
  const deliveries: Array<CapturedWebhookRequest> = []
  const transientFailuresRemaining = new Map<string, number>()

  const mswServer = setupServer(
    http.post('https://receiver.example.com/*', async ({ request }) => {
      const rawBody = await request.text()
      const json = JSON.parse(rawBody) as Record<string, unknown>
      const record: CapturedWebhookRequest = {
        url: request.url,
        headers: new Headers(request.headers),
        rawBody,
        json
      }
      if (json.type === 'verification') {
        verifications.push(record)
        return HttpResponse.json({ challenge: json.challenge })
      }
      deliveries.push(record)
      const failuresLeft = transientFailuresRemaining.get(request.url) ?? 0
      if (failuresLeft > 0) {
        transientFailuresRemaining.set(request.url, failuresLeft - 1)
        return new HttpResponse('temporary receiver error', { status: 500 })
      }
      return new HttpResponse('ok', { status: 200 })
    })
  )

  const server = {
    fetch(path: string, init?: RequestInit) {
      return exports.default.fetch(new Request(new URL(path, 'https://example.com'), init))
    }
  }
  beforeAll(() => mswServer.listen({ onUnhandledRequest: 'error' }))

  beforeEach(() => {
    verifications.length = 0
    deliveries.length = 0
    transientFailuresRemaining.clear()
  })

  afterAll(() => {
    mswServer.close()
  })

  it('lists all 3 events with expected delivery modes (poll, push, webhook)', async () => {
    const res = await server.fetch('/mcp', buildMcpRequestInit('events/list'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      result: { events: ReadonlyArray<{ name: string; delivery: ReadonlyArray<string> }> }
    }
    const byName = new Map(body.result.events.map((event) => [event.name, event.delivery]))
    expect(byName.size).toBe(3)
    expect(byName.get('order.updated')).toEqual(['poll', 'push', 'webhook'])
    expect(byName.get('upstream.activity')).toEqual(['poll'])
    expect(byName.get('alert.issue')).toEqual(['poll', 'webhook'])
  })

  it('persists update_order publications in SQLite McpEventHub DO, paginates cursors, and isolates matches', async () => {
    // Establish cursors for two distinct orders owned by two callers.
    const initA = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/poll',
        { name: 'order.updated', arguments: { orderId: 'ord_acct_a' } },
        { 'x-demo-user': 'acct_a' }
      )
    )
    expect(initA.status).toBe(200)
    const cursorA = ((await initA.json()) as { result: { events: unknown[]; cursor: string } })
      .result.cursor

    const initB = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/poll',
        { name: 'order.updated', arguments: { orderId: 'ord_acct_b' } },
        { 'x-demo-user': 'acct_b' }
      )
    )
    expect(initB.status).toBe(200)
    const cursorB = ((await initB.json()) as { result: { events: unknown[]; cursor: string } })
      .result.cursor

    // Publish two versions for ord_acct_a and one version for ord_acct_b via update_order tool (eventsOf(ctx).publish).
    const callA1 = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'tools/call',
        { name: 'update_order', arguments: { orderId: 'ord_acct_a', status: 'paid', version: 1 } },
        { 'x-demo-user': 'acct_a' }
      )
    )
    expect(callA1.status).toBe(200)

    const callA2 = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'tools/call',
        {
          name: 'update_order',
          arguments: { orderId: 'ord_acct_a', status: 'fulfilled', version: 2 }
        },
        { 'x-demo-user': 'acct_a' }
      )
    )
    expect(callA2.status).toBe(200)

    // Account B polls for ord_acct_b -> must NOT see account A's order updates.
    const pollB = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/poll',
        { name: 'order.updated', arguments: { orderId: 'ord_acct_b' }, cursor: cursorB },
        { 'x-demo-user': 'acct_b' }
      )
    )
    const bodyB = (await pollB.json()) as {
      result: { events: ReadonlyArray<unknown>; hasMore: boolean }
    }
    expect(bodyB.result.events).toEqual([])
    expect(bodyB.result.hasMore).toBe(false)

    // Account A paginates with maxEvents: 1 across both updates stored in SQLite DO.
    const page1Res = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/poll',
        {
          name: 'order.updated',
          arguments: { orderId: 'ord_acct_a' },
          cursor: cursorA,
          maxEvents: 1
        },
        { 'x-demo-user': 'acct_a' }
      )
    )
    const page1 = (await page1Res.json()) as {
      result: {
        events: ReadonlyArray<{
          eventId: string
          data: { orderId: string; status: string; version: number }
        }>
        cursor: string
        hasMore: boolean
      }
    }
    expect(page1.result.events).toHaveLength(1)
    expect(page1.result.events[0]!.eventId).toBe('order_ord_acct_a:v1')
    expect(page1.result.events[0]!.data).toEqual({
      orderId: 'ord_acct_a',
      status: 'paid',
      version: 1
    })
    expect(page1.result.hasMore).toBe(true)

    const page2Res = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/poll',
        {
          name: 'order.updated',
          arguments: { orderId: 'ord_acct_a' },
          cursor: page1.result.cursor,
          maxEvents: 1
        },
        { 'x-demo-user': 'acct_a' }
      )
    )
    const page2 = (await page2Res.json()) as {
      result: {
        events: ReadonlyArray<{
          eventId: string
          data: { orderId: string; status: string; version: number }
        }>
        hasMore: boolean
      }
    }
    expect(page2.result.events).toHaveLength(1)
    expect(page2.result.events[0]!.eventId).toBe('order_ord_acct_a:v2')
    expect(page2.result.events[0]!.data).toEqual({
      orderId: 'ord_acct_a',
      status: 'fulfilled',
      version: 2
    })
    expect(page2.result.hasMore).toBe(false)

    // Verify account-level authorization isolation on alert.issue as well.
    const forbiddenAlertRes = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/poll',
        { name: 'alert.issue', arguments: { accountId: 'acct_a' } },
        { 'x-demo-user': 'acct_b', 'x-demo-accounts': 'acct_b' }
      )
    )
    expect(await forbiddenAlertRes.json()).toMatchObject({
      error: { code: EventErrorCode.Forbidden }
    })
  })

  it('drains the buffered prefix and ends a stalled hub stream in workerd', async () => {
    // Read inside the object so native HTTP buffering cannot mask backpressure.
    const hubs = (env as Cloudflare.Env & Env).EVENT_HUB
    const stub = hubs.get(hubs.idFromName('slow-reader'))
    const received = await runInDurableObject(stub, async (hub) => {
      const event = 'stream.budget'
      const post = (path: string, body: object) =>
        hub.fetch(
          new Request('https://example.com' + path, {
            method: 'POST',
            body: JSON.stringify({ ...body, currentMs: Date.now() })
          })
        )
      const stream = await post('/stream', { event, cursor: null })
      const reader = createSseReader(stream.body!)
      try {
        const payload = { text: 'é'.repeat(150_000) }
        for (let seq = 1; seq <= 4; seq++) {
          const response = await post('/publish', {
            occurrence: {
              eventId: String(seq),
              name: event,
              timestamp: new Date().toISOString(),
              data: payload
            }
          })
          if (!response.ok) {
            throw new Error('Failed to publish test event')
          }
          await response.text()
        }
        const init = JSON.parse((await reader.nextEvent()).data)
        const frames: Array<number> = []
        for (let n = 0; n < 3; n++) {
          frames.push(JSON.parse((await reader.nextEvent()).data).seq)
        }
        await expect(reader.nextEvent()).rejects.toThrow('SSE stream ended')
        return { type: init.type, frames }
      } finally {
        await reader.cancel()
      }
    })
    expect(received).toEqual({ type: 'init', frames: [1, 2, 3] })
  })

  it('streams live order.updated SSE frames from McpEventHub DO and cleanly closes on AbortController abort', async () => {
    const abortController = new AbortController()
    const streamInit = buildMcpRequestInit('events/stream', {
      name: 'order.updated',
      arguments: { orderId: 'ord_stream_1' }
    })

    const streamRes = await server.fetch('/mcp', {
      method: streamInit.method,
      headers: streamInit.headers,
      body: streamInit.body,
      signal: abortController.signal
    })
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
    expect(streamRes.headers.get('content-encoding')).toBe('identity')
    expect(streamRes.body).not.toBeNull()

    const sse = createSseReader(streamRes.body!)

    try {
      // 1. Wait for initial `notifications/events/active` handshake frame.
      const activeFrame = await sse.nextEvent()
      const activeMsg = JSON.parse(activeFrame.data) as {
        method: string
        params: { cursor: string }
      }
      expect(activeMsg.method).toBe('notifications/events/active')
      expect(typeof activeMsg.params.cursor).toBe('string')

      // 2. Publish an unrelated order first (must be filtered out by DO `matches`), then the target order.
      const otherCall = await server.fetch(
        '/mcp',
        buildMcpRequestInit('tools/call', {
          name: 'update_order',
          arguments: { orderId: 'ord_stream_other', status: 'paid', version: 1 }
        })
      )
      expect(otherCall.status).toBe(200)

      const targetCall = await server.fetch(
        '/mcp',
        buildMcpRequestInit('tools/call', {
          name: 'update_order',
          arguments: { orderId: 'ord_stream_1', status: 'fulfilled', version: 1 }
        })
      )
      expect(targetCall.status).toBe(200)

      // 3. Verify the live `notifications/events/event` SSE frame arrives for `ord_stream_1` only.
      const eventFrame = await sse.nextEvent()
      const eventMsg = JSON.parse(eventFrame.data) as {
        method: string
        params: {
          eventId: string
          name: string
          cursor: string
          data: { orderId: string; status: string; version: number }
        }
      }
      expect(eventMsg.method).toBe('notifications/events/event')
      expect(eventMsg.params.eventId).toBe('order_ord_stream_1:v1')
      expect(eventMsg.params.name).toBe('order.updated')
      expect(eventMsg.params.data).toEqual({
        orderId: 'ord_stream_1',
        status: 'fulfilled',
        version: 1
      })
      expect(typeof eventMsg.params.cursor).toBe('string')
    } finally {
      abortController.abort()
      await sse.cancel()
    }
  })

  it('delivers a 200 KiB webhook payload via real Cloudflare Queue with Standard Webhooks v1 signature and User-Agent', async () => {
    const webhookSecret = makeWebhookSecret(13)
    const hookUrl = `${RECEIVER_URL}/large-payload`

    // 1. Subscribe to alert.issue -> triggers synchronous challenge handshake intercepted by MSW.
    const subRes = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_large', service: 'edge-api' },
          delivery: { mode: 'webhook', url: hookUrl, secret: webhookSecret.raw }
        },
        { 'x-demo-user': 'user_large', 'x-demo-accounts': 'acct_large' }
      )
    )
    expect(subRes.status).toBe(200)
    const subBody = (await subRes.json()) as { result: { id: string; refreshBefore: string } }
    const subscriptionId = subBody.result.id
    expect(subscriptionId).toMatch(/^sub_/)

    // Verify challenge handshake & User-Agent.
    expect(verifications).toHaveLength(1)
    expect(verifications[0]!.url).toBe(hookUrl)
    expect(verifications[0]!.headers.get('user-agent')).toBe(WEBHOOK_USER_AGENT)
    expect(verifications[0]!.json.type).toBe('verification')

    // 2. Publish a 200 KiB payload (exceeding Cloudflare Queues' 128 KB per-message limit!).
    // Because Queue messages carry only a lightweight journal pointer, real Queue enqueue +
    // `queue(batch)` fetch-on-prepare delivers the full 200 KiB payload cleanly.
    const largeSummary = 'X'.repeat(200 * 1024)
    const ingressRes = await server.fetch(
      `/webhooks/upstream/${encodeURIComponent(subscriptionId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'corr_200k',
          accountId: 'acct_large',
          service: 'edge-api',
          severity: 'critical',
          summary: largeSummary
        })
      }
    )
    expect(ingressRes.status).toBe(202)

    // 3. Wait for real Cloudflare Queue consumer (`queue(batch)`) to deliver the webhook.
    const delivered = await waitFor(
      () => deliveries.filter((d) => d.url === hookUrl),
      (list) => list.length === 1,
      { timeoutMs: 15_000 }
    )
    const delivery = delivered[0]!
    expect(delivery.headers.get('user-agent')).toBe(WEBHOOK_USER_AGENT)
    expect(delivery.headers.get('x-mcp-subscription-id')).toBe(subscriptionId)

    const webhookId = delivery.headers.get('webhook-id')
    const timestampSec = delivery.headers.get('webhook-timestamp')
    const signatureHeader = delivery.headers.get('webhook-signature')
    expect(webhookId).toMatch(/^msg_[A-Za-z0-9_-]+$/)
    expect(webhookId).not.toContain('corr_200k')
    expect(timestampSec).toBeTruthy()
    expect(signatureHeader).toMatch(/^v1,/)

    const validSignature = await verifyWebhookSignature({
      secret: webhookSecret.bytes,
      webhookId: webhookId!,
      timestampSec: timestampSec!,
      rawBody: delivery.rawBody,
      signatureHeader: signatureHeader!
    })
    expect(validSignature).toBe(true)

    expect(delivery.json).toMatchObject({
      eventId: 'acct_large:corr_200k',
      name: 'alert.issue',
      data: {
        accountId: 'acct_large',
        service: 'edge-api',
        severity: 'critical',
        summary: largeSummary
      }
    })
    expect(new TextEncoder().encode(delivery.rawBody).byteLength).toBeGreaterThan(200 * 1024)
  }, 20_000)

  it('expires finite-TTL subscriptions via real DO alarm() without emitting a terminated webhook', async () => {
    const webhookSecret = makeWebhookSecret(29)
    const sentinelSecret = makeWebhookSecret(31)
    const hookUrl = `${RECEIVER_URL}/short-ttl`
    const sentinelUrl = `${RECEIVER_URL}/short-ttl-sentinel`

    const subRes = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_ttl', service: 'billing' },
          delivery: { mode: 'webhook', url: hookUrl, secret: webhookSecret.raw },
          ttlMs: 400
        },
        { 'x-demo-user': 'user_ttl', 'x-demo-accounts': 'acct_ttl' }
      )
    )
    expect(subRes.status).toBe(200)
    const subBody = (await subRes.json()) as { result: { id: string; refreshBefore: string } }
    const subscriptionId = subBody.result.id
    const expiresAtMs = Date.parse(subBody.result.refreshBefore)

    // Register a long-lived sentinel subscription to observe deterministic Queue flush without fixed sleeps.
    const sentinelSubRes = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_ttl_sentinel', service: 'billing' },
          delivery: { mode: 'webhook', url: sentinelUrl, secret: sentinelSecret.raw }
        },
        { 'x-demo-user': 'user_ttl_sentinel', 'x-demo-accounts': 'acct_ttl_sentinel' }
      )
    )
    expect(sentinelSubRes.status).toBe(200)
    const sentinelSubId = ((await sentinelSubRes.json()) as { result: { id: string } }).result.id
    expect(verifications).toHaveLength(2)

    // Wait for real `workerd` DO `alarm()` itself to reclaim the expired subscription
    // and invoke `onUnsubscribe` (with `hadContext: false`) BEFORE any publish or
    // unsubscribe request touches the hub.
    const expiredRecord = await waitFor(
      async () => {
        const res = await server.fetch('/__test/deprovisioned')
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
          deprovisioned: Array<{
            subscriptionId: string
            reason: string
            hadContext: boolean
          }>
        }
        return body.deprovisioned.find((entry) => entry.subscriptionId === subscriptionId)
      },
      (entry) => entry !== undefined,
      { timeoutMs: 5_000, intervalMs: 50 }
    )
    expect(expiredRecord).toMatchObject({
      subscriptionId,
      reason: 'expired',
      hadContext: false
    })
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAtMs)

    // Publish an alert after expiry (must not deliver) and a sentinel alert on the same Queue.
    const postExpiryRes = await server.fetch(
      `/webhooks/upstream/${encodeURIComponent(subscriptionId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'corr_after_expiry',
          accountId: 'acct_ttl',
          service: 'billing',
          severity: 'warning',
          summary: 'Should not be delivered after DO alarm expiry'
        })
      }
    )
    expect(postExpiryRes.status).toBe(202)

    const sentinelIngressRes = await server.fetch(
      `/webhooks/upstream/${encodeURIComponent(sentinelSubId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'corr_ttl_sentinel',
          accountId: 'acct_ttl_sentinel',
          service: 'billing',
          severity: 'info',
          summary: 'Sentinel delivery confirming Queue drained after TTL expiry'
        })
      }
    )
    expect(sentinelIngressRes.status).toBe(202)

    // Wait for the sentinel delivery through the real Queue, then assert nothing was delivered for the expired sub.
    await waitFor(
      () => deliveries.filter((d) => d.url === sentinelUrl),
      (list) => list.length === 1,
      { timeoutMs: 15_000 }
    )
    const deliveredForSub = deliveries.filter((d) => d.url === hookUrl)
    expect(deliveredForSub).toEqual([])

    // Confirm the expired subscription is no longer active in SQLite storage.
    const unsubBody = await waitFor(
      async () => {
        const res = await server.fetch(
          '/mcp',
          buildMcpRequestInit(
            'events/unsubscribe',
            {
              name: 'alert.issue',
              arguments: { accountId: 'acct_ttl', service: 'billing' },
              delivery: { url: hookUrl }
            },
            { 'x-demo-user': 'user_ttl', 'x-demo-accounts': 'acct_ttl' }
          )
        )
        expect(res.status).toBe(200)
        return (await res.json()) as { error?: { code: number } }
      },
      (body) => body.error?.code === EventErrorCode.NotFound,
      { timeoutMs: 5_000, intervalMs: 50 }
    )
    expect(unsubBody).toMatchObject({ error: { code: EventErrorCode.NotFound } })
  }, 15_000)

  it('retries transient 500 webhook failures via real Queue and delivers a signed terminated webhook on POST /admin/revoke', async () => {
    const webhookSecret = makeWebhookSecret(41)
    const hookUrl = `${RECEIVER_URL}/retry-and-revoke`

    // 1. Subscribe to alert.issue.
    const subRes = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/subscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_revoke', service: 'payments' },
          delivery: { mode: 'webhook', url: hookUrl, secret: webhookSecret.raw }
        },
        { 'x-demo-user': 'user_revoke', 'x-demo-accounts': 'acct_revoke' }
      )
    )
    expect(subRes.status).toBe(200)
    const subBody = (await subRes.json()) as { result: { id: string } }
    const subscriptionId = subBody.result.id
    expect(subscriptionId).toMatch(/^sub_/)
    expect(verifications).toHaveLength(1)

    // 2. Fail the first event delivery attempt with HTTP 500 so real Queue retries and succeeds with HTTP 200.
    transientFailuresRemaining.set(hookUrl, 1)
    const ingressRes = await server.fetch(
      `/webhooks/upstream/${encodeURIComponent(subscriptionId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-upstream-secret': UPSTREAM_SECRET
        },
        body: JSON.stringify({
          correlationId: 'corr_retry_1',
          accountId: 'acct_revoke',
          service: 'payments',
          severity: 'warning',
          summary: 'Transient failure before retry succeeds'
        })
      }
    )
    expect(ingressRes.status).toBe(202)

    const eventAttempts = await waitFor(
      () => deliveries.filter((d) => d.url === hookUrl && d.json.name === 'alert.issue'),
      (list) => list.length === 2,
      { timeoutMs: 15_000 }
    )
    const [firstAttempt, secondAttempt] = eventAttempts
    expect(firstAttempt!.headers.get('webhook-id')).toMatch(/^msg_[A-Za-z0-9_-]+$/)
    expect(secondAttempt!.headers.get('webhook-id')).toBe(firstAttempt!.headers.get('webhook-id'))
    expect(secondAttempt!.headers.get('x-mcp-subscription-id')).toBe(subscriptionId)
    expect(secondAttempt!.json).toMatchObject({
      eventId: 'acct_revoke:corr_retry_1',
      name: 'alert.issue',
      data: {
        accountId: 'acct_revoke',
        service: 'payments',
        severity: 'warning',
        summary: 'Transient failure before retry succeeds'
      }
    })
    expect(
      await verifyWebhookSignature({
        secret: webhookSecret.bytes,
        webhookId: secondAttempt!.headers.get('webhook-id')!,
        timestampSec: secondAttempt!.headers.get('webhook-timestamp')!,
        rawBody: secondAttempt!.rawBody,
        signatureHeader: secondAttempt!.headers.get('webhook-signature')!
      })
    ).toBe(true)

    // 3. Revoke via POST /admin/revoke and verify a signed `{ type: 'terminated' }` envelope arrives over real Queue.
    const revokeRes = await server.fetch('/admin/revoke', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-upstream-secret': UPSTREAM_SECRET
      },
      body: JSON.stringify({
        principal: 'user_revoke',
        event: 'alert.issue',
        reason: 'Account access revoked'
      })
    })
    expect(revokeRes.status).toBe(200)
    expect(await revokeRes.json()).toEqual({ revokedCount: 1 })

    const terminatedDeliveries = await waitFor(
      () => deliveries.filter((d) => d.url === hookUrl && d.json.type === 'terminated'),
      (list) => list.length === 1,
      { timeoutMs: 15_000 }
    )
    const terminated = terminatedDeliveries[0]!
    expect(terminated.headers.get('user-agent')).toBe(WEBHOOK_USER_AGENT)
    expect(terminated.headers.get('x-mcp-subscription-id')).toBe(subscriptionId)
    expect(terminated.json).toMatchObject({
      type: 'terminated',
      error: {
        code: EventErrorCode.Forbidden,
        message: 'Forbidden',
        data: { reason: 'Account access revoked' }
      }
    })
    expect(
      await verifyWebhookSignature({
        secret: webhookSecret.bytes,
        webhookId: terminated.headers.get('webhook-id')!,
        timestampSec: terminated.headers.get('webhook-timestamp')!,
        rawBody: terminated.rawBody,
        signatureHeader: terminated.headers.get('webhook-signature')!
      })
    ).toBe(true)

    // 4. Confirm the revoked subscription is removed from SQLite storage.
    const unsubRes = await server.fetch(
      '/mcp',
      buildMcpRequestInit(
        'events/unsubscribe',
        {
          name: 'alert.issue',
          arguments: { accountId: 'acct_revoke', service: 'payments' },
          delivery: { url: hookUrl }
        },
        { 'x-demo-user': 'user_revoke', 'x-demo-accounts': 'acct_revoke' }
      )
    )
    expect(unsubRes.status).toBe(200)
    expect(await unsubRes.json()).toMatchObject({ error: { code: EventErrorCode.NotFound } })
  }, 20_000)

  it('streams delivery.push: { handle } in workerd without DO/Queue and awaits async ReadableStream.cancel() on expiry', async () => {
    let cleanupFinished = false
    const tailEvent = event({
      name: 'workers.tail.direct',
      inputSchema: z.object({ script: z.string().min(1) }),
      payloadSchema: z.object({ seq: z.number().int(), message: z.string() }),
      delivery: {
        push: {
          handle: async ({ args }) => ({
            cursor: `${args.script}:0`,
            maxDurationMs: 60,
            events: new ReadableStream<DirectPushItem<{ seq: number; message: string }>>({
              start(controller) {
                controller.enqueue({
                  eventId: `${args.script}:1`,
                  cursor: `${args.script}:1`,
                  data: { seq: 1, message: `live from ${args.script}` }
                })
              },
              async cancel() {
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, 30)
                })
                cleanupFinished = true
              }
            })
          })
        }
      }
    })

    const directServer = createServer({
      name: 'direct-push-workerd',
      version: '1.0.0',
      events: [tailEvent]
    })

    const res = await directServer.fetch(
      new Request(
        'https://example.com/mcp',
        buildMcpRequestInit('events/stream', {
          name: 'workers.tail.direct',
          arguments: { script: 'api-worker' }
        })
      )
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')

    const reader = createSseReader(res.body!)
    const frames: Array<Record<string, unknown>> = []
    for (let i = 0; i < 4; i++) {
      const ev = await reader.nextEvent(5_000)
      frames.push(JSON.parse(ev.data) as Record<string, unknown>)
    }
    await reader.cancel()

    expect(frames.map((f) => f.method ?? 'result')).toEqual([
      'notifications/events/active',
      'notifications/events/event',
      'notifications/events/terminated',
      'result'
    ])
    expect(frames[0]?.params).toMatchObject({ cursor: 'api-worker:0', truncated: false })
    expect(frames[1]?.params).toMatchObject({
      eventId: 'api-worker:1',
      cursor: 'api-worker:1',
      data: { seq: 1, message: 'live from api-worker' }
    })
    expect((frames[2]?.params as { error?: { code?: number } })?.error?.code).toBe(
      EventErrorCode.Forbidden
    )
    expect(cleanupFinished).toBe(true)
  })
})
