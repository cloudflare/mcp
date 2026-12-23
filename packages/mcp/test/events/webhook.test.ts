// Keep fixture factories in the test that defines their inputs.
/* oxlint-disable unicorn/consistent-function-scoping */
// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-known-value-widening, quality/no-unsafe-dictionary-type, typescript/no-unsafe-call, typescript/no-unsafe-return, typescript/no-unsafe-type-assertion */
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  createContextKey,
  createContext,
  createServer,
  tool,
  withPrincipal,
  principalOf
} from '../../src/index.js'
import type { HandleContext } from '../../src/index.js'
// oxlint-disable-next-line import/no-namespace -- The test inspects the module’s complete public export surface.
import * as eventsExports from '../../src/beta/events/index.js'
import {
  DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES,
  EventErrorCode,
  createEventsExtension,
  event,
  eventsOf
} from '../../src/beta/events/index.js'
import type {
  EventRuntime,
  WebhookAuthorizeAction,
  WebhookUnsubscribeReason
} from '../../src/beta/events/index.js'
import type {
  SecretAad,
  WebhookEgress,
  WebhookEgressContext
} from '../../src/beta/events/runtime.js'
import {
  MCP_SUBSCRIPTION_ID_HEADER,
  MIN_RATE_LIMIT_RETRY_DELAY_MS,
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  buildSignedWebhookRequest,
  canonicalJson,
  classifyDeliveryResponse,
  computeWebhookRetryDelayMs,
  createAesGcmSecretCipher,
  importAesGcmSecretKey,
  parseRetryAfterMs,
  sendWebhookDelivery,
  signStandardWebhook,
  validateAndCanonicalizeWebhookUrl,
  validateWebhookSecret,
  verifyStandardWebhookSignature,
  verifyWebhookEndpoint
} from '../../src/beta/events/webhook/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { encodeBase64 } from '../../src/openapi/bytes.js'
import { kAuth } from '../../src/oauth/auth.js'
import { authOf, withAuth as withOAuth } from '../../src/oauth/index.js'
import { mcpRequest } from './helpers.js'
import {
  MODERN_VERSION,
  base64Sentinel,
  modernRequest,
  openSseReader,
  sendModern
} from './helpers.js'

function makeWebhookSecret(byteLength = 32, fill = 0xab): string {
  const bytes = new Uint8Array(byteLength)
  for (let i = 0; i < byteLength; i += 1) {
    bytes[i] = (fill + i) & 0xff
  }
  return `whsec_${encodeBase64(bytes)}`
}

interface CapturedWebhook {
  readonly url: string
  readonly method: string
  readonly redirect: RequestRedirect
  readonly headers: Headers
  readonly rawBody: string
  readonly json: any
}

function createEchoWebhookHandler(
  onDelivery?: (captured: CapturedWebhook) => Response | Promise<Response>,
  onVerification?: (captured: CapturedWebhook) => Response | Promise<Response>
): {
  readonly requests: Array<CapturedWebhook>
  readonly verifications: Array<CapturedWebhook>
  readonly deliveries: Array<CapturedWebhook>
  readonly handler: (request: Request) => Promise<Response>
} {
  const requests: Array<CapturedWebhook> = []
  const verifications: Array<CapturedWebhook> = []
  const deliveries: Array<CapturedWebhook> = []

  return {
    requests,
    verifications,
    deliveries,
    async handler(request: Request): Promise<Response> {
      const rawBody = await request.text()
      const json = JSON.parse(rawBody)
      const captured: CapturedWebhook = {
        url: request.url,
        method: request.method,
        redirect: request.redirect,
        headers: new Headers(request.headers),
        rawBody,
        json
      }
      requests.push(captured)
      if (json.type === 'verification') {
        verifications.push(captured)
        if (onVerification) {
          return onVerification(captured)
        }
        return Response.json({ challenge: json.challenge }, { status: 200 })
      }
      deliveries.push(captured)
      if (onDelivery) {
        return onDelivery(captured)
      }
      return new Response('ok', { status: 200 })
    }
  }
}

describe('MCP Events Beta — webhook delivery (events/subscribe & events/unsubscribe)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  const SECRET_A = makeWebhookSecret(32, 0x11)
  const SECRET_B = makeWebhookSecret(32, 0x22)
  const SECRET_ROTATED = makeWebhookSecret(48, 0x33)

  const OrderAlert = event({
    name: 'order.alert',
    inputSchema: z.object({ orderId: z.string() }),
    payloadSchema: z.object({
      orderId: z.string(),
      status: z.enum(['placed', 'paid', 'fulfilled'])
    }),
    matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
    delivery: { poll: true, push: true, webhook: true }
  })

  async function sendAs(
    server: {
      fetch(
        request: Request,
        options?: { context?: ReturnType<typeof createContext> }
      ): Promise<Response>
    },
    principal: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    init?: Parameters<typeof modernRequest>[2]
  ): Promise<{ readonly status: number; readonly response: Response; readonly body: any }> {
    const context = createContext()
    if (principal !== undefined) {
      withPrincipal(context, principal)
    }
    const response = await server.fetch(modernRequest(method, params, init), { context })
    const text = await response.text()
    const body = text.startsWith('{') ? JSON.parse(text) : text
    return { status: response.status, response, body }
  }

  it('never leaks beta webhook exports onto the stable package root or speculative internals onto the beta/events barrel', () => {
    expect('createAesGcmSecretCipher' in rootExports).toBe(false)
    expect('importAesGcmSecretKey' in rootExports).toBe(false)
    expect('signStandardWebhook' in rootExports).toBe(false)
    expect('verifyStandardWebhookSignature' in rootExports).toBe(false)
    expect('validateWebhookSecret' in rootExports).toBe(false)

    expect('createAesGcmSecretCipher' in eventsExports).toBe(false)
    expect('importAesGcmSecretKey' in eventsExports).toBe(false)
    expect('signStandardWebhook' in eventsExports).toBe(false)
    expect('validateWebhookSecret' in eventsExports).toBe(false)
    expect('verifyStandardWebhookSignature' in eventsExports).toBe(false)
    expect('MCP_SUBSCRIPTION_ID_HEADER' in eventsExports).toBe(false)
    expect('STANDARD_WEBHOOK_ID_HEADER' in eventsExports).toBe(false)
    expect('STANDARD_WEBHOOK_SIGNATURE_HEADER' in eventsExports).toBe(false)
    expect('STANDARD_WEBHOOK_TIMESTAMP_HEADER' in eventsExports).toBe(false)

    expect(Object.keys(eventsExports).sort()).toEqual([
      'DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES',
      'EVENTS_EXTENSION_ID',
      'EventError',
      'EventErrorCode',
      'createEventsExtension',
      'event',
      'eventsOf'
    ])
  })

  it('advertises webhook in events/list only when enabled AND supported by runtime, and fails fast if zero modes are supported', async () => {
    const PollOnly = event({
      name: 'poll.only',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })
    const WebhookOnly = event({
      name: 'webhook.only',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { webhook: true }
    })
    const PollAndWebhook = event({
      name: 'poll.and.webhook',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true, webhook: true }
    })

    // Runtime with full webhook support (memoryEventRuntime with explicit fetch)
    const fullServer = createServer({
      name: 'full-webhooks',
      version: '1.0.0',
      events: [PollOnly, WebhookOnly, PollAndWebhook],
      eventRuntime: memoryEventRuntime({ fetch: createEchoWebhookHandler().handler })
    })
    const fullList = await sendModern(fullServer, 'events/list')
    expect(
      fullList.body.result.events.map((e: any) => ({ name: e.name, delivery: e.delivery }))
    ).toEqual([
      { name: 'poll.only', delivery: ['poll'] },
      { name: 'webhook.only', delivery: ['webhook'] },
      { name: 'poll.and.webhook', delivery: ['poll', 'webhook'] }
    ])

    // Subscribing to a poll-only event returns -32026 Unsupported
    const unsupportedOnEvent = await sendAs(fullServer, 'alice', 'events/subscribe', {
      name: 'poll.only',
      delivery: { mode: 'webhook', url: 'https://hooks.example.com/a', secret: SECRET_A }
    })
    expect(unsupportedOnEvent.body.error.code).toBe(EventErrorCode.Unsupported)
    expect(unsupportedOnEvent.body.error.data).toEqual({
      feature: 'deliveryMode',
      value: 'webhook'
    })

    // Runtime WITHOUT subscribe/unsubscribe omits 'webhook' from events/list and returns -32026 on subscribe
    const base = memoryEventRuntime()
    const pollOnlyRuntime: EventRuntime = {
      now: () => base.now(),
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      revoke: (input) => base.revoke(input)
    }
    const noWebhookServer = createServer({
      name: 'no-webhook-runtime',
      version: '1.0.0',
      events: [PollAndWebhook],
      eventRuntime: pollOnlyRuntime
    })
    const limitedList = await sendModern(noWebhookServer, 'events/list')
    expect(limitedList.body.result.events[0].delivery).toEqual(['poll'])

    const unsupportedOnRuntime = await sendAs(noWebhookServer, 'alice', 'events/subscribe', {
      name: 'poll.and.webhook',
      delivery: { mode: 'webhook', url: 'https://hooks.example.com/a', secret: SECRET_A }
    })
    expect(unsupportedOnRuntime.body.error.code).toBe(EventErrorCode.Unsupported)
    expect(unsupportedOnRuntime.body.error.data).toEqual({
      feature: 'deliveryMode',
      value: 'webhook'
    })

    // Webhook-only event with a runtime lacking subscribe fails fast at init
    expect(() =>
      createServer({
        name: 'fail-fast',
        version: '1.0.0',
        events: [WebhookOnly],
        eventRuntime: pollOnlyRuntime
      })
    ).toThrow(/no delivery modes supported/i)

    // Invalid webhook config fails fast at init
    expect(() =>
      createServer({
        name: 'bad-webhook-cfg',
        version: '1.0.0',
        events: [
          event({
            name: 'bad.ttl',
            payloadSchema: z.object({ ok: z.boolean() }),
            delivery: { webhook: { maxTtlMs: 0 } }
          })
        ]
      })
    ).toThrow(/maxTtlMs/)
  })

  it('performs challenge handshake, constant-time mismatch rejection without body echo, (principal, canonicalUrl) cache reuse, and per-destination throttling', async () => {
    let clock = 1_700_000_000_000
    let verifyMode: 'ok' | 'mismatch' | 'http-500' | 'redirect' | 'timeout' | 'tls' | 'conn' = 'ok'

    const hook = createEchoWebhookHandler(undefined, async (captured) => {
      if (verifyMode === 'ok') {
        return Response.json({ challenge: captured.json.challenge }, { status: 200 })
      }
      if (verifyMode === 'mismatch') {
        return Response.json(
          { challenge: `${captured.json.challenge}X`, secretBody: 'INTERNAL_SHOULD_NEVER_LEAK' },
          { status: 200, headers: { 'x-secret-header': 'LEAKY_HEADER' } }
        )
      }
      if (verifyMode === 'http-500') {
        return new Response('INTERNAL_SERVER_STACK_TRACE', {
          status: 500,
          headers: { 'x-internal': 'secret' }
        })
      }
      if (verifyMode === 'redirect') {
        return new Response('redirecting', {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest' }
        })
      }
      if (verifyMode === 'timeout') {
        const err = new Error('request timed out')
        err.name = 'TimeoutError'
        throw err
      }
      if (verifyMode === 'tls') {
        throw new Error('ERR_TLS_CERT_ALTNAME_INVALID: secret cert detail')
      }
      throw new Error('ECONNREFUSED 10.0.0.5:8443')
    })

    const runtime = memoryEventRuntime({
      now: () => clock,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'verify-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    // 1. Challenge mismatch -> -32027 CallbackEndpointError { reason: 'challenge_failed' } with NO body/header echo
    verifyMode = 'mismatch'
    const mismatchRes = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify1.example.com/hook', secret: SECRET_A }
    })
    expect(mismatchRes.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(mismatchRes.body.error.data).toEqual({ reason: 'challenge_failed' })
    expect(JSON.stringify(mismatchRes.body)).not.toContain('INTERNAL_SHOULD_NEVER_LEAK')
    expect(JSON.stringify(mismatchRes.body)).not.toContain('LEAKY_HEADER')

    // Verify challenge POST headers & Standard Webhooks signature
    expect(hook.verifications).toHaveLength(1)
    const vReq = hook.verifications[0]!
    expect(vReq.redirect).toBe('manual')
    expect(vReq.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toMatch(
      /^msg_verification_[A-Za-z0-9_-]+$/
    )
    expect(vReq.headers.get(MCP_SUBSCRIPTION_ID_HEADER)).toMatch(/^sub_[0-9a-f]{32}$/)
    const parsedSecretA = validateWebhookSecret(SECRET_A)
    expect(parsedSecretA.ok).toBe(true)
    if (parsedSecretA.ok) {
      const validSig = await verifyStandardWebhookSignature({
        secret: parsedSecretA.bytes,
        webhookId: vReq.headers.get(STANDARD_WEBHOOK_ID_HEADER)!,
        timestampSec: vReq.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
        rawBody: vReq.rawBody,
        signatureHeader: vReq.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
      })
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(validSig).toBe(true)
    }

    // 2. Non-2xx / 3xx / timeout / tls / connection errors map to fixed CallbackErrorReason without leaking details
    verifyMode = 'http-500'
    const err500 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify-err1.example.com/hook', secret: SECRET_A }
    })
    expect(err500.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(err500.body.error.data).toEqual({ reason: 'challenge_failed' })
    expect(JSON.stringify(err500.body)).not.toContain('INTERNAL_SERVER_STACK_TRACE')

    verifyMode = 'redirect'
    const err302 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify-err2.example.com/hook', secret: SECRET_A }
    })
    expect(err302.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(err302.body.error.data).toEqual({ reason: 'challenge_failed' })

    verifyMode = 'timeout'
    const errTimeout = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify-err3.example.com/hook', secret: SECRET_A }
    })
    expect(errTimeout.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(errTimeout.body.error.data).toEqual({ reason: 'timeout' })

    verifyMode = 'tls'
    const errTls = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify-err4.example.com/hook', secret: SECRET_A }
    })
    expect(errTls.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(errTls.body.error.data).toEqual({ reason: 'tls_error' })
    expect(JSON.stringify(errTls.body)).not.toContain('secret cert detail')

    verifyMode = 'conn'
    const errConn = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify-err5.example.com/hook', secret: SECRET_A }
    })
    expect(errConn.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(errConn.body.error.data).toEqual({ reason: 'connection_refused' })
    expect(JSON.stringify(errConn.body)).not.toContain('10.0.0.5')

    // 3. Per-destination verification throttling (-32025 ResourceExhausted after default 10 challenges/60s to verify1.example.com)
    verifyMode = 'ok'
    const secondAttempt = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify1.example.com/hook', secret: SECRET_A }
    })
    expect(secondAttempt.body.result.resultType).toBe('complete')

    // Same (alice, canonicalUrl) with different arguments AND non-canonical URL casing/:443 hits verification cache (0 new challenges!)
    const verificationsBeforeCacheHit = hook.verifications.length
    const cachedHit = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o2' },
      delivery: { mode: 'webhook', url: 'https://VERIFY1.EXAMPLE.COM:443/hook', secret: SECRET_A }
    })
    expect(cachedHit.body.result.resultType).toBe('complete')
    expect(cachedHit.body.result.id).not.toBe(secondAttempt.body.result.id)
    expect(hook.verifications.length).toBe(verificationsBeforeCacheHit)

    // Exhaust bob's 10 uncached verification attempts in the 60s window for verify1.example.com
    for (let i = 1; i <= 10; i += 1) {
      const res = await sendAs(server, 'bob', 'events/subscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: {
          mode: 'webhook',
          url: `https://verify1.example.com/hook-${i}`,
          secret: SECRET_A
        }
      })
      expect(res.body.result.resultType).toBe('complete')
    }

    // Different principal (bob) to the SAME destination host is NOT covered by alice's cache,
    // and hits the per-destination challenge throttle (10 attempts on verify1.example.com in 60s window -> -32025!)
    const verificationsBeforeThrottle = hook.verifications.length
    const throttled = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify1.example.com/hook', secret: SECRET_B }
    })
    expect(throttled.body.error.code).toBe(EventErrorCode.ResourceExhausted)
    expect(throttled.body.error.data).toEqual({ limit: 'verification_challenges', max: 10 })

    // After throttle window passes, bob's verification challenge is allowed and succeeds
    clock += 61_000
    const bobOk = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://verify1.example.com/hook', secret: SECRET_B }
    })
    expect(bobOk.body.result.resultType).toBe('complete')
    expect(hook.verifications.length).toBe(verificationsBeforeThrottle + 1)
  })

  it('signs deliveries with Standard Webhooks v1 HMAC-SHA256, unique per-(subscription, occurrence) webhook-id, redirect: manual, and payload size cap', async () => {
    const clock = 1_700_000_000_000
    let deliveryResponseStatus = 200

    const hook = createEchoWebhookHandler(() => {
      if (deliveryResponseStatus === 302) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.internal/' } })
      }
      return new Response('ok', { status: deliveryResponseStatus })
    })

    const runtime = memoryEventRuntime({
      now: () => clock,
      fetch: hook.handler,
      maxPayloadBytes: 512
    })
    const server = createServer({
      name: 'signing-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    const subA = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://a.example.com/hook', secret: SECRET_A }
    })
    const subB = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://b.example.com/hook', secret: SECRET_B }
    })
    const subIdA = subA.body.result.id as string
    const subIdB = subB.body.result.id as string
    expect(subIdA).not.toBe(subIdB)

    // Publish ONE occurrence matching BOTH subscriptions
    await server.events.publish(OrderAlert, {
      eventId: 'upstream_evt_unique_999',
      timestamp: '2026-12-10T00:00:00.000Z',
      data: { orderId: 'o1', status: 'paid' }
    })
    await runtime.flush()

    expect(hook.deliveries).toHaveLength(2)
    const delA = hook.deliveries.find((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === subIdA)!
    const delB = hook.deliveries.find((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === subIdB)!
    expect(delA).toBeDefined()
    expect(delB).toBeDefined()

    // Unique random webhook-id per (subscription, occurrence), never derived from eventId
    const idA = delA.headers.get(STANDARD_WEBHOOK_ID_HEADER)!
    const idB = delB.headers.get(STANDARD_WEBHOOK_ID_HEADER)!
    expect(idA).not.toBe(idB)
    expect(idA).not.toContain('upstream_evt_unique_999')
    expect(idB).not.toContain('upstream_evt_unique_999')
    expect(idA).toMatch(/^msg_[A-Za-z0-9_-]+$/)
    expect(delA.redirect).toBe('manual')
    expect(delA.headers.get('content-type')).toBe('application/json')

    // Verify Standard Webhooks v1 HMAC-SHA256 signatures for each subscription with its own secret
    const secretABytes = validateWebhookSecret(SECRET_A)
    const secretBBytes = validateWebhookSecret(SECRET_B)
    expect(secretABytes.ok && secretBBytes.ok).toBe(true)
    if (secretABytes.ok && secretBBytes.ok) {
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(
        await verifyStandardWebhookSignature({
          secret: secretABytes.bytes,
          webhookId: idA,
          timestampSec: delA.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
          rawBody: delA.rawBody,
          signatureHeader: delA.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
        })
      ).toBe(true)
      // Cross-secret verification MUST fail
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(
        await verifyStandardWebhookSignature({
          secret: secretBBytes.bytes,
          webhookId: idA,
          timestampSec: delA.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
          rawBody: delA.rawBody,
          signatureHeader: delA.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
        })
      ).toBe(false)
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(
        await verifyStandardWebhookSignature({
          secret: secretBBytes.bytes,
          webhookId: idB,
          timestampSec: delB.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
          rawBody: delB.rawBody,
          signatureHeader: delB.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
        })
      ).toBe(true)
    }

    // Verify both verifications and deliveries were sent through fetch
    expect(hook.verifications).toHaveLength(2)
    expect(hook.deliveries).toHaveLength(2)

    // Also verify internal WebhookEgress helper passes purpose/eventName/subscriptionId context directly
    const egressContexts: Array<WebhookEgressContext> = []
    const internalEgress: WebhookEgress = {
      fetch(request, context) {
        egressContexts.push(context)
        return hook.handler(request)
      }
    }
    if (secretABytes.ok) {
      const vRes = await verifyWebhookEndpoint({
        egress: internalEgress,
        url: 'https://a.example.com/hook',
        eventName: 'order.alert',
        subscriptionId: subIdA,
        timestampSec: Math.floor(clock / 1000),
        secret: secretABytes.bytes
      })
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(vRes).toEqual({ ok: true })
      const dRes = await sendWebhookDelivery({
        egress: internalEgress,
        url: 'https://a.example.com/hook',
        eventName: 'order.alert',
        subscriptionId: subIdA,
        webhookId: 'msg_internal_test',
        timestampSec: Math.floor(clock / 1000),
        secret: secretABytes.bytes,
        rawBody: JSON.stringify({ ok: true })
      })
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(dRes).toEqual({ outcome: 'ok', status: 200 })
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(egressContexts).toEqual([
        { eventName: 'order.alert', subscriptionId: subIdA, purpose: 'verification' },
        { eventName: 'order.alert', subscriptionId: subIdA, purpose: 'delivery' }
      ])
    }

    // 3xx redirect response is treated as non-retryable failure (no follow, no retry)
    deliveryResponseStatus = 302
    const deliveriesBefore302 = hook.deliveries.length
    await server.events.publish(OrderAlert, {
      eventId: 'evt_redirect',
      data: { orderId: 'o1', status: 'fulfilled' }
    })
    await runtime.flush()
    expect(
      hook.deliveries.slice(deliveriesBefore302).map((d) => d.json.type ?? d.json.eventId)
    ).toEqual(['evt_redirect', 'evt_redirect', 'gap', 'gap'])
    // Calling flush again does NOT retry the 302
    await runtime.flush()
    expect(
      hook.deliveries.slice(deliveriesBefore302).map((d) => d.json.type ?? d.json.eventId)
    ).toEqual(['evt_redirect', 'evt_redirect', 'gap', 'gap'])

    // Payload size cap: oversized body is non-retryable and never posted over egress
    deliveryResponseStatus = 200
    const deliveriesBeforeOversize = hook.deliveries.length
    await server.events.publish(OrderAlert, {
      eventId: 'evt_oversized',
      data: { orderId: 'o1', status: 'paid' },
      _meta: { huge: 'x'.repeat(1024) }
    })
    await runtime.flush()
    expect(hook.deliveries.slice(deliveriesBeforeOversize).map((d) => d.json.type)).toEqual([
      'gap',
      'gap'
    ])

    // Refresh shows lastError: 'http_4xx' after oversized / 302 failure
    const refresh = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://a.example.com/hook', secret: SECRET_A }
    })
    expect(refresh.body.result.deliveryStatus.lastError).toBe('http_4xx')
  })

  it('enforces SecretCipher AES-256-GCM encryption and strict AAD binding', async () => {
    const cipher = createAesGcmSecretCipher()
    const secretBytes = validateWebhookSecret(SECRET_A)
    expect(secretBytes.ok).toBe(true)
    if (!secretBytes.ok) {
      return
    }

    const aad: SecretAad = { serverName: 'orders-mcp', subscriptionId: 'sub_1234', kid: 'k1' }
    const sealed = await cipher.encrypt(secretBytes.bytes, aad)
    expect(sealed.v).toBe(1)
    expect(sealed.alg).toBe('A256GCM')
    expect(sealed.ciphertext).not.toBe(SECRET_A)
    expect(sealed.ciphertext).not.toBe(encodeBase64(secretBytes.bytes))

    // Round-trip with matching AAD succeeds
    const decrypted = await cipher.decrypt(sealed, aad)
    expect(decrypted).toEqual(secretBytes.bytes)

    // Wrong serverName, wrong subscriptionId, or wrong kid MUST fail decryption
    await expect(
      cipher.decrypt(sealed, { serverName: 'other-mcp', subscriptionId: 'sub_1234', kid: 'k1' })
    ).rejects.toMatchObject({ name: 'OperationError' })
    await expect(
      cipher.decrypt(sealed, { serverName: 'orders-mcp', subscriptionId: 'sub_other', kid: 'k1' })
    ).rejects.toMatchObject({ name: 'OperationError' })
    await expect(
      cipher.decrypt(sealed, { serverName: 'orders-mcp', subscriptionId: 'sub_1234', kid: 'k2' })
    ).rejects.toThrow('Sealed secret key identifier mismatch')

    // importAesGcmSecretKey accepts 32-byte keys and rejects invalid key lengths
    const importedKey = await importAesGcmSecretKey(new Uint8Array(32).fill(0xab))
    const keyedCipher = createAesGcmSecretCipher(importedKey)
    const sealedWithKey = await keyedCipher.encrypt(secretBytes.bytes, aad)
    expect(await keyedCipher.decrypt(sealedWithKey, aad)).toEqual(secretBytes.bytes)
    await expect(importAesGcmSecretKey(new Uint8Array(16))).rejects.toThrow(RangeError)
  })

  it('rejects invalid secrets, non-HTTPS/credentialed URLs (-32602), unauthenticated calls (-32024), and cross-principal unsubscribe (-32023)', async () => {
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'validation-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    // Unauthenticated subscribe & unsubscribe -> -32024 Forbidden (no verification sent)
    const unauthSub = await sendAs(server, undefined, 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
    })
    expect(unauthSub.body.error.code).toBe(EventErrorCode.Forbidden)

    const unauthUnsub = await sendAs(server, undefined, 'events/unsubscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { url: 'https://ok.example.com/hook' }
    })
    expect(unauthUnsub.body.error.code).toBe(EventErrorCode.Forbidden)

    // Invalid whsec_ secrets -> -32602 InvalidParams (no verification sent)
    const badSecrets = [
      'not_prefixed_' + encodeBase64(new Uint8Array(32)),
      'whsec_',
      'whsec_' + encodeBase64(new Uint8Array(23)), // too short (<24 bytes)
      'whsec_' + encodeBase64(new Uint8Array(65)), // too long (>64 bytes)
      'whsec_not-valid-base64!!!',
      'whsec_' + encodeBase64(new Uint8Array(32)).replace(/=+$/, ''), // non-canonical unpadded
      'whsec_ ' + encodeBase64(new Uint8Array(32)) // whitespace
    ]
    for (const secret of badSecrets) {
      const res = await sendAs(server, 'alice', 'events/subscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret }
      })
      expect(res.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    }

    // Non-HTTPS or credentialed URLs -> -32602 InvalidParams (no verification sent)
    const badUrls = [
      'http://insecure.example.com/hook',
      'ftp://files.example.com/hook',
      'https://user:pass@creds.example.com/hook',
      'https://user@creds.example.com/hook',
      'not-a-url',
      ' https://spaced.example.com/hook'
    ]
    for (const url of badUrls) {
      const res = await sendAs(server, 'alice', 'events/subscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: { mode: 'webhook', url, secret: SECRET_A }
      })
      expect(res.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    }

    // Wrong delivery.mode -> -32602
    const badMode = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'push', url: 'https://ok.example.com/hook', secret: SECRET_A }
    })
    expect(badMode.body.error.code).toBe(ProtocolErrorCode.InvalidParams)

    // None of the invalid attempts triggered any verification POST
    expect(hook.verifications).toHaveLength(0)

    // Subscribe as alice, then attempt unsubscribe as bob -> -32023 NotFound (no cross-principal leak)
    const aliceSub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
    })
    expect(aliceSub.body.result.resultType).toBe('complete')

    const bobUnsub = await sendAs(server, 'bob', 'events/unsubscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { url: 'https://ok.example.com/hook' }
    })
    expect(bobUnsub.body.error.code).toBe(EventErrorCode.NotFound)
    expect(bobUnsub.body.error.data).toEqual({ kind: 'subscription' })

    // Alice's subscription is STILL active and receives deliveries
    await server.events.publish(OrderAlert, {
      eventId: 'still_alive',
      data: { orderId: 'o1', status: 'paid' }
    })
    await runtime.flush()
    expect(hook.deliveries).toHaveLength(1)

    // Alice unsubscribes -> succeeds, and subsequent unsubscribe returns -32023
    const aliceUnsub = await sendAs(server, 'alice', 'events/unsubscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { url: 'https://ok.example.com/hook' }
    })
    expect(aliceUnsub.body.result).toMatchObject({ resultType: 'complete' })

    const aliceUnsubAgain = await sendAs(server, 'alice', 'events/unsubscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { url: 'https://ok.example.com/hook' }
    })
    expect(aliceUnsubAgain.body.error.code).toBe(EventErrorCode.NotFound)
  })

  it('enforces strict subscribe ordering (authorize -> verification -> onSubscribe -> activate) and rolls back via onUnsubscribe on activation failure', async () => {
    const trace: Array<string> = []
    let verifySucceeds = false
    let onSubscribeThrows = false
    let authMode: 'allow' | 'deny' | 'step-up' = 'allow'
    const unsubscribedIds: Array<string> = []

    const hook = createEchoWebhookHandler(undefined, async (captured) => {
      trace.push(`verify:${captured.headers.get(MCP_SUBSCRIPTION_ID_HEADER)}`)
      if (!verifySucceeds) {
        return Response.json({ challenge: 'wrong' }, { status: 200 })
      }
      return Response.json({ challenge: captured.json.challenge }, { status: 200 })
    })

    const OrderedEvent = event({
      name: 'ordered.event',
      inputSchema: z.object({ tenant: z.string() }),
      payloadSchema: z.object({ tenant: z.string() }),
      matches: ({ args, occurrence }) => args.tenant === occurrence.data.tenant,
      delivery: {
        webhook: {
          authorize: async ({ action }) => {
            trace.push(`authorize:${action}`)
            if (authMode === 'deny') {
              return false
            }
            if (authMode === 'step-up') {
              throw new Response('Need scope', {
                status: 403,
                headers: { 'www-authenticate': 'Bearer scope="events:write"' }
              })
            }
            return true
          },
          onSubscribe: async ({ subscriptionId, args }) => {
            trace.push(`onSubscribe:${subscriptionId}:${args.tenant}`)
            if (onSubscribeThrows) {
              throw new Error('Upstream alert provisioning failed')
            }
          },
          onUnsubscribe: async ({ subscriptionId }) => {
            trace.push(`onUnsubscribe:${subscriptionId}`)
            unsubscribedIds.push(subscriptionId)
          }
        }
      }
    })

    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'order-test',
      version: '1.0.0',
      events: [OrderedEvent],
      eventRuntime: runtime
    })

    // 1. stepUp Response from authorize -> HTTP 403 without sending verification or calling onSubscribe
    authMode = 'step-up'
    const stepUpRes = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'ordered.event',
        arguments: { tenant: 't1' },
        delivery: { mode: 'webhook', url: 'https://ord.example.com/hook', secret: SECRET_A }
      }),
      { context: withPrincipal('alice') }
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toBe('Bearer scope="events:write"')
    expect(trace).toEqual(['authorize:subscribe'])

    // 2. Verification failure -> onSubscribe is NOT called and subscription is NOT activated
    trace.length = 0
    authMode = 'allow'
    verifySucceeds = false
    const verifyFail = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ordered.event',
      arguments: { tenant: 't1' },
      delivery: { mode: 'webhook', url: 'https://ord.example.com/hook', secret: SECRET_A }
    })
    expect(verifyFail.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(trace.map((t) => t.split(':')[0])).toEqual(['authorize', 'verify'])

    // 3. onSubscribe throw -> subscription is NOT activated and onUnsubscribe is NOT called
    trace.length = 0
    verifySucceeds = true
    onSubscribeThrows = true
    const provFail = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ordered.event',
      arguments: { tenant: 't1' },
      delivery: { mode: 'webhook', url: 'https://ord.example.com/hook', secret: SECRET_A }
    })
    expect(provFail.body.error).toBeDefined()
    expect(trace.map((t) => t.split(':')[0])).toEqual(['authorize', 'verify', 'onSubscribe'])
    expect(unsubscribedIds).toEqual([])
    await server.events.publish(OrderedEvent, {
      eventId: 'should_not_deliver',
      data: { tenant: 't1' }
    })
    await runtime.flush()
    expect(hook.deliveries).toHaveLength(0)

    // 4. Activation failure AFTER onSubscribe succeeds -> rollback calls onUnsubscribe({ subscriptionId })
    trace.length = 0
    onSubscribeThrows = false
    const encryptSpy = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockRejectedValueOnce(new Error('KMS unavailable'))
    const activateFail = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ordered.event',
      arguments: { tenant: 't1' },
      delivery: { mode: 'webhook', url: 'https://ord.example.com/hook', secret: SECRET_A }
    })
    encryptSpy.mockRestore()
    expect(activateFail.body.error).toBeDefined()
    // Note: verification was cached from step 3, so trace goes authorize -> onSubscribe -> onUnsubscribe
    expect(trace.map((t) => t.split(':')[0])).toEqual(['authorize', 'onSubscribe', 'onUnsubscribe'])
    expect(unsubscribedIds).toHaveLength(1)
    await server.events.publish(OrderedEvent, {
      eventId: 'still_not_active',
      data: { tenant: 't1' }
    })
    await runtime.flush()
    expect(hook.deliveries).toHaveLength(0)

    // 5. Full success in strict order on fresh URL -> activates and delivers!
    trace.length = 0
    const ok = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ordered.event',
      arguments: { tenant: 't1' },
      delivery: { mode: 'webhook', url: 'https://ord-fresh.example.com/hook', secret: SECRET_A }
    })
    expect(ok.body.result.resultType).toBe('complete')
    const subId = ok.body.result.id as string
    expect(trace).toEqual(['authorize:subscribe', `verify:${subId}`, `onSubscribe:${subId}:t1`])
    await server.events.publish(OrderedEvent, { eventId: 'now_active', data: { tenant: 't1' } })
    await runtime.flush()
    expect(hook.deliveries).toHaveLength(1)
    expect(hook.deliveries[0]!.json.eventId).toBe('now_active')
  })

  it('reconciles TTL clamping, live authorize maxTtlMs, ttlMs: null rules, and expires subscriptions with credentialless onUnsubscribe', async () => {
    let clock = 1_700_000_000_000
    let authMaxTtlMs: number | undefined
    const expiredCallbacks: Array<string> = []

    const BoundedEvent = event({
      name: 'ttl.bounded',
      payloadSchema: z.object({ n: z.number() }),
      delivery: {
        webhook: {
          authorize: () =>
            authMaxTtlMs !== undefined ? { allow: true as const, maxTtlMs: authMaxTtlMs } : true,
          maxTtlMs: 60_000,
          defaultTtlMs: 30_000,
          onUnsubscribe: ({ subscriptionId }) => {
            expiredCallbacks.push(subscriptionId)
          }
        }
      }
    })

    const NoExpiryEvent = event({
      name: 'ttl.noexpiry',
      payloadSchema: z.object({ n: z.number() }),
      delivery: {
        webhook: {
          authorize: () =>
            authMaxTtlMs !== undefined ? { allow: true as const, maxTtlMs: authMaxTtlMs } : true,
          maxTtlMs: null,
          defaultTtlMs: 45_000
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    const server = createServer({
      name: 'ttl-test',
      version: '1.0.0',
      events: [BoundedEvent, NoExpiryEvent],
      eventRuntime: runtime
    })

    // 1. Omitted ttlMs uses defaultTtlMs (30_000)
    const def = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.bounded',
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/1', secret: SECRET_A }
    })
    expect(def.body.result.refreshBefore).toBe(new Date(clock + 30_000).toISOString())

    // 2. Client ttlMs > maxTtlMs clamped to maxTtlMs (60_000)
    const clampedEvent = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.bounded',
      ttlMs: 999_999,
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/2', secret: SECRET_A }
    })
    expect(clampedEvent.body.result.refreshBefore).toBe(new Date(clock + 60_000).toISOString())

    // 3. Client ttlMs: null on finite-TTL event does NOT grant no-expiry (clamps to finite maxTtlMs per ext-events@c77b84395e)
    const declinedNoExpiry = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.bounded',
      ttlMs: null,
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/3', secret: SECRET_A }
    })
    expect(declinedNoExpiry.body.result.refreshBefore).toBe(new Date(clock + 60_000).toISOString())

    // 4. Live authorize { allow: true, maxTtlMs: 10_000 } clamps even shorter
    authMaxTtlMs = 10_000
    const clampedAuth = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.bounded',
      ttlMs: 50_000,
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/4', secret: SECRET_A }
    })
    const shortSubId = clampedAuth.body.result.id as string
    expect(clampedAuth.body.result.refreshBefore).toBe(new Date(clock + 10_000).toISOString())

    // Live authorize finite cap ALSO prevents no-expiry on NoExpiryEvent
    const clampedNoExpiryByAuth = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.noexpiry',
      ttlMs: null,
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/5', secret: SECRET_A }
    })
    expect(clampedNoExpiryByAuth.body.result.refreshBefore).toBe(
      new Date(clock + 10_000).toISOString()
    )

    // 5. NoExpiryEvent grants refreshBefore: null when client requests ttlMs: null and authorize doesn't cap
    authMaxTtlMs = undefined
    const grantedNoExpiry = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.noexpiry',
      ttlMs: null,
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/6', secret: SECRET_A }
    })
    expect(grantedNoExpiry.body.result.refreshBefore).toBeNull()

    // Finite suggestion on NoExpiryEvent MUST NOT grant null
    const finiteOnNoExpiry = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'ttl.noexpiry',
      ttlMs: 25_000,
      delivery: { mode: 'webhook', url: 'https://ttl.example.com/7', secret: SECRET_A }
    })
    expect(finiteOnNoExpiry.body.result.refreshBefore).toBe(new Date(clock + 25_000).toISOString())

    // 6. Advancing clock past shortSubId's 10s TTL silently reclaims subscription: stops deliveries,
    // calls onUnsubscribe once, and does NOT emit a `terminated` (-32024 Forbidden) envelope.
    clock += 10_000
    await server.events.publish(BoundedEvent, { eventId: 'after_expiry', data: { n: 1 } })
    await runtime.flush()

    expect(expiredCallbacks).toContain(shortSubId)
    expect(expiredCallbacks.filter((id) => id === shortSubId)).toHaveLength(1)
    const shortSubDeliveries = hook.deliveries.filter(
      (d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === shortSubId
    )
    expect(shortSubDeliveries).toHaveLength(0)

    // No-expiry subscription still delivers even after advancing clock by a year
    clock += 365 * 24 * 60 * 60 * 1000
    await server.events.publish(NoExpiryEvent, { eventId: 'still_forever', data: { n: 99 } })
    await runtime.flush()
    const foreverDelivery = hook.deliveries.find(
      (d) =>
        d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === grantedNoExpiry.body.result.id &&
        d.json.eventId === 'still_forever'
    )
    expect(foreverDelivery).toBeDefined()
  })

  it('supports WebhookAuthorizeResult.expiresAtMs, Math.min with maxTtlMs, fail-closed expiry rejection, and AuthContext.expiresAt integration', async () => {
    const clock = 1_700_000_000_000
    let authResult:
      | boolean
      | { readonly allow: true; readonly maxTtlMs?: number; readonly expiresAtMs?: number }
      | { readonly allow: false; readonly reason?: string } = true

    const ExpiryEvent = event({
      name: 'ttl.expiresat',
      payloadSchema: z.object({ n: z.number() }),
      delivery: {
        webhook: {
          authorize: () => authResult,
          maxTtlMs: 60_000,
          defaultTtlMs: 30_000
        }
      }
    })

    const TokenBoundEvent = event({
      name: 'ttl.tokenbound',
      payloadSchema: z.object({ n: z.number() }),
      delivery: {
        webhook: {
          authorize: (_input, ctx) => {
            const expiresAt = authOf(ctx)?.expiresAt
            if (expiresAt === undefined) {
              return { allow: false, reason: 'Missing token expiry' }
            }
            return { allow: true, expiresAtMs: expiresAt * 1000 }
          },
          maxTtlMs: 60_000,
          defaultTtlMs: 30_000
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    const server = createServer({
      name: 'webhook-expiry-test',
      version: '1.0.0',
      events: [ExpiryEvent, TokenBoundEvent],
      eventRuntime: runtime
    })

    // 1. expiresAtMs alone clamps granted TTL to expiresAtMs - currentMs
    authResult = { allow: true, expiresAtMs: clock + 12_000 }
    const sub1 = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'ttl.expiresat',
        ttlMs: 50_000,
        delivery: { mode: 'webhook', url: 'https://exp.example.com/1', secret: SECRET_A }
      }),
      { context: withPrincipal('alice').set(kAuth, { scopes: [], userId: 'alice' }) }
    )
    const sub1Body = (await sub1.json()) as { result: { refreshBefore: string } }
    expect(sub1Body.result.refreshBefore).toBe(new Date(clock + 12_000).toISOString())

    // 2. Both maxTtlMs and expiresAtMs -> Math.min wins (expiresAtMs shorter)
    authResult = { allow: true, maxTtlMs: 25_000, expiresAtMs: clock + 8000 }
    const sub2 = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'ttl.expiresat',
        ttlMs: 50_000,
        delivery: { mode: 'webhook', url: 'https://exp.example.com/2', secret: SECRET_A }
      }),
      { context: withPrincipal('alice').set(kAuth, { scopes: [], userId: 'alice' }) }
    )
    const sub2Body = (await sub2.json()) as { result: { refreshBefore: string } }
    expect(sub2Body.result.refreshBefore).toBe(new Date(clock + 8000).toISOString())

    // 3. Both maxTtlMs and expiresAtMs -> Math.min wins (maxTtlMs shorter)
    authResult = { allow: true, maxTtlMs: 5000, expiresAtMs: clock + 20_000 }
    const sub3 = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'ttl.expiresat',
        ttlMs: 50_000,
        delivery: { mode: 'webhook', url: 'https://exp.example.com/3', secret: SECRET_A }
      }),
      { context: withPrincipal('alice').set(kAuth, { scopes: [], userId: 'alice' }) }
    )
    const sub3Body = (await sub3.json()) as { result: { refreshBefore: string } }
    expect(sub3Body.result.refreshBefore).toBe(new Date(clock + 5000).toISOString())

    // 4. Expired / < 1ms remaining / accidental epoch seconds / non-finite expiresAtMs -> denied with -32024 Forbidden
    for (const invalid of [
      { allow: true as const, expiresAtMs: clock },
      { allow: true as const, expiresAtMs: clock + 0.5 },
      { allow: true as const, expiresAtMs: clock - 1000 },
      { allow: true as const, expiresAtMs: Math.floor(clock / 1000) + 60 },
      { allow: true as const, expiresAtMs: Number.NaN },
      { allow: true as const, expiresAtMs: Number.POSITIVE_INFINITY },
      { allow: true as const, expiresAtMs: Number.NEGATIVE_INFINITY },
      { allow: true as const, maxTtlMs: 10_000, expiresAtMs: clock - 1 }
    ]) {
      authResult = invalid
      const denied = await server.fetch(
        modernRequest('events/subscribe', {
          name: 'ttl.expiresat',
          delivery: { mode: 'webhook', url: 'https://exp.example.com/denied', secret: SECRET_A }
        }),
        { context: withPrincipal('alice').set(kAuth, { scopes: [], userId: 'alice' }) }
      )
      const deniedBody = (await denied.json()) as { error: { code: number } }
      expect(deniedBody.error.code).toBe(EventErrorCode.Forbidden)
    }

    // 5. Integration with AuthContext.expiresAt -> expiresAtMs: expiresAt * 1000
    const tokenOk = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'ttl.tokenbound',
        ttlMs: 60_000,
        delivery: { mode: 'webhook', url: 'https://exp.example.com/token', secret: SECRET_A }
      }),
      {
        context: withPrincipal('alice').set(kAuth, {
          scopes: [],
          userId: 'alice',
          expiresAt: clock / 1000 + 15
        })
      }
    )
    const tokenOkBody = (await tokenOk.json()) as { result: { refreshBefore: string } }
    expect(tokenOkBody.result.refreshBefore).toBe(new Date(clock + 15_000).toISOString())

    const tokenExpired = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'ttl.tokenbound',
        delivery: { mode: 'webhook', url: 'https://exp.example.com/token-exp', secret: SECRET_A }
      }),
      {
        context: withPrincipal('alice').set(kAuth, {
          scopes: [],
          userId: 'alice',
          expiresAt: clock / 1000
        })
      }
    )
    const tokenExpiredBody = (await tokenExpired.json()) as { error: { code: number } }
    expect(tokenExpiredBody.error.code).toBe(EventErrorCode.Forbidden)
  })

  it('supports idempotent refresh (same id, action: refresh, secret rotation, deliveryStatus)', async () => {
    let clock = 1_700_000_000_000
    const triggers: Array<string> = []

    const RefreshEvent = event({
      name: 'refresh.event',
      inputSchema: z.object({ a: z.string(), b: z.string() }),
      payloadSchema: z.object({ a: z.string(), b: z.string() }),
      matches: ({ args, occurrence }) =>
        args.a === occurrence.data.a && args.b === occurrence.data.b,
      delivery: {
        webhook: {
          authorize: ({ action }) => {
            triggers.push(action)
            return true
          },
          maxTtlMs: 120_000,
          defaultTtlMs: 60_000
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    const server = createServer({
      name: 'refresh-test',
      version: '1.0.0',
      events: [RefreshEvent],
      eventRuntime: runtime
    })

    const first = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'refresh.event',
      arguments: { a: '1', b: '2' },
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://refresh.example.com/hook', secret: SECRET_A }
    })
    const subId = first.body.result.id as string
    expect(first.body.result.deliveryStatus).toBeUndefined()

    await server.events.publish(RefreshEvent, { eventId: 'before_rot', data: { a: '1', b: '2' } })
    await runtime.flush()

    // Advance 10s and refresh with reordered JSON keys, uppercase URL host/:443, longer TTL, and rotated secret
    clock += 10_000
    const refreshed = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'refresh.event',
      arguments: { b: '2', a: '1' },
      ttlMs: 90_000,
      delivery: {
        mode: 'webhook',
        url: 'https://REFRESH.EXAMPLE.COM:443/hook',
        secret: SECRET_ROTATED
      }
    })
    expect(refreshed.body.result.id).toBe(subId)
    expect(refreshed.body.result.refreshBefore).toBe(new Date(clock + 90_000).toISOString())
    expect(refreshed.body.result.deliveryStatus).toEqual({
      active: true,
      lastDeliveryAt: new Date(1_700_000_000_000).toISOString(),
      lastError: null
    })
    expect(triggers).toEqual(['subscribe', 'refresh'])

    // Subsequent delivery is signed with SECRET_ROTATED (not SECRET_A)
    await server.events.publish(RefreshEvent, { eventId: 'after_rot', data: { a: '1', b: '2' } })
    await runtime.flush()

    const afterRot = hook.deliveries.find((d) => d.json.eventId === 'after_rot')!
    const rotatedBytes = validateWebhookSecret(SECRET_ROTATED)
    const oldBytes = validateWebhookSecret(SECRET_A)
    expect(rotatedBytes.ok && oldBytes.ok).toBe(true)
    if (rotatedBytes.ok && oldBytes.ok) {
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(
        await verifyStandardWebhookSignature({
          secret: rotatedBytes.bytes,
          webhookId: afterRot.headers.get(STANDARD_WEBHOOK_ID_HEADER)!,
          timestampSec: afterRot.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
          rawBody: afterRot.rawBody,
          signatureHeader: afterRot.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
        })
      ).toBe(true)
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(
        await verifyStandardWebhookSignature({
          secret: oldBytes.bytes,
          webhookId: afterRot.headers.get(STANDARD_WEBHOOK_ID_HEADER)!,
          timestampSec: afterRot.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
          rawBody: afterRot.rawBody,
          signatureHeader: afterRot.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
        })
      ).toBe(false)
    }
  })

  it('retries transient 5xx with stable webhook-id & updated timestamp, protects safe cursor watermark, treats 413 and 410 as non-retryable without terminating subscription', async () => {
    let clock = 1_700_000_000_000
    const statusQueueByEventId = new Map<string, Array<number>>([
      ['e1', [503, 502, 500, 200]],
      ['e2', [200]],
      ['e3_413', [413]],
      ['e4_410', [410]],
      ['e5_after_410', [200]]
    ])
    const unsubCalls: Array<string> = []

    const RetryEvent = event({
      name: 'retry.event',
      payloadSchema: z.object({ step: z.string() }),
      delivery: {
        webhook: {
          onUnsubscribe: ({ subscriptionId }) => {
            unsubCalls.push(subscriptionId)
          }
        }
      }
    })

    const hook = createEchoWebhookHandler((captured) => {
      const eventId = captured.json.eventId as string
      const queue = statusQueueByEventId.get(eventId)
      const status = queue && queue.length > 0 ? queue.shift()! : 200
      return new Response(status === 200 ? 'ok' : 'err', { status })
    })

    const runtime = memoryEventRuntime({
      now: () => clock,
      fetch: hook.handler,
      maxRetryAttempts: 4
    })
    const server = createServer({
      name: 'retry-test',
      version: '1.0.0',
      events: [RetryEvent],
      eventRuntime: runtime
    })

    const sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'retry.event',
      delivery: { mode: 'webhook', url: 'https://retry.example.com/hook', secret: SECRET_A }
    })
    const initialCursor = sub.body.result.cursor as string

    // Publish e1 and e2 together
    await server.events.publish(RetryEvent, { eventId: 'e1', data: { step: '1' } })
    await server.events.publish(RetryEvent, { eventId: 'e2', data: { step: '2' } })

    // Pass 1 at t=0: e1 gets 503 (scheduled for t+1000), e2 gets 200 OK.
    // Because e1 is still unacked, e2's payload cursor AND refresh cursor MUST remain at initialCursor!
    await runtime.flush()
    const e1Attempt1 = hook.deliveries.find((d) => d.json.eventId === 'e1')!
    const e2Attempt1 = hook.deliveries.find((d) => d.json.eventId === 'e2')!
    expect(e2Attempt1.json.cursor).toBe(initialCursor)

    const refreshMid = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'retry.event',
      delivery: { mode: 'webhook', url: 'https://retry.example.com/hook', secret: SECRET_A }
    })
    expect(refreshMid.body.result.cursor).toBe(initialCursor)

    // Flushing before backoff elapses (t + 500ms) does NOT retry e1 yet
    clock += 500
    await runtime.flush()
    expect(hook.deliveries.filter((d) => d.json.eventId === 'e1')).toHaveLength(1)

    // Advance to t + 1000ms: e1 retries (attempt 2 -> 502, scheduled for +2000ms)
    clock += 500
    await runtime.flush()
    const e1AttemptsAfter2 = hook.deliveries.filter((d) => d.json.eventId === 'e1')
    expect(e1AttemptsAfter2).toHaveLength(2)
    expect(e1AttemptsAfter2[1]!.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toBe(
      e1Attempt1.headers.get(STANDARD_WEBHOOK_ID_HEADER)
    )
    expect(
      Number(e1AttemptsAfter2[1]!.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER))
    ).toBeGreaterThan(Number(e1Attempt1.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)))

    // Advance by 2000ms: e1 retries (attempt 3 -> 500, scheduled for +4000ms)
    clock += 2000
    await runtime.flush()
    const e1AttemptsAfter3 = hook.deliveries.filter((d) => d.json.eventId === 'e1')
    expect(e1AttemptsAfter3).toHaveLength(3)
    expect(e1AttemptsAfter3[2]!.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toBe(
      e1Attempt1.headers.get(STANDARD_WEBHOOK_ID_HEADER)
    )
    expect(
      Number(e1AttemptsAfter3[2]!.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER))
    ).toBeGreaterThan(Number(e1AttemptsAfter2[1]!.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)))

    // Flushing at +3999ms does NOT retry yet; advancing to +4000ms retries (attempt 4 -> 200 OK!)
    clock += 3999
    await runtime.flush()
    expect(hook.deliveries.filter((d) => d.json.eventId === 'e1')).toHaveLength(3)

    clock += 1
    await runtime.flush()
    const e1AttemptsAfter4 = hook.deliveries.filter((d) => d.json.eventId === 'e1')
    expect(e1AttemptsAfter4).toHaveLength(4)
    expect(e1AttemptsAfter4[3]!.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toBe(
      e1Attempt1.headers.get(STANDARD_WEBHOOK_ID_HEADER)
    )
    expect(
      Number(e1AttemptsAfter4[3]!.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER))
    ).toBeGreaterThan(Number(e1AttemptsAfter3[2]!.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)))

    // Now that e1 succeeded (and e2 was already acked), safe cursor watermark advances past both!
    const refreshAfter = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'retry.event',
      delivery: { mode: 'webhook', url: 'https://retry.example.com/hook', secret: SECRET_A }
    })
    expect(refreshAfter.body.result.cursor).not.toBe(initialCursor)

    // 413 Payload Too Large is non-retryable (attempted once, abandoned, lastError: http_4xx)
    await server.events.publish(RetryEvent, { eventId: 'e3_413', data: { step: '3' } })
    await runtime.flush()
    clock += 10_000
    await runtime.flush()
    expect(hook.deliveries.filter((d) => d.json.eventId === 'e3_413')).toHaveLength(1)

    // 410 Gone is non-retryable for that delivery WITHOUT affecting the subscription (ext-events@c77b84395e MUST)
    await server.events.publish(RetryEvent, { eventId: 'e4_410', data: { step: '4' } })
    await runtime.flush()
    clock += 10_000
    await runtime.flush()
    expect(hook.deliveries.filter((d) => d.json.eventId === 'e4_410')).toHaveLength(1)
    expect(unsubCalls).toEqual([])

    // Subscription remains active after 410 and receives subsequent events
    await server.events.publish(RetryEvent, { eventId: 'e5_after_410', data: { step: '5' } })
    await runtime.flush()
    expect(hook.deliveries.filter((d) => d.json.eventId === 'e5_after_410')).toHaveLength(1)
  })

  it('isolates scoped publish({ subscriptionId }) strictly to that webhook subscription (never leaking to poll, stream, or other webhooks)', async () => {
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'scoped-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    const subA = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://scoped.example.com/a', secret: SECRET_A }
    })
    const subB = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://scoped.example.com/b', secret: SECRET_B }
    })
    const subIdA = subA.body.result.id as string
    const subIdB = subB.body.result.id as string

    // Establish poll cursor and live SSE stream for the same orderId
    const pollBoot = await sendAs(server, 'alice', 'events/poll', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    const streamRes = await server.fetch(
      modernRequest('events/stream', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        cursor: null
      }),
      { context: withPrincipal('alice') }
    )
    const sse = openSseReader(streamRes)
    try {
      expect((await sse.next()).method).toBe('notifications/events/active')

      // Scoped publish to subIdA ONLY
      await server.events.publish(
        OrderAlert,
        { eventId: 'scoped_only_a', data: { orderId: 'o1', status: 'paid' } },
        { subscriptionId: subIdA }
      )
      // Unscoped publish to verify SSE + poll + both webhooks still receive unscoped events
      await server.events.publish(OrderAlert, {
        eventId: 'unscoped_all',
        data: { orderId: 'o1', status: 'fulfilled' }
      })

      await runtime.flush()

      const delA = hook.deliveries
        .filter((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === subIdA)
        .map((d) => d.json.eventId)
      const delB = hook.deliveries
        .filter((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === subIdB)
        .map((d) => d.json.eventId)
      expect(delA).toEqual(['scoped_only_a', 'unscoped_all'])
      expect(delB).toEqual(['unscoped_all'])

      const pollAfter = await sendAs(server, 'alice', 'events/poll', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        cursor: pollBoot.body.result.cursor
      })
      expect(pollAfter.body.result.events.map((e: any) => e.eventId)).toEqual(['unscoped_all'])

      const sseEvent = await sse.next()
      expect(sseEvent.params.eventId).toBe('unscoped_all')
    } finally {
      await sse.cancel()
    }
  })

  it('emits gap envelope on cursor truncation and terminates both SSE streams and webhook subscriptions on revoke() with combined revokedCount', async () => {
    const unsubscribed: Array<string> = []
    const GapRevokeEvent = event({
      name: 'gap.revoke',
      payloadSchema: z.object({ seq: z.number() }),
      delivery: {
        poll: true,
        push: true,
        webhook: {
          onUnsubscribe: ({ subscriptionId }) => {
            unsubscribed.push(subscriptionId)
          }
        }
      }
    })

    let clock = 1_700_000_000_000
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({
      now: () => clock,
      maxJournalSize: 2,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'gap-revoke-test',
      version: '1.0.0',
      events: [GapRevokeEvent],
      eventRuntime: runtime
    })

    const aliceSub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'gap.revoke',
      ttlMs: 3 * 60 * 60 * 1000,
      delivery: { mode: 'webhook', url: 'https://gap.example.com/alice', secret: SECRET_A }
    })
    const bobSub = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'gap.revoke',
      ttlMs: 3 * 60 * 60 * 1000,
      delivery: { mode: 'webhook', url: 'https://gap.example.com/bob', secret: SECRET_B }
    })
    const aliceSubId = aliceSub.body.result.id as string

    // Publish 4 events before flushing with maxJournalSize: 2 -> evicts #1 and #2 from active journal,
    // keeping them retry-safe until the 1-hour orphan safety TTL elapses, then emits coalesced { type: 'gap', cursor }.
    for (let i = 1; i <= 4; i += 1) {
      await server.events.publish(GapRevokeEvent, { eventId: `g_${i}`, data: { seq: i } })
    }
    clock += 60 * 60 * 1000 + 1
    await runtime.flush()

    const aliceDeliveries = hook.deliveries.filter(
      (d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === aliceSubId
    )
    expect(aliceDeliveries[0]!.json.type).toBe('gap')
    expect(typeof aliceDeliveries[0]!.json.cursor).toBe('string')
    expect(aliceDeliveries[0]!.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toMatch(
      /^msg_gap_[A-Za-z0-9_-]+$/
    )
    expect(aliceDeliveries.slice(1).map((d) => d.json.eventId)).toEqual(['g_3', 'g_4'])

    // Open an SSE stream for alice as well, then publish an event (queued, not yet flushed) and revoke alice!
    const aliceStreamRes = await server.fetch(
      modernRequest('events/stream', { name: 'gap.revoke', cursor: null }),
      { context: withPrincipal('alice') }
    )
    const aliceSse = openSseReader(aliceStreamRes)
    try {
      expect((await aliceSse.next()).method).toBe('notifications/events/active')

      await server.events.publish(GapRevokeEvent, {
        eventId: 'dropped_on_revoke',
        data: { seq: 5 }
      })

      // Revoke alice -> terminates BOTH SSE stream + webhook subscription (revokedCount: 2), drops queued webhook delivery, calls onUnsubscribe
      const revokeRes = await server.events.revoke({
        principal: 'alice',
        reason: 'Token revoked by admin'
      })
      expect(revokeRes).toEqual({ revokedCount: 2 })
      expect(unsubscribed).toEqual([aliceSubId])

      const sseTail = await aliceSse.drain()
      expect(sseTail.some((m) => m.method === 'notifications/events/terminated')).toBe(true)

      await runtime.flush()

      const alicePostRevoke = hook.deliveries
        .filter((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === aliceSubId)
        .slice(aliceDeliveries.length)
      expect(alicePostRevoke).toHaveLength(1)
      expect(alicePostRevoke[0]!.json).toEqual({
        type: 'terminated',
        error: {
          code: EventErrorCode.Forbidden,
          message: 'Forbidden',
          data: { reason: 'Token revoked by admin' }
        }
      })
      expect(alicePostRevoke[0]!.headers.get(STANDARD_WEBHOOK_ID_HEADER)).toMatch(
        /^msg_terminated_[A-Za-z0-9_-]+$/
      )

      // Bob's webhook subscription is unaffected and still received 'dropped_on_revoke'
      const bobEvents = hook.deliveries
        .filter((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER) === bobSub.body.result.id)
        .map((d) => d.json.eventId)
      expect(bobEvents).toContain('dropped_on_revoke')
    } finally {
      await aliceSse.cancel()
    }
  })

  it('validates routing headers (-32020) and legacy protocol revisions (-32601) on events/subscribe and events/unsubscribe', async () => {
    const RegionWebhook = event({
      name: 'region.webhook',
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
      matches: ({ args, occurrence }) => args.region === occurrence.data.region,
      delivery: { webhook: true }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'webhook-headers',
      version: '1.0.0',
      events: [RegionWebhook],
      eventRuntime: runtime
    })

    // Legacy protocol revisions -> -32601 MethodNotFound on both subscribe & unsubscribe
    for (const version of ['2025-06-18', '2025-11-25']) {
      for (const method of ['events/subscribe', 'events/unsubscribe']) {
        const legacyRes = await server.fetch(
          mcpRequest(
            method,
            {
              name: 'region.webhook',
              arguments: { region: 'us-east1' },
              delivery: { mode: 'webhook', url: 'https://hdr.example.com/hook', secret: SECRET_A }
            },
            { headers: { 'mcp-protocol-version': version } }
          )
        )
        expect(((await legacyRes.json()) as { error: { code: number } }).error.code).toBe(
          ProtocolErrorCode.MethodNotFound
        )
      }
    }

    // Missing / mismatched Mcp-Method & Mcp-Name on subscribe AND unsubscribe -> HTTP 400 -32020
    for (const method of ['events/subscribe', 'events/unsubscribe']) {
      const params = {
        name: 'region.webhook',
        arguments: { region: 'us-east1' },
        delivery: { mode: 'webhook', url: 'https://hdr.example.com/hook', secret: SECRET_A }
      }
      const missingMethod = await sendAs(server, 'alice', method, params, { mcpMethod: null })
      expect(missingMethod.status).toBe(400)
      expect(missingMethod.body.error.code).toBe(EventErrorCode.HeaderMismatch)

      const wrongMethod = await sendAs(server, 'alice', method, params, {
        mcpMethod: 'events/poll'
      })
      expect(wrongMethod.status).toBe(400)
      expect(wrongMethod.body.error.code).toBe(EventErrorCode.HeaderMismatch)

      const missingName = await sendAs(server, 'alice', method, params, { mcpName: null })
      expect(missingName.status).toBe(400)
      expect(missingName.body.error.code).toBe(EventErrorCode.HeaderMismatch)

      const wrongName = await sendAs(server, 'alice', method, params, { mcpName: 'other.event' })
      expect(wrongName.status).toBe(400)
      expect(wrongName.body.error.code).toBe(EventErrorCode.HeaderMismatch)

      // Missing / mismatched Mcp-Param-Region -> HTTP 400 -32020
      const missingParam = await sendAs(server, 'alice', method, params)
      expect(missingParam.status).toBe(400)
      expect(missingParam.body.error.code).toBe(EventErrorCode.HeaderMismatch)

      const wrongParam = await sendAs(server, 'alice', method, params, {
        headers: { 'mcp-param-region': 'eu-west1' }
      })
      expect(wrongParam.status).toBe(400)
      expect(wrongParam.body.error.code).toBe(EventErrorCode.HeaderMismatch)
    }

    // Valid Base64 sentinel Mcp-Name + matching Mcp-Param-Region succeeds for subscribe AND unsubscribe
    const okSub = await sendAs(
      server,
      'alice',
      'events/subscribe',
      {
        name: 'region.webhook',
        arguments: { region: 'us-east1' },
        delivery: { mode: 'webhook', url: 'https://hdr.example.com/hook', secret: SECRET_A }
      },
      { mcpName: base64Sentinel('region.webhook'), headers: { 'mcp-param-region': 'us-east1' } }
    )
    expect(okSub.status).toBe(200)
    expect(okSub.body.result.resultType).toBe('complete')

    const okUnsub = await sendAs(
      server,
      'alice',
      'events/unsubscribe',
      {
        name: 'region.webhook',
        arguments: { region: 'us-east1' },
        delivery: { url: 'https://hdr.example.com/hook' }
      },
      { mcpName: base64Sentinel('region.webhook'), headers: { 'mcp-param-region': 'us-east1' } }
    )
    expect(okUnsub.status).toBe(200)
    expect(okUnsub.body.result).toMatchObject({ resultType: 'complete' })
  })

  it('replays missed matching occurrences from cursor (respecting maxAgeMs and reporting truncated: true on stale cursors)', async () => {
    let clock = 1_700_000_000_000
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    const server = createServer({
      name: 'replay-webhook',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    // Bootstrap cursor via poll at t=0
    const boot = await sendAs(server, 'alice', 'events/poll', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    const startCursor = boot.body.result.cursor as string

    // Publish an old event at t=1000, a non-matching event at t=1500, and a fresh event at t=20_000
    clock += 1000
    await server.events.publish(OrderAlert, {
      eventId: 'old_o1',
      timestamp: new Date(clock).toISOString(),
      data: { orderId: 'o1', status: 'placed' }
    })
    clock += 500
    await server.events.publish(OrderAlert, {
      eventId: 'other_order',
      timestamp: new Date(clock).toISOString(),
      data: { orderId: 'o2', status: 'placed' }
    })
    clock += 18_500
    await server.events.publish(OrderAlert, {
      eventId: 'fresh_o1',
      timestamp: new Date(clock).toISOString(),
      data: { orderId: 'o1', status: 'paid' }
    })

    // Subscribe with startCursor + maxAgeMs: 5_000 -> skips old_o1 (truncated: true), replays fresh_o1!
    const sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      cursor: startCursor,
      maxAgeMs: 5000,
      delivery: { mode: 'webhook', url: 'https://replay.example.com/hook', secret: SECRET_A }
    })
    expect(sub.body.result.resultType).toBe('complete')
    expect(sub.body.result.truncated).toBe(true)

    await runtime.flush()
    expect(hook.deliveries.map((d) => d.json.eventId)).toEqual(['fresh_o1'])
  })

  it('blocks localhost and non-globally-routable IPv4/IPv6 literals by default with -32602 and zero verification POSTs', async () => {
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'ssrf-url-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    const disallowedUrls = [
      'https://localhost/hook',
      'https://localhost:8443/hook',
      'https://sub.localhost/hook',
      'https://localhost./hook',
      'https://0.0.0.0/hook',
      'https://10.0.0.1/hook',
      'https://100.64.0.1/hook',
      'https://127.0.0.1/hook',
      'https://127.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://172.16.0.1/hook',
      'https://192.168.1.1/hook',
      'https://224.0.0.1/hook',
      'https://255.255.255.255/hook',
      'https://[::]/hook',
      'https://[::1]/hook',
      'https://[::127.0.0.1]/hook',
      'https://[::169.254.169.254]/hook',
      'https://[2001::1]/hook',
      'https://[2001:1ff::1]/hook',
      'https://[2001:db8::1]/hook',
      'https://[2002:7f00:1::1]/hook',
      'https://[3fff::1]/hook',
      'https://[3fff:0fff::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fd12:3456::1]/hook',
      'https://[fe80::1]/hook',
      'https://[ff02::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[::ffff:10.0.0.1]/hook'
    ]

    for (const url of disallowedUrls) {
      const subRes = await sendAs(server, 'alice', 'events/subscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: { mode: 'webhook', url, secret: SECRET_A }
      })
      expect(subRes.body.error?.code, `Expected -32602 for ${url}`).toBe(
        ProtocolErrorCode.InvalidParams
      )

      const unsubRes = await sendAs(server, 'alice', 'events/unsubscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: { url }
      })
      expect(unsubRes.body.error?.code, `Expected -32602 on unsubscribe for ${url}`).toBe(
        ProtocolErrorCode.InvalidParams
      )
    }

    expect(hook.verifications).toHaveLength(0)

    // Public IPv6 literal is accepted end-to-end
    const ipv6Sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://[2606:4700:4700::1111]/hook', secret: SECRET_A }
    })
    expect(ipv6Sub.body.result?.resultType).toBe('complete')

    // Public IP literals and explicit allowPrivateHosts opt-in are accepted by validateAndCanonicalizeWebhookUrl
    expect(validateAndCanonicalizeWebhookUrl('https://93.184.216.34/hook').ok).toBe(true)
    expect(validateAndCanonicalizeWebhookUrl('https://[2606:4700:4700::1111]/hook').ok).toBe(true)
    expect(validateAndCanonicalizeWebhookUrl('https://[::127.0.0.1]/hook').ok).toBe(false)
    expect(validateAndCanonicalizeWebhookUrl('https://[::169.254.169.254]/hook').ok).toBe(false)
    expect(validateAndCanonicalizeWebhookUrl('https://[3fff::1]/hook').ok).toBe(false)
    expect(validateAndCanonicalizeWebhookUrl('https://localhost/hook').ok).toBe(false)
    expect(
      validateAndCanonicalizeWebhookUrl('https://localhost/hook', { allowPrivateHosts: true }).ok
    ).toBe(true)
    expect(
      validateAndCanonicalizeWebhookUrl('https://127.0.0.1/hook', { allowPrivateHosts: true }).ok
    ).toBe(true)
  })

  it('rejects response.redirected === true (200 OK) as defense-in-depth for both verification and delivery', async () => {
    let clock = 1_700_000_000_000
    let simulateRedirectedVerification = true
    let deliveryAttempts = 0

    const mockFetch = async (request: Request): Promise<Response> => {
      const json = JSON.parse(await request.text())
      if (json.type === 'verification') {
        const res = Response.json({ challenge: json.challenge }, { status: 200 })
        if (simulateRedirectedVerification) {
          Object.defineProperty(res, 'redirected', { value: true })
        }
        return res
      }
      if (json.type === 'gap') {
        return new Response(null)
      }
      deliveryAttempts += 1
      const res = new Response('ok', { status: 200 })
      Object.defineProperty(res, 'redirected', { value: true })
      return res
    }

    const runtime = memoryEventRuntime({ now: () => clock, fetch: mockFetch, maxRetryAttempts: 3 })
    const server = createServer({
      name: 'redirected-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    // 1. Redirected 200 OK during verification -> -32027 challenge_failed
    const verifyRejected = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://redir.example.com/hook', secret: SECRET_A }
    })
    expect(verifyRejected.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(verifyRejected.body.error.data).toEqual({ reason: 'challenge_failed' })

    // 2. Allow verification cleanly, then simulate redirected 200 OK on delivery -> non-retryable http_4xx (1 attempt)
    simulateRedirectedVerification = false
    const sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://redir.example.com/hook', secret: SECRET_A }
    })
    expect(sub.body.result.resultType).toBe('complete')

    await server.events.publish(OrderAlert, {
      eventId: 'redir_evt',
      data: { orderId: 'o1', status: 'paid' }
    })
    await runtime.flush()
    clock += 10_000
    await runtime.flush()
    expect(deliveryAttempts).toBe(1)

    const refresh = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://redir.example.com/hook', secret: SECRET_A }
    })
    expect(refresh.body.result.deliveryStatus.lastError).toBe('http_4xx')
    expect(refresh.body.result.deliveryStatus.lastDeliveryAt).toBeNull()
  })

  it('preserves timeout classification (-32027 timeout) when verification aborts mid-body read', async () => {
    vi.useFakeTimers()
    let startedPull!: () => void
    const bodyPulling = new Promise<void>((resolve) => {
      startedPull = resolve
    })
    const runtime = memoryEventRuntime({
      fetch: async () => {
        const stalledBody = new ReadableStream<Uint8Array>({
          pull() {
            startedPull()
            // Intentionally never enqueues or closes to simulate a stalled 200 OK body
          }
        })
        return new Response(stalledBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
    })
    const server = createServer({
      name: 'midbody-timeout',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    const resPromise = sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://stall.example.com/hook', secret: SECRET_A }
    })
    await bodyPulling
    await vi.advanceTimersByTimeAsync(5000)
    const res = await resPromise
    expect(res.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    expect(res.body.error.data).toEqual({ reason: 'timeout' })
  })

  it('shares per-destination verification throttle across different ports on the same hostname', async () => {
    const clock = 1_700_000_000_000
    const hook = createEchoWebhookHandler(undefined, () =>
      Response.json({ challenge: 'nope' }, { status: 200 })
    )
    const runtime = memoryEventRuntime({
      now: () => clock,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'port-throttle',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    for (let i = 0; i < 10; i += 1) {
      const r = await sendAs(server, 'alice', 'events/subscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: {
          mode: 'webhook',
          url: `https://ports.example.com:${8443 + i}/hook`,
          secret: SECRET_A
        }
      })
      expect(r.body.error.code).toBe(EventErrorCode.CallbackEndpointError)
    }

    // 11th port on the same hostname hits the shared per-hostname rate limit (-32025, default max: 10)
    const r11 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://ports.example.com:8453/hook', secret: SECRET_A }
    })
    expect(r11.body.error.code).toBe(EventErrorCode.ResourceExhausted)
    expect(r11.body.error.data).toEqual({ limit: 'verification_challenges', max: 10 })
    expect(hook.verifications).toHaveLength(10)
  })

  it('preserves toJSON() values (such as Date) in canonicalJson and derives distinct subscription IDs for JSON transforms while rejecting Date filter outputs', async () => {
    const d1 = new Date('2026-01-01T00:00:00.000Z')
    const d2 = new Date('2026-01-02T00:00:00.000Z')
    expect(canonicalJson({ b: d1, a: 1 })).toBe('{"a":1,"b":"2026-01-01T00:00:00.000Z"}')
    expect(canonicalJson({ b: d1, a: 1 })).not.toBe(canonicalJson({ b: d2, a: 1 }))

    const DateEvent = event({
      name: 'date.event',
      inputSchema: z.object({ since: z.string().transform((s) => new Date(s)) }),
      payloadSchema: z.object({ at: z.string() }),
      matches: ({ args, occurrence }) => Date.parse(occurrence.data.at) >= args.since.getTime(),
      delivery: { webhook: true }
    })

    const TimestampEvent = event({
      name: 'timestamp.event',
      inputSchema: z.object({ since: z.string().transform((s) => Date.parse(s)) }),
      payloadSchema: z.object({ at: z.string() }),
      matches: ({ args, occurrence }) => Date.parse(occurrence.data.at) >= args.since,
      delivery: { webhook: true }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'date-sub-test',
      version: '1.0.0',
      events: [DateEvent, TimestampEvent],
      eventRuntime: runtime
    })

    const rejected = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'date.event',
      arguments: { since: '2026-01-01T00:00:00.000Z' },
      delivery: { mode: 'webhook', url: 'https://dates.example.com/hook', secret: SECRET_A }
    })
    expect(rejected.body.error?.code).toBe(ProtocolErrorCode.InvalidParams)

    const sub1 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'timestamp.event',
      arguments: { since: '2026-01-01T00:00:00.000Z' },
      delivery: { mode: 'webhook', url: 'https://dates.example.com/hook', secret: SECRET_A }
    })
    const sub2 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'timestamp.event',
      arguments: { since: '2026-01-02T00:00:00.000Z' },
      delivery: { mode: 'webhook', url: 'https://dates.example.com/hook', secret: SECRET_A }
    })
    expect(sub1.body.result.id).not.toBe(sub2.body.result.id)
  })

  it('isolates secret decryption failures per subscription in flush() without starving other subscriptions', async () => {
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'decrypt-isolation',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://iso-a.example.com/hook', secret: SECRET_A }
    })
    const subB = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://iso-b.example.com/hook', secret: SECRET_B }
    })

    await server.events.publish(OrderAlert, {
      eventId: 'evt_iso',
      data: { orderId: 'o1', status: 'paid' }
    })

    // Fail decryption for the first subscription (alice) only; flush() MUST still deliver to bob
    const decryptSpy = vi
      .spyOn(crypto.subtle, 'decrypt')
      .mockRejectedValueOnce(new Error('KMS key revoked for subscription A'))
    await expect(runtime.flush()).resolves.toBeUndefined()
    decryptSpy.mockRestore()
    expect(hook.deliveries.map((d) => d.json.type ?? d.json.eventId)).toEqual(['evt_iso', 'gap'])
    expect(hook.deliveries[0]!.headers.get(MCP_SUBSCRIPTION_ID_HEADER)).toBe(subB.body.result.id)
    expect(hook.deliveries[0]!.json.eventId).toBe('evt_iso')
  })

  it('does not advertise webhook when runtime implements subscribe without unsubscribe, and rejects non-integer timestampSec', async () => {
    const base = memoryEventRuntime()
    const partialRuntime: EventRuntime = {
      now: () => base.now(),
      publish: (input) => base.publish(input),
      poll: (input) => base.poll(input),
      subscribe: (input) => base.subscribe(input),
      revoke: (input) => base.revoke(input)
    }

    const server = createServer({
      name: 'partial-runtime',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: partialRuntime
    })
    const list = await sendModern(server, 'events/list')
    expect(list.body.result.events[0].delivery).toEqual(['poll'])

    const secret = validateWebhookSecret(SECRET_A)
    expect(secret.ok).toBe(true)
    if (secret.ok) {
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      await expect(
        signStandardWebhook({
          secret: secret.bytes,
          webhookId: 'msg_1',
          timestampSec: 1_700_000_000.5,
          rawBody: '{}'
        })
      ).rejects.toThrow(RangeError)
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      await expect(
        signStandardWebhook({
          secret: secret.bytes,
          webhookId: 'msg_1',
          timestampSec: -1,
          rawBody: '{}'
        })
      ).rejects.toThrow(RangeError)
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      await expect(
        buildSignedWebhookRequest({
          url: 'https://example.com/hook',
          subscriptionId: 'sub_1',
          webhookId: 'msg_1',
          timestampSec: Number.NaN,
          secret: secret.bytes,
          rawBody: '{}'
        })
      ).rejects.toThrow(RangeError)
    }
  })

  it.each([
    { app: undefined, sdk: 12, expected: 12 },
    { app: undefined, sdk: -1, expected: undefined },
    { app: 25, sdk: 12, expected: 12 },
    { app: 8, sdk: 12, expected: 8 },
    { app: Number.NaN, sdk: 12, expected: 12 }
  ])(
    'uses the earliest finite webhook expiry with app=$app and SDK=$sdk',
    async ({ app, sdk, expected }) => {
      const now = 1_800_000_000
      const runtime = memoryEventRuntime({
        now: () => now * 1000,
        fetch: createEchoWebhookHandler().handler
      })
      const spec = event({
        name: 'ttl.sdk',
        payloadSchema: z.object({}),
        delivery: {
          webhook: { authorize: (_, ctx) => authOf(ctx)?.scopes.includes('app:read') ?? false }
        }
      })
      const extension = createEventsExtension({ events: [spec], eventRuntime: runtime })
      const auth = { scopes: ['app:read'], ...(app !== undefined && { expiresAt: now + app }) }
      const context = withOAuth({ principal: 'account:42', auth })
      const request = modernRequest('events/subscribe', {
        name: spec.name,
        ttlMs: 50_000,
        delivery: { mode: 'webhook', url: 'https://raw-sdk.example.com/hook', secret: SECRET_A }
      })
      const response = await extension.handleRequest(request, { context }, (ext, req) =>
        createMcpHandler(
          () => new McpServer({ name: 'raw-sdk-app', version: '1.0.0' }, { extensions: [ext] }),
          { responseMode: 'auto' }
        ).fetch(req, {
          authInfo: { token: 'tok', clientId: 'sdk-client', scopes: [], expiresAt: now + sdk }
        })
      )
      const outcome =
        expected === undefined
          ? { error: { code: EventErrorCode.Forbidden } }
          : { result: { refreshBefore: new Date((now + expected) * 1000).toISOString() } }
      expect(await response.json()).toMatchObject(outcome)
      expect(authOf(context)).toBe(auth)
      expect(authOf(context)?.expiresAt).toBe(app === undefined ? undefined : now + app)
    }
  )

  it('attaches createEventsExtension to a raw SDK McpServer via handleRequest and createMcpHandler', async () => {
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const eventsExt = createEventsExtension({
      events: [OrderAlert],
      eventRuntime: runtime,
      serverName: 'raw-sdk-app'
    })
    const { events } = eventsExt

    const serve = (
      request: Request,
      options?: {
        principal?: string
        authInfo?: {
          token: string
          clientId: string
          scopes: Array<string>
          extra?: Record<string, unknown>
        }
      }
    ) =>
      eventsExt.handleRequest(
        request,
        { context: withPrincipal(options?.principal ?? '') },
        (ext, req) =>
          createMcpHandler(
            () => new McpServer({ name: 'raw-sdk-app', version: '1.0.0' }, { extensions: [ext] }),
            { responseMode: 'auto' }
          ).fetch(req, options)
      )

    // 1. events/list
    const listRes = await serve(modernRequest('events/list'))
    expect(listRes.status).toBe(200)
    const listBody = await listRes.json()
    expect(listBody.result.events.map((e: any) => e.name)).toEqual(['order.alert'])
    expect(listBody.result.events[0].delivery).toEqual(['poll', 'push', 'webhook'])

    // 2. events/poll bootstrap -> publish via events facade -> poll
    const bootRes = await serve(
      modernRequest('events/poll', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        cursor: null
      })
    )
    const bootBody = await bootRes.json()
    await events.publish(OrderAlert, {
      eventId: 'sdk_evt_1',
      data: { orderId: 'o1', status: 'paid' }
    })

    const pollRes = await serve(
      modernRequest('events/poll', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        cursor: bootBody.result.cursor
      })
    )
    const pollBody = await pollRes.json()
    expect(pollBody.result.events.map((e: any) => e.eventId)).toEqual(['sdk_evt_1'])

    // 3. events/subscribe & events/unsubscribe using SDK authInfo alongside an explicit principal
    const authInfo = {
      token: 'tok',
      clientId: 'sdk-client',
      scopes: ['events:write'],
      extra: { userId: 'alice-sdk' }
    }
    for (const principal of [undefined, '   ']) {
      const denied = await serve(
        modernRequest('events/subscribe', {
          name: 'order.alert',
          arguments: { orderId: 'o1' },
          delivery: { mode: 'webhook', url: 'https://raw-sdk.example.com/hook', secret: SECRET_A }
        }),
        {
          authInfo: { token: 'tok', clientId: 'sdk-client', scopes: [] },
          ...(principal !== undefined && { principal })
        }
      )
      expect((await denied.json()).error.code).toBe(EventErrorCode.Forbidden)
    }
    const subRes = await serve(
      modernRequest('events/subscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: { mode: 'webhook', url: 'https://raw-sdk.example.com/hook', secret: SECRET_A }
      }),
      { authInfo, principal: 'account:alice' }
    )
    const subBody = await subRes.json()
    expect(subBody.result.resultType).toBe('complete')

    await events.publish(OrderAlert, {
      eventId: 'sdk_evt_2',
      data: { orderId: 'o1', status: 'fulfilled' }
    })
    await runtime.flush()
    expect(hook.deliveries.map((d) => d.json.eventId)).toEqual(['sdk_evt_2'])

    const unsubRes = await serve(
      modernRequest('events/unsubscribe', {
        name: 'order.alert',
        arguments: { orderId: 'o1' },
        delivery: { url: 'https://raw-sdk.example.com/hook' }
      }),
      { authInfo, principal: 'account:alice' }
    )
    const unsubBody = await unsubRes.json()
    expect(unsubBody.result).toMatchObject({ resultType: 'complete' })
  })

  it('supports { allow: false, reason }, thrown Response, explicit ProtocolError propagation, and runs delivery.webhook.authorize on subscribe/refresh/unsubscribe', async () => {
    const authCalls: Array<{ action: string; orderId: string }> = []
    let mode:
      | 'allow'
      | 'deny'
      | 'deny-reason'
      | 'response'
      | 'protocol-error'
      | 'unclassified-error' = 'allow'

    const evaluateAuth = (action: string, orderId: string) => {
      authCalls.push({ action, orderId })
      if (mode === 'deny') {
        return false
      }
      if (mode === 'deny-reason') {
        return { allow: false as const, reason: 'Order belongs to another tenant' }
      }
      if (mode === 'response') {
        throw new Response('Step-up required', {
          status: 403,
          headers: { 'www-authenticate': 'Bearer scope="events:manage"' }
        })
      }
      if (mode === 'protocol-error') {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          'Upstream auth service unavailable'
        )
      }
      if (mode === 'unclassified-error') {
        throw new Error('secret internal error detail')
      }
      return true
    }

    const AuthzEvent = event({
      name: 'authz.event',
      inputSchema: z.object({ orderId: z.string() }),
      payloadSchema: z.object({ orderId: z.string() }),
      matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
      delivery: {
        poll: {
          authorize: ({ args }) => evaluateAuth('poll', args.orderId)
        },
        webhook: {
          authorize: ({ args, action }) => evaluateAuth(action, args.orderId)
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'authz-dx-test',
      version: '1.0.0',
      events: [AuthzEvent],
      eventRuntime: runtime
    })

    // 1. { allow: false, reason } surfaces the custom denial message on -32024 Forbidden
    mode = 'deny-reason'
    const customDenied = await sendAs(server, 'alice', 'events/poll', {
      name: 'authz.event',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    expect(customDenied.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(customDenied.body.error.message).toContain('Order belongs to another tenant')

    // 2. Thrown Response returns directly on live poll
    mode = 'response'
    const pollChallenge = await server.fetch(
      modernRequest('events/poll', {
        name: 'authz.event',
        arguments: { orderId: 'o1' },
        cursor: null
      }),
      { context: withPrincipal('alice') }
    )
    expect(pollChallenge.status).toBe(403)
    expect(pollChallenge.headers.get('www-authenticate')).toBe('Bearer scope="events:manage"')

    // 3. Explicit ProtocolError propagates as-is (NOT coerced to -32024 Forbidden)
    mode = 'protocol-error'
    const protoErrRes = await sendAs(server, 'alice', 'events/poll', {
      name: 'authz.event',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    expect(protoErrRes.body.error.code).toBe(ProtocolErrorCode.InternalError)
    expect(protoErrRes.body.error.message).toContain('Upstream auth service unavailable')

    // 4. Unclassified Error still fails closed as -32024 Forbidden without leaking message
    mode = 'unclassified-error'
    const failClosedRes = await sendAs(server, 'alice', 'events/poll', {
      name: 'authz.event',
      arguments: { orderId: 'o1' },
      cursor: null
    })
    expect(failClosedRes.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(JSON.stringify(failClosedRes.body)).not.toContain('secret internal error detail')

    // 5. Subscribe, then verify events/unsubscribe invokes delivery.webhook.authorize with action: 'unsubscribe'
    authCalls.length = 0
    mode = 'allow'
    const subRes = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'authz.event',
      arguments: { orderId: 'o42' },
      delivery: { mode: 'webhook', url: 'https://authz.example.com/hook', secret: SECRET_A }
    })
    expect(subRes.body.result.resultType).toBe('complete')

    // Deny on unsubscribe blocks with -32024 Forbidden
    mode = 'deny-reason'
    const deniedUnsub = await sendAs(server, 'alice', 'events/unsubscribe', {
      name: 'authz.event',
      arguments: { orderId: 'o42' },
      delivery: { url: 'https://authz.example.com/hook' }
    })
    expect(deniedUnsub.body.error.code).toBe(EventErrorCode.Forbidden)
    expect(deniedUnsub.body.error.message).toContain('Order belongs to another tenant')

    // Step-up on unsubscribe returns HTTP 403 Response
    mode = 'response'
    const stepUpUnsub = await server.fetch(
      modernRequest('events/unsubscribe', {
        name: 'authz.event',
        arguments: { orderId: 'o42' },
        delivery: { url: 'https://authz.example.com/hook' }
      }),
      { context: withPrincipal('alice') }
    )
    expect(stepUpUnsub.status).toBe(403)
    expect(stepUpUnsub.headers.get('www-authenticate')).toBe('Bearer scope="events:manage"')

    // Allowed authorize still enforces principal scoping (-32023 NotFound for bob) and allows alice to unsubscribe
    mode = 'allow'
    const bobUnsub = await sendAs(server, 'bob', 'events/unsubscribe', {
      name: 'authz.event',
      arguments: { orderId: 'o42' },
      delivery: { url: 'https://authz.example.com/hook' }
    })
    expect(bobUnsub.body.error.code).toBe(EventErrorCode.NotFound)

    const allowedUnsub = await sendAs(server, 'alice', 'events/unsubscribe', {
      name: 'authz.event',
      arguments: { orderId: 'o42' },
      delivery: { url: 'https://authz.example.com/hook' }
    })
    expect(allowedUnsub.body.result).toMatchObject({ resultType: 'complete' })
    expect(authCalls).toEqual([
      { action: 'subscribe', orderId: 'o42' },
      { action: 'unsubscribe', orderId: 'o42' },
      { action: 'unsubscribe', orderId: 'o42' },
      { action: 'unsubscribe', orderId: 'o42' },
      { action: 'unsubscribe', orderId: 'o42' }
    ])
  })

  it('passes isRefresh to onSubscribe and { subscriptionId, event, args, reason } + optional context to onUnsubscribe', async () => {
    let clock = 1_700_000_000_000
    const subscribeLog: Array<{
      subscriptionId: string
      orderId: string
      isRefresh: boolean
      principal: string | undefined
    }> = []
    const unsubscribeLog: Array<{
      subscriptionId: string
      event: string
      orderId: string
      reason: WebhookUnsubscribeReason
      hasContext: boolean
      principal: string | undefined
    }> = []

    const LifecycleEvent = event({
      name: 'lifecycle.event',
      inputSchema: z.object({ orderId: z.string() }),
      payloadSchema: z.object({ orderId: z.string() }),
      matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
      delivery: {
        webhook: {
          maxTtlMs: 60_000,
          defaultTtlMs: 30_000,
          onSubscribe: ({ subscriptionId, args, isRefresh }, ctx: HandleContext) => {
            subscribeLog.push({
              subscriptionId,
              orderId: args.orderId,
              isRefresh,
              principal: principalOf(ctx)
            })
          },
          onUnsubscribe: ({ subscriptionId, event, args, reason }, ctx) => {
            unsubscribeLog.push({
              subscriptionId,
              event,
              orderId: args.orderId,
              reason,
              hasContext: ctx !== undefined,
              principal: ctx ? principalOf(ctx) : undefined
            })
          }
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    const server = createServer({
      name: 'lifecycle-test',
      version: '1.0.0',
      events: [LifecycleEvent],
      eventRuntime: runtime
    })

    // 1. Fresh subscribe -> isRefresh: false, then refresh -> isRefresh: true
    const sub1 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'lifecycle.event',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://life.example.com/1', secret: SECRET_A }
    })
    const sub1Id = sub1.body.result.id as string

    await sendAs(server, 'alice', 'events/subscribe', {
      name: 'lifecycle.event',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://life.example.com/1', secret: SECRET_ROTATED }
    })

    expect(subscribeLog).toEqual([
      { subscriptionId: sub1Id, orderId: 'o1', isRefresh: false, principal: 'alice' },
      { subscriptionId: sub1Id, orderId: 'o1', isRefresh: true, principal: 'alice' }
    ])

    // 2. Interactive events/unsubscribe -> reason: 'unsubscribe' WITH live HandleContext
    await sendAs(server, 'alice', 'events/unsubscribe', {
      name: 'lifecycle.event',
      arguments: { orderId: 'o1' },
      delivery: { url: 'https://life.example.com/1' }
    })
    expect(unsubscribeLog).toEqual([
      {
        subscriptionId: sub1Id,
        event: 'lifecycle.event',
        orderId: 'o1',
        reason: 'unsubscribe',
        hasContext: true,
        principal: 'alice'
      }
    ])

    // 3. Background TTL expiry -> reason: 'expired' WITHOUT HandleContext
    const sub2 = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'lifecycle.event',
      arguments: { orderId: 'o2' },
      ttlMs: 10_000,
      delivery: { mode: 'webhook', url: 'https://life.example.com/2', secret: SECRET_A }
    })
    const sub2Id = sub2.body.result.id as string

    clock += 10_000
    await runtime.flush()
    expect(unsubscribeLog[1]).toEqual({
      subscriptionId: sub2Id,
      event: 'lifecycle.event',
      orderId: 'o2',
      reason: 'expired',
      hasContext: false,
      principal: undefined
    })

    // 4. Revocation -> reason: 'revoked' WITHOUT HandleContext
    const sub3 = await sendAs(server, 'bob', 'events/subscribe', {
      name: 'lifecycle.event',
      arguments: { orderId: 'o3' },
      delivery: { mode: 'webhook', url: 'https://life.example.com/3', secret: SECRET_B }
    })
    const sub3Id = sub3.body.result.id as string

    await server.events.revoke({ principal: 'bob', reason: 'Admin revoke' })
    expect(unsubscribeLog[2]).toEqual({
      subscriptionId: sub3Id,
      event: 'lifecycle.event',
      orderId: 'o3',
      reason: 'revoked',
      hasContext: false,
      principal: undefined
    })
  })

  it('checks unknown event, unsupported mode, Mcp-Param-*, and invalid params BEFORE rejecting unauthenticated principals on subscribe/unsubscribe', async () => {
    const PollOnly = event({
      name: 'prec.pollonly',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })
    const RegionWebhook = event({
      name: 'prec.region',
      inputSchema: {
        type: 'object',
        properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
        required: ['region']
      },
      payloadSchema: {
        type: 'object',
        properties: { region: { type: 'string' } },
        required: ['region']
      },
      matches: ({ args, occurrence }) => args.region === occurrence.data.region,
      delivery: { webhook: true }
    })

    const hook = createEchoWebhookHandler()
    const server = createServer({
      name: 'precedence-test',
      version: '1.0.0',
      events: [PollOnly, RegionWebhook],
      eventRuntime: memoryEventRuntime({ fetch: hook.handler })
    })

    for (const method of ['events/subscribe', 'events/unsubscribe'] as const) {
      const validDelivery =
        method === 'events/subscribe'
          ? { mode: 'webhook', url: 'https://prec.example.com/hook', secret: SECRET_A }
          : { url: 'https://prec.example.com/hook' }

      // 1. Unknown event (unauthenticated) -> -32023 NotFound
      const unknown = await sendAs(server, undefined, method, {
        name: 'does.not.exist',
        delivery: validDelivery
      })
      expect(unknown.body.error.code).toBe(EventErrorCode.NotFound)

      // 2. Unsupported mode (unauthenticated) -> -32026 Unsupported
      const unsupported = await sendAs(server, undefined, method, {
        name: 'prec.pollonly',
        delivery: validDelivery
      })
      expect(unsupported.body.error.code).toBe(EventErrorCode.Unsupported)

      // 3. Missing Mcp-Param-Region header (unauthenticated) -> HTTP 400 -32020 HeaderMismatch
      const badHeader = await sendAs(server, undefined, method, {
        name: 'prec.region',
        arguments: { region: 'us-east1' },
        delivery: validDelivery
      })
      expect(badHeader.status).toBe(400)
      expect(badHeader.body.error.code).toBe(EventErrorCode.HeaderMismatch)

      // 4. Invalid arguments (unauthenticated, valid header absent for missing region) -> -32602 InvalidParams
      const badArgs = await sendAs(server, undefined, method, {
        name: 'prec.region',
        arguments: {},
        delivery: validDelivery
      })
      expect(badArgs.body.error.code).toBe(ProtocolErrorCode.InvalidParams)

      // 5. Invalid delivery URL (unauthenticated) -> -32602 InvalidParams
      const badUrl = await sendAs(
        server,
        undefined,
        method,
        {
          name: 'prec.region',
          arguments: { region: 'us-east1' },
          delivery: { ...validDelivery, url: 'http://insecure.example.com/hook' }
        },
        { headers: { 'mcp-param-region': 'us-east1' } }
      )
      expect(badUrl.body.error.code).toBe(ProtocolErrorCode.InvalidParams)

      // 6. All params valid, still unauthenticated -> -32024 Forbidden
      const unauth = await sendAs(
        server,
        undefined,
        method,
        {
          name: 'prec.region',
          arguments: { region: 'us-east1' },
          delivery: validDelivery
        },
        { headers: { 'mcp-param-region': 'us-east1' } }
      )
      expect(unauth.body.error.code).toBe(EventErrorCode.Forbidden)
    }
  })

  it('clamps huge finite ttlMs so expiresAtMs never overflows JS max Date', async () => {
    const clock = 1_700_000_000_000
    const HugeTtlEvent = event({
      name: 'huge.ttl',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { webhook: { maxTtlMs: null } }
    })

    const hook = createEchoWebhookHandler()
    const server = createServer({
      name: 'huge-ttl-test',
      version: '1.0.0',
      events: [HugeTtlEvent],
      eventRuntime: memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    })

    const res = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'huge.ttl',
      ttlMs: Number.MAX_SAFE_INTEGER,
      delivery: { mode: 'webhook', url: 'https://huge.example.com/hook', secret: SECRET_A }
    })
    expect(res.body.result.resultType).toBe('complete')
    expect(res.body.result.refreshBefore).toBe(new Date(8_640_000_000_000_000).toISOString())
  })

  it('persists verification across active expiresAtMs === null subscriptions and handles mid-flight refresh expiry rollback, snapshot flush, and backdated replay cursors', async () => {
    let clock = 1_700_000_000_000

    // 1. Verification cache enforces 24h default TTL and persists across active expiresAtMs === null subscriptions
    const NoExpiryA = event({
      name: 'noexp.a',
      payloadSchema: z.object({ v: z.number() }),
      delivery: { webhook: { maxTtlMs: null } }
    })
    const NoExpiryB = event({
      name: 'noexp.b',
      payloadSchema: z.object({ v: z.number() }),
      delivery: { webhook: { maxTtlMs: null } }
    })
    const hook1 = createEchoWebhookHandler()
    const rt1 = memoryEventRuntime({ now: () => clock, fetch: hook1.handler })
    const s1 = createServer({
      name: 'noexp-verify',
      version: '1.0.0',
      events: [NoExpiryA, NoExpiryB],
      eventRuntime: rt1
    })

    // Finite-TTL subscription verifies once, stays cached at +23h, and re-verifies after 24h default cache TTL
    await sendAs(s1, 'bob', 'events/subscribe', {
      name: 'noexp.b',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://cache24h.example.com/hook', secret: SECRET_B }
    })
    expect(hook1.verifications).toHaveLength(1)

    clock += 23 * 60 * 60 * 1000
    await sendAs(s1, 'bob', 'events/subscribe', {
      name: 'noexp.b',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://cache24h.example.com/hook', secret: SECRET_B }
    })
    expect(hook1.verifications).toHaveLength(1)

    clock += 2 * 60 * 60 * 1000 // +25h total: exceeds default 24h verification cache TTL
    await sendAs(s1, 'bob', 'events/subscribe', {
      name: 'noexp.b',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://cache24h.example.com/hook', secret: SECRET_B }
    })
    expect(hook1.verifications).toHaveLength(2)

    await sendAs(s1, 'alice', 'events/subscribe', {
      name: 'noexp.a',
      ttlMs: null,
      delivery: { mode: 'webhook', url: 'https://noexp.example.com/hook', secret: SECRET_A }
    })
    expect(hook1.verifications).toHaveLength(3)

    // Advance well past 24h verification cache TTL (1 year): still active no-expiry sub skips re-verification!
    clock += 365 * 24 * 60 * 60 * 1000
    await sendAs(s1, 'alice', 'events/subscribe', {
      name: 'noexp.b',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://noexp.example.com/hook', secret: SECRET_ROTATED }
    })
    expect(hook1.verifications).toHaveLength(3)

    // After unsubscribing noexp.a, new subscribe after 24h cache TTL DOES re-verify
    await sendAs(s1, 'alice', 'events/unsubscribe', {
      name: 'noexp.a',
      delivery: { url: 'https://noexp.example.com/hook' }
    })
    await sendAs(s1, 'alice', 'events/subscribe', {
      name: 'noexp.a',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://noexp.example.com/hook', secret: SECRET_A }
    })
    expect(hook1.verifications).toHaveLength(4)

    // 2. Mid-flight refresh expiry rollback in subscribe() catch path
    let clock2 = 1_700_000_000_000
    const unsubReasons: Array<WebhookUnsubscribeReason> = []
    const MidFlightEvent = event({
      name: 'midflight.event',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        webhook: {
          maxTtlMs: 60_000,
          onUnsubscribe: ({ reason }) => {
            unsubReasons.push(reason)
          }
        }
      }
    })
    const hook2 = createEchoWebhookHandler()
    const rt2 = memoryEventRuntime({ now: () => clock2, fetch: hook2.handler })
    const s2 = createServer({
      name: 'midflight-test',
      version: '1.0.0',
      events: [MidFlightEvent],
      eventRuntime: rt2
    })

    const mfSub = await sendAs(s2, 'alice', 'events/subscribe', {
      name: 'midflight.event',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://mf.example.com/hook', secret: SECRET_A }
    })
    expect(mfSub.body.result.resultType).toBe('complete')

    const midFlightEncryptSpy = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockImplementationOnce(async () => {
        clock2 += 120_000 // advance clock past existing subscription's TTL mid-flight!
        throw new Error('Transient encryption error')
      })
    const failedRefresh = await sendAs(s2, 'alice', 'events/subscribe', {
      name: 'midflight.event',
      ttlMs: 30_000,
      delivery: { mode: 'webhook', url: 'https://mf.example.com/hook', secret: SECRET_ROTATED }
    })
    midFlightEncryptSpy.mockRestore()
    expect(failedRefresh.body.error).toBeDefined()
    expect(unsubReasons).toEqual(['expired'])

    // 3. Safe snapshot iteration in flush() for pendingControlDeliveries
    let controlStep = 0
    const hook3 = createEchoWebhookHandler(async (captured) => {
      controlStep += 1
      if (controlStep === 1 && captured.json.type === 'gap') {
        // Concurrently remove bob's subscription (which also has a pending gap envelope) mid-flush!
        await sendAs(s3, 'bob', 'events/unsubscribe', {
          name: 'snap.event',
          delivery: { url: 'https://snap.example.com/bob' }
        })
      }
      return new Response('ok', { status: 200 })
    })
    const SnapEvent = event({
      name: 'snap.event',
      payloadSchema: z.object({ n: z.number() }),
      delivery: { webhook: true }
    })
    let clock3 = 1_700_000_010_000
    const rt3 = memoryEventRuntime({
      now: () => clock3,
      maxJournalSize: 1,
      fetch: hook3.handler
    })
    const s3 = createServer({
      name: 'snap-test',
      version: '1.0.0',
      events: [SnapEvent],
      eventRuntime: rt3
    })
    const snapA = await sendAs(s3, 'alice', 'events/subscribe', {
      name: 'snap.event',
      ttlMs: 3 * 60 * 60 * 1000,
      delivery: { mode: 'webhook', url: 'https://snap.example.com/alice', secret: SECRET_A }
    })
    await sendAs(s3, 'bob', 'events/subscribe', {
      name: 'snap.event',
      ttlMs: 3 * 60 * 60 * 1000,
      delivery: { mode: 'webhook', url: 'https://snap.example.com/bob', secret: SECRET_B }
    })
    const snapC = await sendAs(s3, 'carol', 'events/subscribe', {
      name: 'snap.event',
      ttlMs: 3 * 60 * 60 * 1000,
      delivery: { mode: 'webhook', url: 'https://snap.example.com/carol', secret: SECRET_ROTATED }
    })
    await s3.events.publish(SnapEvent, { eventId: 's1', data: { n: 1 } })
    await s3.events.publish(SnapEvent, { eventId: 's2', data: { n: 2 } })
    clock3 += 60 * 60 * 1000 + 1
    await rt3.flush()

    // Both alice and carol received their gap envelopes (carol wasn't skipped/deleted by stale index!)
    const gapRecipients = hook3.deliveries
      .filter((d) => d.json.type === 'gap')
      .map((d) => d.headers.get(MCP_SUBSCRIPTION_ID_HEADER))
    expect(gapRecipients).toEqual([snapA.body.result.id, snapC.body.result.id])

    // 4. Backdated event after a fresh event does NOT advance skippedMaxSeq past the first replayed item
    const clock4 = 1_700_000_020_000
    const BackdateEvent = event({
      name: 'backdate.event',
      payloadSchema: z.object({ label: z.string() }),
      delivery: { poll: true, push: true, webhook: true }
    })
    const hook4 = createEchoWebhookHandler()
    const rt4 = memoryEventRuntime({ now: () => clock4, fetch: hook4.handler })
    const s4 = createServer({
      name: 'backdate-test',
      version: '1.0.0',
      events: [BackdateEvent],
      eventRuntime: rt4
    })

    const boot4 = await sendAs(s4, 'alice', 'events/poll', { name: 'backdate.event', cursor: null })
    const startCursor4 = boot4.body.result.cursor as string

    // seq 1: fresh (t = clock4 - 1000)
    await s4.events.publish(BackdateEvent, {
      eventId: 'fresh_1',
      timestamp: new Date(clock4 - 1000).toISOString(),
      data: { label: 'fresh' }
    })
    // seq 2: backdated (t = clock4 - 15_000 < floorMs for maxAgeMs: 5_000)
    await s4.events.publish(BackdateEvent, {
      eventId: 'backdated_2',
      timestamp: new Date(clock4 - 15_000).toISOString(),
      data: { label: 'old' }
    })

    // Stream replay: active cursor MUST stay at startCursor4 (before fresh_1), NOT jump to seq 2!
    const streamRes4 = await s4.fetch(
      modernRequest('events/stream', {
        name: 'backdate.event',
        cursor: startCursor4,
        maxAgeMs: 5000
      }),
      { context: withPrincipal('alice') }
    )
    const sse4 = openSseReader(streamRes4)
    try {
      const active4 = await sse4.next()
      expect(active4.method).toBe('notifications/events/active')
      expect(active4.params.truncated).toBe(true)
      expect(active4.params.cursor).toBe(startCursor4)
      const replayed4 = await sse4.next()
      expect(replayed4.params.eventId).toBe('fresh_1')
      expect(replayed4.params.cursor).not.toBe(startCursor4)
    } finally {
      await sse4.cancel()
    }

    // Webhook replay: subscribe response cursor MUST also stay at startCursor4 (before fresh_1)!
    const whSub4 = await sendAs(s4, 'alice', 'events/subscribe', {
      name: 'backdate.event',
      cursor: startCursor4,
      maxAgeMs: 5000,
      delivery: { mode: 'webhook', url: 'https://backdate.example.com/hook', secret: SECRET_A }
    })
    expect(whSub4.body.result.truncated).toBe(true)
    expect(whSub4.body.result.cursor).toBe(startCursor4)
    await rt4.flush()
    expect(hook4.deliveries.map((d) => d.json.eventId)).toEqual(['fresh_1'])
  })

  it('exposes eventsOf(ctx) to static top-level tool handlers without closing over server and exports DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES', async () => {
    expect(DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES).toBe(256 * 1024)

    const TaskCompleted = event({
      name: 'task.completed',
      inputSchema: z.object({ projectId: z.string() }),
      payloadSchema: z.object({ projectId: z.string(), taskId: z.string() }),
      matches: ({ args, occurrence }) => args.projectId === occurrence.data.projectId,
      delivery: { poll: true }
    })

    // Defined statically BEFORE createServer — never references `server`!
    const completeTaskTool = tool({
      name: 'complete_task',
      inputSchema: z.object({ projectId: z.string(), taskId: z.string() }),
      async handle(args, ctx) {
        const published = await eventsOf(ctx).publish(TaskCompleted, {
          eventId: `task_${args.taskId}`,
          data: { projectId: args.projectId, taskId: args.taskId }
        })
        return { content: [{ type: 'text', text: published.eventId }] }
      }
    })

    const server = createServer({
      name: 'events-of-test',
      version: '1.0.0',
      tools: [completeTaskTool],
      events: [TaskCompleted]
    })

    const boot = await sendModern(server, 'events/poll', {
      name: 'task.completed',
      arguments: { projectId: 'proj_1' },
      cursor: null
    })
    const startCursor = boot.body.result.cursor as string

    const callerContext = createContext()
    const toolRes = await server.fetch(
      modernRequest(
        'tools/call',
        { name: 'complete_task', arguments: { projectId: 'proj_1', taskId: 't_42' } },
        { headers: { 'mcp-protocol-version': MODERN_VERSION } }
      ),
      { context: callerContext }
    )
    expect(toolRes.status).toBe(200)
    const toolBody = (await toolRes.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean }
    }
    expect(toolBody.result.isError).toBeUndefined()
    expect(toolBody.result.content[0]?.text).toBe('task_t_42')

    const poll = await sendModern(server, 'events/poll', {
      name: 'task.completed',
      arguments: { projectId: 'proj_1' },
      cursor: startCursor
    })
    expect(poll.body.result.events.map((e: any) => e.eventId)).toEqual(['task_t_42'])

    // Server without events configured: eventsOf(ctx) throws a clear Error (and callerContext was not mutated!)
    const noEventsTool = tool({
      name: 'try_events',
      async handle(_args, ctx) {
        eventsOf(ctx)
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    })
    const plainServer = createServer({
      name: 'plain-server',
      version: '1.0.0',
      tools: [noEventsTool]
    })
    const plainRes = await plainServer.fetch(
      modernRequest(
        'tools/call',
        { name: 'try_events', arguments: {} },
        { headers: { 'mcp-protocol-version': MODERN_VERSION } }
      ),
      { context: callerContext }
    )
    const plainBody = (await plainRes.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean }
    }
    expect(plainBody.result.isError).toBe(true)
    expect(plainBody.result.content[0]?.text).toContain('no MCP Events configured')
  })

  it('supports createEventsExtension.handleRequest({ context }), inherits runtime.serverName, and handles Responses with and without handleRequest', async () => {
    const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })
    const trace: Array<string> = []
    let authMode: 'allow' | 'step-up' = 'allow'

    const checkAuth = (label: string, region: unknown, ctx: HandleContext) => {
      trace.push(`authorize:${label}:${String(region)}:${ctx.get(kTenant) ?? 'none'}`)
      if (authMode === 'step-up') {
        throw new Response('Step-up required', {
          status: 403,
          headers: {
            'www-authenticate': 'Bearer error="insufficient_scope", scope="orders:events"'
          }
        })
      }
      return true
    }

    const RegionOrder = event({
      name: 'region.order',
      inputSchema: {
        type: 'object',
        properties: {
          region: { type: 'string', 'x-mcp-header': 'Region' }
        },
        required: ['region']
      },
      payloadSchema: {
        type: 'object',
        properties: {
          region: { type: 'string' },
          note: { type: 'string' }
        },
        required: ['region']
      },
      matches: ({ args, occurrence }) => args.region === occurrence.data.region,
      delivery: {
        poll: {
          authorize: ({ args }, ctx) => checkAuth('poll', args.region, ctx)
        },
        webhook: {
          authorize: ({ args, action }, ctx) => checkAuth(action, args.region, ctx),
          onSubscribe: async ({ args, isRefresh }, ctx) => {
            trace.push(
              `onSubscribe:${String(args.region)}:${String(isRefresh)}:${ctx.get(kTenant) ?? 'none'}`
            )
            // eventsOf(ctx) is seeded inside createEventsExtension handlers too
            await eventsOf(ctx).publish(RegionOrder, {
              eventId: 'from_on_subscribe',
              data: { region: args.region as string, note: 'welcome' }
            })
          },
          onUnsubscribe: ({ args, reason }, ctx) => {
            trace.push(
              `onUnsubscribe:${String(args.region)}:${String(reason)}:${ctx?.get(kTenant) ?? 'none'}`
            )
          }
        }
      }
    })

    const DirectPullCtxEvent = event({
      name: 'direct.ctx',
      inputSchema: z.object({ topic: z.string() }),
      payloadSchema: z.object({ tenant: z.string(), topic: z.string() }),
      delivery: {
        poll: {
          handle: async ({ args }, ctx) => {
            trace.push(`poll:${args.topic}:${ctx.get(kTenant) ?? 'none'}`)
            return {
              events: [
                {
                  eventId: 'dp_1',
                  data: { tenant: ctx.get(kTenant) ?? 'missing', topic: args.topic }
                }
              ],
              cursor: 'c1'
            }
          }
        }
      }
    })

    const subscribeServerNames: Array<string | undefined> = []
    const hook = createEchoWebhookHandler()
    const baseRuntime = memoryEventRuntime({
      fetch: hook.handler,
      serverName: 'inherited-runtime-name'
    })
    const runtime: EventRuntime = {
      ...(baseRuntime.serverName !== undefined && { serverName: baseRuntime.serverName }),
      now: () => baseRuntime.now(),
      publish: (input) => baseRuntime.publish(input),
      poll: (input) => baseRuntime.poll(input),
      openStream: (input) => baseRuntime.openStream(input),
      subscribe: (input) => {
        subscribeServerNames.push(input.serverName)
        return baseRuntime.subscribe(input)
      },
      unsubscribe: (input) => baseRuntime.unsubscribe(input),
      hasActiveSubscription: (input) => baseRuntime.hasActiveSubscription(input),
      revoke: (input) => baseRuntime.revoke(input)
    }
    // Intentionally omit `serverName` here to verify inheritance from `runtime.serverName`.
    const eventsExt = createEventsExtension({
      events: [RegionOrder, DirectPullCtxEvent],
      eventRuntime: runtime
    })

    async function serveWithHandleRequest(
      request: Request,
      principal: string,
      tenant: string
    ): Promise<Response> {
      const context = withPrincipal(principal).set(kTenant, tenant)
      return eventsExt.handleRequest(request, { context }, (extension) =>
        createMcpHandler(
          () =>
            new McpServer(
              { name: 'per-req-sdk-host', version: '1.0.0' },
              { extensions: [extension] }
            ),
          {
            responseMode: 'auto'
          }
        ).fetch(request)
      )
    }

    // 1. Per-request context flow to direct-pull `poll`
    const dpRes = await serveWithHandleRequest(
      modernRequest('events/poll', {
        name: 'direct.ctx',
        arguments: { topic: 'billing' },
        cursor: null
      }),
      'alice',
      'tenant-alpha'
    )
    expect(dpRes.status).toBe(200)
    const dpBody = await dpRes.json()
    expect(dpBody.result.events[0].data).toEqual({ tenant: 'tenant-alpha', topic: 'billing' })

    // 2. Per-request context flow to principalOf, authorize, onSubscribe (+ eventsOf), and interactive onUnsubscribe;
    //    AAD inherits `runtime.serverName` ('inherited-runtime-name')
    const subRes = await serveWithHandleRequest(
      modernRequest(
        'events/subscribe',
        {
          name: 'region.order',
          arguments: { region: 'us-east1' },
          delivery: { mode: 'webhook', url: 'https://for-req.example.com/hook', secret: SECRET_A }
        },
        { headers: { 'mcp-param-region': 'us-east1' } }
      ),
      'alice',
      'tenant-beta'
    )
    expect(subRes.status).toBe(200)
    const subBody = await subRes.json()
    expect(subBody.result.resultType).toBe('complete')
    expect(subscribeServerNames).toEqual(['inherited-runtime-name'])

    const unsubRes = await serveWithHandleRequest(
      modernRequest(
        'events/unsubscribe',
        {
          name: 'region.order',
          arguments: { region: 'us-east1' },
          delivery: { url: 'https://for-req.example.com/hook' }
        },
        { headers: { 'mcp-param-region': 'us-east1' } }
      ),
      'alice',
      'tenant-gamma'
    )
    expect(unsubRes.status).toBe(200)
    expect(trace).toEqual([
      'poll:billing:tenant-alpha',
      'authorize:subscribe:us-east1:tenant-beta',
      'onSubscribe:us-east1:false:tenant-beta',
      'authorize:unsubscribe:us-east1:tenant-gamma',
      'onUnsubscribe:us-east1:unsubscribe:tenant-gamma'
    ])

    // 3. `handleRequest` captures HTTP 403 stepUp Response with exact status & WWW-Authenticate header
    authMode = 'step-up'
    const stepUpRes = await serveWithHandleRequest(
      modernRequest(
        'events/poll',
        { name: 'region.order', arguments: { region: 'us-east1' }, cursor: null },
        { headers: { 'mcp-param-region': 'us-east1' } }
      ),
      'alice',
      'tenant-delta'
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="orders:events"'
    )
    expect(await stepUpRes.text()).toBe('Step-up required')

    // 4. `handleRequest` captures HTTP 400 SEP-2243 Mcp-Param-* mismatch Response with exact status 400 & -32020 body
    authMode = 'allow'
    const mismatchRes = await serveWithHandleRequest(
      modernRequest(
        'events/poll',
        { name: 'region.order', arguments: { region: 'us-east1' }, cursor: null },
        { headers: { 'mcp-param-region': 'eu-west1' } }
      ),
      'alice',
      'tenant-delta'
    )
    expect(mismatchRes.status).toBe(400)
    const mismatchBody = await mismatchRes.json()
    expect(mismatchBody.error.code).toBe(EventErrorCode.HeaderMismatch)
  })

  it('supports hybrid delivery ({ poll: fn, webhook } and { poll: fn, push: true, webhook }) while preserving matches and pure direct-pull guardrails', async () => {
    const kToken = createContextKey<string | undefined>(undefined, {
      description: 'upstream token'
    })
    const subscribed: Array<{
      subscriptionId: string
      accountId: string
      isRefresh: boolean
      token?: string
    }> = []
    const unsubscribed: Array<{
      subscriptionId: string
      event: string
      accountId: string
      reason: string
      token?: string
    }> = []
    const pollCalls: Array<{
      accountId: string
      cursor: string | null
      maxEvents?: number
      maxAgeMs?: number
      token?: string
    }> = []
    let runtimePollCalls = 0

    const HybridWebhookEvent = event({
      name: 'hybrid.alert',
      inputSchema: z.object({ accountId: z.string() }),
      payloadSchema: z.object({
        accountId: z.string(),
        source: z.enum(['direct-poll', 'published']),
        severity: z.number().default(1)
      }),
      matches: ({ args, occurrence }) => args.accountId === occurrence.data.accountId,
      delivery: {
        poll: {
          handle: async ({ args, cursor, maxEvents, maxAgeMs }, ctx) => {
            const token = ctx.get(kToken)
            pollCalls.push({
              accountId: args.accountId,
              cursor,
              ...(maxEvents !== undefined && { maxEvents }),
              ...(maxAgeMs !== undefined && { maxAgeMs }),
              ...(token !== undefined && { token })
            })
            return {
              events: [
                {
                  eventId: `upstream_${args.accountId}`,
                  timestamp: '2026-12-10T01:00:00.000Z',
                  data: { accountId: args.accountId, source: 'direct-poll' as const }
                }
              ],
              cursor: 'upstream_cursor_1',
              nextPollMs: 12_000
            }
          }
        },
        webhook: {
          onSubscribe: ({ subscriptionId, args, isRefresh }, ctx) => {
            const token = ctx.get(kToken)
            subscribed.push({
              subscriptionId,
              accountId: args.accountId,
              isRefresh,
              ...(token !== undefined && { token })
            })
          },
          onUnsubscribe: ({ subscriptionId, event, args, reason }, ctx) => {
            const token = ctx?.get(kToken)
            unsubscribed.push({
              subscriptionId,
              event,
              accountId: args.accountId,
              reason,
              ...(token !== undefined && { token })
            })
          }
        }
      }
    })

    const HybridAllModesEvent = event({
      name: 'hybrid.all',
      inputSchema: z.object({ accountId: z.string() }),
      payloadSchema: z.object({
        accountId: z.string(),
        source: z.enum(['direct-poll', 'published'])
      }),
      matches: ({ args, occurrence }) => args.accountId === occurrence.data.accountId,
      delivery: {
        poll: {
          handle: async ({ args }) => ({
            events: [
              {
                eventId: 'all_poll_1',
                data: { accountId: args.accountId, source: 'direct-poll' as const }
              }
            ],
            cursor: 'all_cursor_1'
          })
        },
        push: true,
        webhook: true
      }
    })

    const PureDirectPull = event({
      name: 'pure.direct.pull',
      inputSchema: z.object({ repo: z.string() }),
      payloadSchema: z.object({ repo: z.string() }),
      delivery: {
        poll: {
          handle: async ({ args }) => ({
            events: [{ eventId: 'p1', data: { repo: args.repo } }],
            cursor: null
          })
        },
        push: false,
        webhook: false
      }
    })

    const hook = createEchoWebhookHandler()
    const baseRuntime = memoryEventRuntime({ fetch: hook.handler })
    const spyRuntime: EventRuntime = {
      now: () => baseRuntime.now(),
      publish: (input) => baseRuntime.publish(input),
      poll: (input) => {
        runtimePollCalls += 1
        return baseRuntime.poll(input)
      },
      openStream: (input) => baseRuntime.openStream(input),
      subscribe: (input) => baseRuntime.subscribe(input),
      unsubscribe: (input) => baseRuntime.unsubscribe(input),
      hasActiveSubscription: (input) => baseRuntime.hasActiveSubscription(input),
      revoke: (input) => baseRuntime.revoke(input)
    }

    const server = createServer({
      name: 'hybrid-test',
      version: '1.0.0',
      events: [HybridWebhookEvent, HybridAllModesEvent, PureDirectPull],
      eventRuntime: spyRuntime
    })

    // 1. events/list advertises all enabled modes on hybrid and pure direct-pull events
    const list = await sendModern(server, 'events/list')
    expect(
      list.body.result.events.map((e: any) => ({ name: e.name, delivery: e.delivery }))
    ).toEqual([
      { name: 'hybrid.alert', delivery: ['poll', 'webhook'] },
      { name: 'hybrid.all', delivery: ['poll', 'push', 'webhook'] },
      { name: 'pure.direct.pull', delivery: ['poll'] }
    ])

    // 2. Subscribe to hybrid.alert webhook -> runs verification + onSubscribe with HandleContext
    const subCtx = withPrincipal('alice').set(kToken, 'tok_sub')
    const subResp = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'hybrid.alert',
        arguments: { accountId: 'acct_1' },
        delivery: { mode: 'webhook', url: 'https://hybrid.example.com/hook', secret: SECRET_A }
      }),
      { context: subCtx }
    )
    const subBody = (await subResp.json()) as { result: { id: string; resultType: string } }
    expect(subBody.result.resultType).toBe('complete')
    const subId = subBody.result.id
    expect(subscribed).toEqual([
      { subscriptionId: subId, accountId: 'acct_1', isRefresh: false, token: 'tok_sub' }
    ])

    // 3. Publish matching and non-matching occurrences -> signed webhook delivered only for matching!
    await server.events.publish(HybridWebhookEvent, {
      eventId: 'pub_match',
      data: { accountId: 'acct_1', source: 'published' }
    })
    await server.events.publish(HybridWebhookEvent, {
      eventId: 'pub_other',
      data: { accountId: 'acct_2', source: 'published' }
    })
    await baseRuntime.flush()

    expect(hook.deliveries).toHaveLength(1)
    const delivered = hook.deliveries[0]!
    expect(delivered.headers.get(MCP_SUBSCRIPTION_ID_HEADER)).toBe(subId)
    expect(delivered.json).toMatchObject({
      eventId: 'pub_match',
      name: 'hybrid.alert',
      data: { accountId: 'acct_1', source: 'published', severity: 1 }
    })
    const parsedSecret = validateWebhookSecret(SECRET_A)
    expect(parsedSecret.ok).toBe(true)
    if (parsedSecret.ok) {
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(
        await verifyStandardWebhookSignature({
          secret: parsedSecret.bytes,
          webhookId: delivered.headers.get(STANDARD_WEBHOOK_ID_HEADER)!,
          timestampSec: delivered.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
          rawBody: delivered.rawBody,
          signatureHeader: delivered.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
        })
      ).toBe(true)
    }

    // 4. events/poll on hybrid.alert calls custom poll handler directly — NEVER touches runtime.poll or journal events!
    const pollCtx = withPrincipal('alice').set(kToken, 'tok_poll')
    const pollResp = await server.fetch(
      modernRequest('events/poll', {
        name: 'hybrid.alert',
        arguments: { accountId: 'acct_1' },
        cursor: null,
        maxEvents: 5,
        maxAgeMs: 30_000
      }),
      { context: pollCtx }
    )
    const pollBody = (await pollResp.json()) as { result: any }
    expect(runtimePollCalls).toBe(0)
    expect(pollCalls).toEqual([
      { accountId: 'acct_1', cursor: null, maxEvents: 5, maxAgeMs: 30_000, token: 'tok_poll' }
    ])
    expect(pollBody.result).toMatchObject({
      resultType: 'complete',
      cursor: 'upstream_cursor_1',
      nextPollMs: 12_000,
      events: [
        {
          eventId: 'upstream_acct_1',
          name: 'hybrid.alert',
          timestamp: '2026-12-10T01:00:00.000Z',
          data: { accountId: 'acct_1', source: 'direct-poll', severity: 1 }
        }
      ]
    })

    // 5. events/unsubscribe tears down subscription and invokes interactive onUnsubscribe
    const unsubCtx = withPrincipal('alice').set(kToken, 'tok_unsub')
    const unsubResp = await server.fetch(
      modernRequest('events/unsubscribe', {
        name: 'hybrid.alert',
        arguments: { accountId: 'acct_1' },
        delivery: { url: 'https://hybrid.example.com/hook' }
      }),
      { context: unsubCtx }
    )
    const unsubBody = (await unsubResp.json()) as { result: Record<string, unknown> }
    expect(unsubBody.result).toMatchObject({ resultType: 'complete' })
    expect(unsubscribed).toEqual([
      {
        subscriptionId: subId,
        event: 'hybrid.alert',
        accountId: 'acct_1',
        reason: 'unsubscribe',
        token: 'tok_unsub'
      }
    ])

    // 6. Hybrid with push + webhook + custom poll: SSE stream receives published events while poll uses custom handler
    const streamRes = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'hybrid.all', arguments: { accountId: 'acct_1' }, cursor: null },
        { id: 555 }
      ),
      { context: withPrincipal('alice') }
    )
    const sse = openSseReader(streamRes)
    try {
      expect((await sse.next()).method).toBe('notifications/events/active')
      await server.events.publish(HybridAllModesEvent, {
        eventId: 'all_pub_1',
        data: { accountId: 'acct_1', source: 'published' }
      })
      const liveEv = await sse.next()
      expect(liveEv.params.eventId).toBe('all_pub_1')
      expect(liveEv.params.data).toEqual({ accountId: 'acct_1', source: 'published' })

      const allPoll = await sendAs(server, 'alice', 'events/poll', {
        name: 'hybrid.all',
        arguments: { accountId: 'acct_1' },
        cursor: null
      })
      expect(allPoll.body.result.events.map((e: any) => e.eventId)).toEqual(['all_poll_1'])
      expect(runtimePollCalls).toBe(0)
    } finally {
      await sse.cancel()
    }

    // 7. Pure direct-pull (even with explicit push: false, webhook: false) still rejects publish() at runtime
    await expect(
      server.events.publish(PureDirectPull as never, { data: { repo: 'cloudflare/workers-sdk' } })
    ).rejects.toThrow(/Cannot publish to direct-pull event/)

    // 8. Missing matches on hybrid event with inputSchema throws at init
    const missingMatchesHybridWebhook = {
      name: 'bad.hybrid.webhook',
      inputSchema: z.object({ id: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: { handle: async () => ({ events: [], cursor: null }) },
        webhook: true
      }
    } as never
    expect(() =>
      createServer({ name: 't', version: '1', events: [missingMatchesHybridWebhook] })
    ).toThrow(/must provide a matches predicate/)

    const missingMatchesHybridPush = {
      name: 'bad.hybrid.push',
      inputSchema: z.object({ id: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: { handle: async () => ({ events: [], cursor: null }) },
        push: true
      }
    } as never
    expect(() =>
      createServer({ name: 't', version: '1', events: [missingMatchesHybridPush] })
    ).toThrow(/must provide a matches predicate/)

    // 9. Pure direct-pull with matches still throws at init
    const pullWithMatches = {
      name: 'bad.pull.matches',
      inputSchema: z.object({ id: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      matches: () => true,
      delivery: {
        poll: { handle: async () => ({ events: [], cursor: null }) },
        push: false,
        webhook: false
      }
    } as never
    expect(() => createServer({ name: 't', version: '1', events: [pullWithMatches] })).toThrow(
      /cannot define matches/
    )
  })

  it('rejects dumb echo servers that reflect {"type":"verification","challenge":"..."} verbatim in verifyWebhookEndpoint', async () => {
    const parsedSecret = validateWebhookSecret(SECRET_A)
    expect(parsedSecret.ok).toBe(true)
    if (!parsedSecret.ok) {
      return
    }

    const echoEgress: WebhookEgress = {
      async fetch(request) {
        const body = await request.text()
        // Dumb echo server reflects the exact JSON request body verbatim (`{"type":"verification","challenge":"..."}`).
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    const echoed = await verifyWebhookEndpoint({
      egress: echoEgress,
      url: 'https://echo.example.com/hook',
      eventName: 'order.alert',
      subscriptionId: 'sub_echo_test',
      timestampSec: 1_700_000_000,
      secret: parsedSecret.bytes
    })
    expect(echoed).toEqual({ ok: false, reason: 'challenge_failed' })

    const extraTypeEgress: WebhookEgress = {
      async fetch(request) {
        const parsed = (await request.json()) as { challenge: string }
        return Response.json({ type: 'ack', challenge: parsed.challenge }, { status: 200 })
      }
    }
    const withType = await verifyWebhookEndpoint({
      egress: extraTypeEgress,
      url: 'https://echo2.example.com/hook',
      eventName: 'order.alert',
      subscriptionId: 'sub_echo_test_2',
      timestampSec: 1_700_000_000,
      secret: parsedSecret.bytes
    })
    expect(withType).toEqual({ ok: false, reason: 'challenge_failed' })

    const validEgress: WebhookEgress = {
      async fetch(request) {
        const parsed = (await request.json()) as { challenge: string }
        return Response.json({ challenge: parsed.challenge }, { status: 200 })
      }
    }
    const valid = await verifyWebhookEndpoint({
      egress: validEgress,
      url: 'https://valid.example.com/hook',
      eventName: 'order.alert',
      subscriptionId: 'sub_valid_test',
      timestampSec: 1_700_000_000,
      secret: parsedSecret.bytes
    })
    expect(valid).toEqual({ ok: true })
  })

  it('rejects "." in webhookId (delimiter injection) and non-digit timestampSec strings in webhook signing/verification', async () => {
    const parsedSecret = validateWebhookSecret(SECRET_A)
    expect(parsedSecret.ok).toBe(true)
    if (!parsedSecret.ok) {
      return
    }

    const rawBody = JSON.stringify({ eventId: 'e1' })

    // Sender signing rejects "." and empty webhookId
    await expect(
      signStandardWebhook({
        secret: parsedSecret.bytes,
        webhookId: 'msg_1.2',
        timestampSec: 1_700_000_000,
        rawBody
      })
    ).rejects.toThrow(RangeError)
    await expect(
      signStandardWebhook({
        secret: parsedSecret.bytes,
        webhookId: '',
        timestampSec: 1_700_000_000,
        rawBody
      })
    ).rejects.toThrow(RangeError)
    await expect(
      buildSignedWebhookRequest({
        url: 'https://hook.example.com/cb',
        subscriptionId: 'sub_1',
        webhookId: 'msg_bad.id',
        timestampSec: 1_700_000_000,
        secret: parsedSecret.bytes,
        rawBody
      })
    ).rejects.toThrow(RangeError)

    const validSig = await signStandardWebhook({
      secret: parsedSecret.bytes,
      webhookId: 'msg_clean_1',
      timestampSec: 1_700_000_000,
      rawBody
    })
    expect(
      await verifyStandardWebhookSignature({
        secret: parsedSecret.bytes,
        webhookId: 'msg_clean_1',
        timestampSec: '1700000000',
        rawBody,
        signatureHeader: validSig
      })
    ).toBe(true)

    // Verifier fails closed on "." in webhookId (even if signature matched injected content)
    expect(
      await verifyStandardWebhookSignature({
        secret: parsedSecret.bytes,
        webhookId: 'msg_clean.1',
        timestampSec: '1700000000',
        rawBody,
        signatureHeader: validSig
      })
    ).toBe(false)

    // Verifier fails closed on non-digit timestampSec strings and invalid numbers
    for (const badTs of [
      '1700000000abc',
      '',
      ' 1700000000',
      '1700000000 ',
      '-1700000000',
      '1700000000.5',
      Number.NaN,
      -1
    ]) {
      expect(
        await verifyStandardWebhookSignature({
          secret: parsedSecret.bytes,
          webhookId: 'msg_clean_1',
          timestampSec: badTs,
          rawBody,
          signatureHeader: validSig
        })
      ).toBe(false)
    }
  })

  it('parses Retry-After headers and computes bounded webhook retry delays (60s 429/timeout floor, [base, base*2] clamp, ±20% jitter)', async () => {
    const nowMs = 1_700_000_000_000

    // parseRetryAfterMs: integer seconds, HTTP-date (future & past), and invalid values
    expect(parseRetryAfterMs('120', nowMs)).toBe(120_000)
    expect(parseRetryAfterMs(' 0 ', nowMs)).toBe(0)
    expect(parseRetryAfterMs(new Date(nowMs + 45_000).toUTCString(), nowMs)).toBe(45_000)
    expect(parseRetryAfterMs(new Date(nowMs - 10_000).toUTCString(), nowMs)).toBe(0)
    expect(parseRetryAfterMs('', nowMs)).toBeUndefined()
    expect(parseRetryAfterMs(null, nowMs)).toBeUndefined()
    expect(parseRetryAfterMs('-10', nowMs)).toBeUndefined()
    expect(parseRetryAfterMs('12.5', nowMs)).toBeUndefined()
    expect(parseRetryAfterMs('not-a-date', nowMs)).toBeUndefined()

    // classifyDeliveryResponse & sendWebhookDelivery surface status and retryAfterMs on retry outcomes
    expect(
      classifyDeliveryResponse(
        new Response('rate limited', { status: 429, headers: { 'retry-after': '90' } }),
        nowMs
      )
    ).toEqual({
      outcome: 'retry',
      reason: 'http_4xx',
      status: 429,
      retryAfterMs: 90_000
    })
    expect(
      classifyDeliveryResponse(
        new Response('unavailable', {
          status: 503,
          headers: { 'retry-after': new Date(nowMs + 15_000).toUTCString() }
        }),
        nowMs
      )
    ).toEqual({
      outcome: 'retry',
      reason: 'http_5xx',
      status: 503,
      retryAfterMs: 15_000
    })
    expect(classifyDeliveryResponse(new Response('timeout', { status: 408 }), nowMs)).toEqual({
      outcome: 'retry',
      reason: 'http_4xx',
      status: 408
    })

    const parsedSecret = validateWebhookSecret(SECRET_A)
    expect(parsedSecret.ok).toBe(true)
    if (parsedSecret.ok) {
      const retryAttempt = await sendWebhookDelivery({
        egress: {
          fetch: async () =>
            new Response('slow down', { status: 429, headers: { 'retry-after': '75' } })
        },
        url: 'https://retry.example.com/hook',
        eventName: 'order.alert',
        subscriptionId: 'sub_retry',
        webhookId: 'msg_retry_1',
        timestampSec: Math.floor(nowMs / 1000),
        secret: parsedSecret.bytes,
        rawBody: '{}',
        nowMs
      })
      // oxlint-disable-next-line vitest/no-conditional-expect -- Assertions cover the variant selected by this fixture.
      expect(retryAttempt).toEqual({
        outcome: 'retry',
        reason: 'http_4xx',
        status: 429,
        retryAfterMs: 75_000
      })
    }

    // Standard exponential backoff (deterministic when jitterFactor is 0 / omitted)
    expect(computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 1, status: 500 })).toBe(1000)
    expect(computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 2, status: 500 })).toBe(2000)
    expect(computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 3, status: 500 })).toBe(4000)

    // 60s minimum floor on HTTP 429 and on delivery timeout
    expect(MIN_RATE_LIMIT_RETRY_DELAY_MS).toBe(60_000)
    expect(computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 1, status: 429 })).toBe(60_000)
    expect(computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 1, reason: 'timeout' })).toBe(
      60_000
    )
    // Exponential delay above 60s exceeds floor
    expect(computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 8, status: 429 })).toBe(128_000)

    // Retry-After clamped to [computedBase, computedBase * 2]
    expect(
      computeWebhookRetryDelayMs({ baseDelayMs: 1000, attempt: 1, status: 503, retryAfterMs: 200 })
    ).toBe(1000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        status: 503,
        retryAfterMs: 1500
      })
    ).toBe(1500)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        status: 503,
        retryAfterMs: 99_999
      })
    ).toBe(2000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        status: 429,
        retryAfterMs: 10_000
      })
    ).toBe(60_000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        status: 429,
        retryAfterMs: 90_000
      })
    ).toBe(90_000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        status: 429,
        retryAfterMs: 600_000
      })
    ).toBe(120_000)

    // ±20% jitter bounds (jitterFactor: 0.2)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 10_000,
        attempt: 1,
        status: 500,
        jitterFactor: 0.2,
        random: () => 0
      })
    ).toBe(8000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 10_000,
        attempt: 1,
        status: 500,
        jitterFactor: 0.2,
        random: () => 0.5
      })
    ).toBe(10_000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 10_000,
        attempt: 1,
        status: 500,
        jitterFactor: 0.2,
        random: () => 1
      })
    ).toBe(12_000)
  })

  it('marks memoryEventRuntime refresh as truncated: true after webhook retry exhaustion and clears the flag once reported', async () => {
    let clock = 1_700_000_000_000
    let deliveryResponse: () => Response = () => new Response('temporary outage', { status: 503 })

    const hook = createEchoWebhookHandler(({ json }) =>
      json.type === 'gap' ? new Response(null) : deliveryResponse()
    )
    const runtime = memoryEventRuntime({
      now: () => clock,
      maxRetryAttempts: 3,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'drop-flag-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    const sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://drop.example.com/hook', secret: SECRET_A }
    })
    expect(sub.body.result.truncated).toBe(false)

    // Publish an event and exhaust all 3 retry attempts (initial at t=0, retry 1 at +1s, retry 2 at +2s)
    await server.events.publish(OrderAlert, {
      eventId: 'evt_will_drop',
      data: { orderId: 'o1', status: 'placed' }
    })
    await runtime.flush()
    clock += 1000
    await runtime.flush()
    clock += 2000
    await runtime.flush()
    expect(hook.deliveries.map((d) => d.json.type ?? d.json.eventId)).toEqual([
      'evt_will_drop',
      'evt_will_drop',
      'evt_will_drop',
      'gap'
    ])

    // Next refresh reports truncated: true so the client knows at least one event was dropped permanently
    const refreshAfterDrop = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://drop.example.com/hook', secret: SECRET_A }
    })
    expect(refreshAfterDrop.body.result.truncated).toBe(true)
    expect(refreshAfterDrop.body.result.deliveryStatus.lastError).toBe('http_5xx')

    // Subsequent refresh without any new drops reports truncated: false (flag cleared once reported)
    deliveryResponse = () => new Response('ok', { status: 200 })
    const refreshCleared = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://drop.example.com/hook', secret: SECRET_A }
    })
    expect(refreshCleared.body.result.truncated).toBe(false)

    // Verify 429 enforces 60s minimum floor in memoryEventRuntime.flush()
    deliveryResponse = () => new Response('slow down', { status: 429 })
    await server.events.publish(OrderAlert, {
      eventId: 'evt_rate_limited',
      data: { orderId: 'o1', status: 'paid' }
    })
    await runtime.flush()
    const countAfter429 = hook.deliveries.length

    clock += 59_999
    await runtime.flush()
    expect(hook.deliveries).toHaveLength(countAfter429)

    deliveryResponse = () => new Response('ok', { status: 200 })
    clock += 1
    await runtime.flush()
    expect(hook.deliveries).toHaveLength(countAfter429 + 1)
  })

  it('validates arguments, URL, secret, cursor, and ttlMs BEFORE invoking delivery.webhook.authorize on subscribe and unsubscribe', async () => {
    const authCalls: Array<{ action: string; tenant: string }> = []
    const GuardedEvent = event({
      name: 'guarded.webhook',
      inputSchema: z.object({ tenant: z.string().min(2) }),
      payloadSchema: z.object({ tenant: z.string() }),
      matches: ({ args, occurrence }) => args.tenant === occurrence.data.tenant,
      delivery: {
        webhook: {
          authorize: ({ args, action }) => {
            authCalls.push({ action, tenant: args.tenant })
            throw new Response('Step-up required', {
              status: 403,
              headers: {
                'www-authenticate': 'Bearer error="insufficient_scope", scope="webhooks:write"'
              }
            })
          }
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'validate-before-auth',
      version: '1.0.0',
      events: [GuardedEvent],
      eventRuntime: runtime
    })

    // Runtime init rejects non-function delivery.webhook.authorize
    const badWebhookAuth = {
      name: 'bad.webhook.auth',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { webhook: { authorize: 'nope' } }
    } as never
    expect(() => createServer({ name: 't', version: '1', events: [badWebhookAuth] })).toThrow(
      /delivery\.webhook\.authorize must be a function/
    )

    // Malformed subscribe requests ALL return -32602 without invoking authorize (never 403 step-up)
    const malformedSubscribes: Array<Record<string, unknown>> = [
      // Invalid inputSchema arguments
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'x' },
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
      },
      // Invalid URL (non-HTTPS)
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { mode: 'webhook', url: 'http://insecure.example.com/hook', secret: SECRET_A }
      },
      // Invalid URL (private host)
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { mode: 'webhook', url: 'https://127.0.0.1/hook', secret: SECRET_A }
      },
      // Invalid whsec_ secret
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: 'bad_secret' }
      },
      // Invalid cursor (non-string & empty string)
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        cursor: 123,
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
      },
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        cursor: '',
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
      },
      // Invalid ttlMs (0 and negative)
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        ttlMs: 0,
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
      },
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        ttlMs: -500,
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
      },
      // Wrong delivery.mode
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { mode: 'push', url: 'https://ok.example.com/hook', secret: SECRET_A }
      }
    ]

    for (const params of malformedSubscribes) {
      const res = await sendAs(server, 'alice', 'events/subscribe', params)
      expect(res.status).toBe(200)
      expect(res.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    }

    // Malformed unsubscribe requests ALL return -32602 without invoking authorize
    const malformedUnsubscribes: Array<Record<string, unknown>> = [
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'x' },
        delivery: { url: 'https://ok.example.com/hook' }
      },
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { url: 'http://insecure.example.com/hook' }
      },
      {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { mode: 'poll', url: 'https://ok.example.com/hook' }
      }
    ]

    for (const params of malformedUnsubscribes) {
      const res = await sendAs(server, 'alice', 'events/unsubscribe', params)
      expect(res.status).toBe(200)
      expect(res.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    }

    expect(authCalls).toEqual([])
    expect(hook.verifications).toHaveLength(0)

    // Well-formed subscribe & unsubscribe DO invoke authorize and return the 403 step-up challenge
    const validSub = await server.fetch(
      modernRequest('events/subscribe', {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { mode: 'webhook', url: 'https://ok.example.com/hook', secret: SECRET_A }
      }),
      { context: withPrincipal('alice') }
    )
    expect(validSub.status).toBe(403)
    expect(validSub.headers.get('www-authenticate')).toContain('webhooks:write')

    const validUnsub = await server.fetch(
      modernRequest('events/unsubscribe', {
        name: 'guarded.webhook',
        arguments: { tenant: 'acme' },
        delivery: { url: 'https://ok.example.com/hook' }
      }),
      { context: withPrincipal('alice') }
    )
    expect(validUnsub.status).toBe(403)
    expect(authCalls).toEqual([
      { action: 'subscribe', tenant: 'acme' },
      { action: 'unsubscribe', tenant: 'acme' }
    ])
  })

  it('preserves own "__proto__" keys in canonicalJson without colliding with empty objects', () => {
    const withOwnProto = JSON.parse('{"__proto__":{"admin":true},"a":1}') as Record<string, unknown>
    const withoutProto = { a: 1 }

    const canonicalWithProto = canonicalJson(withOwnProto)
    const canonicalWithoutProto = canonicalJson(withoutProto)

    expect(canonicalWithProto).toBe('{"__proto__":{"admin":true},"a":1}')
    expect(canonicalWithProto).not.toBe(canonicalWithoutProto)
    expect(canonicalJson(JSON.parse('{"__proto__":{}}'))).toBe('{"__proto__":{}}')
    expect(canonicalJson(JSON.parse('{"__proto__":{}}'))).not.toBe(canonicalJson({}))
  })

  it('serializes concurrent memoryEventRuntime.flush() calls so pending deliveries are never duplicated or double-counted', async () => {
    let clock = 1_700_000_000_000
    let releaseFirstDelivery!: () => void
    const firstDeliveryStarted = new Promise<void>((resolve) => {
      releaseFirstDelivery = resolve
    })
    let finishFirstDelivery!: (response: Response) => void
    const firstDeliveryResponse = new Promise<Response>((resolve) => {
      finishFirstDelivery = resolve
    })

    let deliveryCalls = 0
    const hook = createEchoWebhookHandler(async () => {
      deliveryCalls += 1
      if (deliveryCalls === 1) {
        releaseFirstDelivery()
        return firstDeliveryResponse
      }
      return new Response('ok', { status: 200 })
    })

    const runtime = memoryEventRuntime({
      now: () => clock,
      maxRetryAttempts: 2,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'concurrent-flush-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://concurrent.example.com/hook', secret: SECRET_A }
    })

    await server.events.publish(OrderAlert, {
      eventId: 'evt_concurrent_1',
      data: { orderId: 'o1', status: 'placed' }
    })

    // Start first flush and wait until the outbound POST is in flight
    const flush1 = runtime.flush()
    await firstDeliveryStarted

    // Trigger overlapping flush calls while delivery 1 is still in flight; also publish a second event
    const flush2 = runtime.flush()
    const flush3 = runtime.flush()
    await server.events.publish(OrderAlert, {
      eventId: 'evt_concurrent_2',
      data: { orderId: 'o1', status: 'paid' }
    })

    // Fail the first attempt with 503; attempts should increment by 1 (not 3), so 1 retry remains
    finishFirstDelivery(new Response('unavailable', { status: 503 }))
    await Promise.all([flush1, flush2, flush3])

    // Exactly 1 attempt for evt_concurrent_1 (now backed off) and 1 attempt for evt_concurrent_2 (drained on dirty re-run)
    expect(deliveryCalls).toBe(2)
    expect(hook.deliveries.map((d) => d.json.eventId)).toEqual([
      'evt_concurrent_1',
      'evt_concurrent_2'
    ])

    // Advancing by 1s retries evt_concurrent_1 once and succeeds (proving attempts was 1, not exhausted at 2)
    clock += 1000
    await runtime.flush()
    expect(deliveryCalls).toBe(3)
    expect(hook.deliveries[2]!.json.eventId).toBe('evt_concurrent_1')
  })

  it('marks refresh as truncated: true when an event delivery permanently fails (e.g. HTTP 410)', async () => {
    const clock = 1_700_000_000_000
    const hook = createEchoWebhookHandler(() => new Response('gone', { status: 410 }))
    const runtime = memoryEventRuntime({
      now: () => clock,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'fail-drop-flag-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    const sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://gone.example.com/hook', secret: SECRET_A }
    })
    expect(sub.body.result.truncated).toBe(false)

    await server.events.publish(OrderAlert, {
      eventId: 'evt_410',
      data: { orderId: 'o1', status: 'placed' }
    })
    await runtime.flush()
    expect(hook.deliveries.map((d) => d.json.type ?? d.json.eventId)).toEqual(['evt_410', 'gap'])

    const refreshed = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://gone.example.com/hook', secret: SECRET_A }
    })
    expect(refreshed.body.result.truncated).toBe(true)
    expect(refreshed.body.result.deliveryStatus.lastError).toBe('http_4xx')

    // Flag clears once reported
    const refreshedAgain = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      delivery: { mode: 'webhook', url: 'https://gone.example.com/hook', secret: SECRET_A }
    })
    expect(refreshedAgain.body.result.truncated).toBe(false)
  })

  it('keeps computeWebhookRetryDelayMs >= 60s under jitter on 429/timeout, stays finite on large attempts, and surfaces status on ok/fail responses', () => {
    const nowMs = 1_700_000_000_000

    // 429 and timeout never dip below the 60s floor even with maximum negative jitter
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        status: 429,
        jitterFactor: 0.2,
        random: () => 0
      })
    ).toBeGreaterThanOrEqual(60_000)
    expect(
      computeWebhookRetryDelayMs({
        baseDelayMs: 1000,
        attempt: 1,
        reason: 'timeout',
        jitterFactor: 0.2,
        random: () => 0
      })
    ).toBeGreaterThanOrEqual(60_000)

    // Large attempt counts stay finite (exponent capped)
    const hugeAttemptDelay = computeWebhookRetryDelayMs({
      baseDelayMs: 1000,
      attempt: 2000,
      status: 500
    })
    expect(Number.isFinite(hugeAttemptDelay)).toBe(true)
    expect(hugeAttemptDelay).toBeGreaterThan(0)

    // classifyDeliveryResponse returns HTTP status on ok and fail variants as well
    expect(classifyDeliveryResponse(new Response('ok', { status: 200 }), nowMs)).toEqual({
      outcome: 'ok',
      status: 200
    })
    expect(classifyDeliveryResponse(new Response(null, { status: 204 }), nowMs)).toEqual({
      outcome: 'ok',
      status: 204
    })
    expect(classifyDeliveryResponse(new Response('gone', { status: 410 }), nowMs)).toEqual({
      outcome: 'fail',
      reason: 'http_4xx',
      status: 410
    })
    expect(classifyDeliveryResponse(new Response('too large', { status: 413 }), nowMs)).toEqual({
      outcome: 'fail',
      reason: 'http_4xx',
      status: 413
    })
    expect(classifyDeliveryResponse(new Response(null, { status: 302 }), nowMs)).toEqual({
      outcome: 'fail',
      reason: 'http_4xx',
      status: 302
    })
  })

  it('mints a fresh webhook-id and resets backoff when enqueueGapEnvelope replaces a previously attempted gap delivery', async () => {
    let clock = 1_700_000_000_000
    let deliveryStatus = 503

    const hook = createEchoWebhookHandler(() => new Response('status', { status: deliveryStatus }))
    const runtime = memoryEventRuntime({
      now: () => clock,
      maxJournalSize: 2,
      maxRetryAttempts: 5,
      fetch: hook.handler
    })
    const server = createServer({
      name: 'gap-replacement-test',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.alert',
      arguments: { orderId: 'o1' },
      ttlMs: 4 * 60 * 60 * 1000,
      delivery: { mode: 'webhook', url: 'https://gap-replace.example.com/hook', secret: SECRET_A }
    })

    // Fill and overflow maxJournalSize=2 while deliveries fail, then pass the 1-hour orphan TTL -> enqueues first gap envelope
    await server.events.publish(OrderAlert, {
      eventId: 'g1',
      data: { orderId: 'o1', status: 'placed' }
    })
    await server.events.publish(OrderAlert, {
      eventId: 'g2',
      data: { orderId: 'o1', status: 'placed' }
    })
    await server.events.publish(OrderAlert, {
      eventId: 'g3',
      data: { orderId: 'o1', status: 'placed' }
    })

    // First flush after 1h orphan TTL attempts the first gap envelope (and fails with 503 -> attempts = 1, backed off +1s)
    clock += 60 * 60 * 1000 + 1
    await runtime.flush()
    const firstGap = hook.deliveries.find((d) => d.json.type === 'gap')
    expect(firstGap).toBeDefined()
    const firstGapId = firstGap!.headers.get(STANDARD_WEBHOOK_ID_HEADER)
    const firstGapCursor = firstGap!.json.cursor

    // Another eviction occurs while the first gap is backed off (attempts > 0) and g2 is also past the 1h orphan TTL
    deliveryStatus = 200
    await server.events.publish(OrderAlert, {
      eventId: 'g4',
      data: { orderId: 'o1', status: 'paid' }
    })

    // Flush immediately without advancing clock: replacement gap has attempts=0, nextAttemptAtMs=currentMs, and a fresh webhook-id
    await runtime.flush()
    const gapDeliveries = hook.deliveries.filter((d) => d.json.type === 'gap')
    expect(gapDeliveries).toHaveLength(2)
    const secondGap = gapDeliveries[1]!
    expect(secondGap.headers.get(STANDARD_WEBHOOK_ID_HEADER)).not.toBe(firstGapId)
    expect(secondGap.json.cursor).not.toBe(firstGapCursor)
  })

  it('rejects single-label and reserved private DNS suffix webhook URLs unless allowPrivateHosts is enabled', () => {
    const privateHostUrls = [
      'https://metadata/hook',
      'https://svc.internal/hook',
      'https://printer.local/hook',
      'https://box.home.arpa/hook',
      'https://METADATA./hook',
      'https://SVC.INTERNAL./hook'
    ]

    for (const url of privateHostUrls) {
      const blocked = validateAndCanonicalizeWebhookUrl(url)
      expect(blocked.ok).toBe(false)

      const allowed = validateAndCanonicalizeWebhookUrl(url, { allowPrivateHosts: true })
      expect(allowed.ok).toBe(true)
    }

    // Global public hostnames and global IPv6 literals remain accepted
    expect(validateAndCanonicalizeWebhookUrl('https://hooks.example.com/cb').ok).toBe(true)
    expect(validateAndCanonicalizeWebhookUrl('https://[2606:4700:4700::1111]/cb').ok).toBe(true)
  })

  it('rejects webhookId values containing leading/trailing whitespace or ASCII control characters', async () => {
    const secret = new Uint8Array(32).fill(7)
    const invalidWebhookIds = [
      ' msg_leading',
      'msg_trailing ',
      '\tmsg_tab',
      'msg_lf\n',
      'msg_cr\r',
      'msg_crlf\r\ninjected',
      'msg_nul\u0000id',
      'msg_del\u007fid'
    ]

    for (const webhookId of invalidWebhookIds) {
      await expect(
        signStandardWebhook({
          secret,
          webhookId,
          timestampSec: 1_700_000_000,
          rawBody: '{}'
        })
      ).rejects.toThrow(RangeError)

      await expect(
        verifyStandardWebhookSignature({
          secret,
          webhookId,
          timestampSec: 1_700_000_000,
          rawBody: '{}',
          signatureHeader: 'v1,AAAA'
        })
      ).resolves.toBe(false)
    }
  })

  it('passes subscriptionId and canonical url to WebhookAuthorizeInput across subscribe, refresh, and unsubscribe', async () => {
    const authCalls: Array<{
      readonly action: WebhookAuthorizeAction
      readonly subscriptionId: string
      readonly url: string
      readonly orderId: string
    }> = []

    const HookAuthEvent = event({
      name: 'order.auth.target',
      inputSchema: z.object({ orderId: z.string() }),
      payloadSchema: z.object({ orderId: z.string() }),
      matches: ({ args, occurrence }) => args.orderId === occurrence.data.orderId,
      delivery: {
        webhook: {
          authorize: ({ args, action, subscriptionId, url }) => {
            authCalls.push({ action, subscriptionId, url, orderId: args.orderId })
            return true
          }
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'webhook-auth-target',
      version: '1.0.0',
      events: [HookAuthEvent],
      eventRuntime: runtime
    })

    // Uncanonicalized URL (uppercase host, default :443 port, fragment) is canonicalized before authorize
    const rawUrl = 'HTTPS://Hooks.Example.COM:443/cb#frag'
    const canonicalUrl = 'https://hooks.example.com/cb'

    const sub = await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.auth.target',
      arguments: { orderId: 'ord-1' },
      delivery: { mode: 'webhook', url: rawUrl, secret: SECRET_A }
    })
    const subId = sub.body.result.id as string

    await sendAs(server, 'alice', 'events/subscribe', {
      name: 'order.auth.target',
      arguments: { orderId: 'ord-1' },
      delivery: { mode: 'webhook', url: rawUrl, secret: SECRET_ROTATED }
    })

    await sendAs(server, 'alice', 'events/unsubscribe', {
      name: 'order.auth.target',
      arguments: { orderId: 'ord-1' },
      delivery: { mode: 'webhook', url: rawUrl }
    })

    expect(authCalls).toEqual([
      { action: 'subscribe', subscriptionId: subId, url: canonicalUrl, orderId: 'ord-1' },
      { action: 'refresh', subscriptionId: subId, url: canonicalUrl, orderId: 'ord-1' },
      { action: 'unsubscribe', subscriptionId: subId, url: canonicalUrl, orderId: 'ord-1' }
    ])
  })

  it('auto-clamps webhook TTL to authOf(ctx).expiresAt without an authorizer, allows further tightening, rejects expired tokens on subscribe/refresh, and permits unsubscribe', async () => {
    const clock = 1_700_000_000_000
    let authCalls = 0
    let authOverride: { readonly allow: true; readonly maxTtlMs?: number } = { allow: true }

    const OpenWebhook = event({
      name: 'token.open.hook',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        webhook: { maxTtlMs: null, defaultTtlMs: 3_600_000 }
      }
    })
    const GuardedWebhook = event({
      name: 'token.guarded.hook',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        webhook: {
          maxTtlMs: 3_600_000,
          authorize: () => {
            authCalls += 1
            return authOverride
          }
        }
      }
    })

    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ now: () => clock, fetch: hook.handler })
    const server = createServer({
      name: 'token-autoclamp-webhook',
      version: '1.0.0',
      events: [OpenWebhook, GuardedWebhook],
      eventRuntime: runtime
    })

    const withAuth = (expiresAt?: number) => ({
      context: withPrincipal('alice').set(kAuth, {
        scopes: [],
        userId: 'alice',
        ...(expiresAt !== undefined && { expiresAt })
      })
    })

    // 1. Default auto-clamping without authorize: ttlMs: null is clamped to token expiresAt * 1000
    const clampedNoAuth = await (
      await server.fetch(
        modernRequest('events/subscribe', {
          name: 'token.open.hook',
          ttlMs: null,
          delivery: { mode: 'webhook', url: 'https://clamp.example.com/1', secret: SECRET_A }
        }),
        withAuth(clock / 1000 + 45)
      )
    ).json()
    expect(clampedNoAuth.result.refreshBefore).toBe(new Date(clock + 45_000).toISOString())

    // 2. Further tightening by authorize wins over longer token expiry
    authOverride = { allow: true, maxTtlMs: 10_000 }
    const tightened = await (
      await server.fetch(
        modernRequest('events/subscribe', {
          name: 'token.guarded.hook',
          ttlMs: 120_000,
          delivery: { mode: 'webhook', url: 'https://clamp.example.com/2', secret: SECRET_A }
        }),
        withAuth(clock / 1000 + 60)
      )
    ).json()
    expect(tightened.result.refreshBefore).toBe(new Date(clock + 10_000).toISOString())
    expect(authCalls).toBe(1)

    // 3. Expired token is rejected on subscribe AND refresh with -32024 Forbidden ('Access token has expired.') before authorize
    const expiredSub = await (
      await server.fetch(
        modernRequest('events/subscribe', {
          name: 'token.guarded.hook',
          delivery: { mode: 'webhook', url: 'https://clamp.example.com/3', secret: SECRET_A }
        }),
        withAuth(clock / 1000)
      )
    ).json()
    expect(expiredSub.error.code).toBe(EventErrorCode.Forbidden)
    expect(expiredSub.error.message).toBe('Access token has expired.')
    expect(authCalls).toBe(1)

    const expiredRefresh = await (
      await server.fetch(
        modernRequest('events/subscribe', {
          name: 'token.guarded.hook',
          delivery: { mode: 'webhook', url: 'https://clamp.example.com/2', secret: SECRET_ROTATED }
        }),
        withAuth(clock / 1000 - 5)
      )
    ).json()
    expect(expiredRefresh.error.code).toBe(EventErrorCode.Forbidden)
    expect(expiredRefresh.error.message).toBe('Access token has expired.')
    expect(authCalls).toBe(1)

    // 4. events/unsubscribe is NOT blocked by an expired token expiresAt
    const unsubRes = await (
      await server.fetch(
        modernRequest('events/unsubscribe', {
          name: 'token.guarded.hook',
          delivery: { mode: 'webhook', url: 'https://clamp.example.com/2' }
        }),
        withAuth(clock / 1000 - 5)
      )
    ).json()
    expect(unsubRes.result).toMatchObject({ resultType: 'complete' })
    expect(authCalls).toBe(2)
  })

  it('uses unified nonEmpty Mcp-Name routing so empty params.name returns -32602 InvalidParams on subscribe and unsubscribe', async () => {
    const hook = createEchoWebhookHandler()
    const runtime = memoryEventRuntime({ fetch: hook.handler })
    const server = createServer({
      name: 'nonempty-name-webhook',
      version: '1.0.0',
      events: [OrderAlert],
      eventRuntime: runtime
    })

    for (const method of ['events/subscribe', 'events/unsubscribe'] as const) {
      const res = await sendAs(
        server,
        'alice',
        method,
        {
          name: '',
          delivery: {
            mode: 'webhook',
            url: 'https://empty-name.example.com/hook',
            secret: SECRET_A
          }
        },
        { mcpName: null }
      )
      expect(res.status).toBe(200)
      expect(res.body.error.code).toBe(ProtocolErrorCode.InvalidParams)
    }
  })
})
