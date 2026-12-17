import { describe, expect, it, vi } from 'vitest'
import {
  MAX_EVENT_BYTES,
  AvailableAlert,
  advertisedPayloadSchema,
  alertEventDefinitions,
  SubscribeParams,
  UnsubscribeParams,
  forwardAnsWebhook,
  isSupportedEventName,
  signedHeaders,
  subscriptionExpiration,
  subscriptionId,
  verifyCallback,
  type BridgeDependencies,
  type Subscription
} from '../src/events/ans-bridge'
import { callbackStatus } from '../src/events/callback-outcome'
import genericCatalog from './fixtures/available-alerts-generic.json'

const accountId = 'a'.repeat(32)
const secret = `whsec_${btoa('a'.repeat(32))}`
const subscription: Subscription = {
  id: 'sub_test',
  accountId,
  policyId: 'policy-1',
  alertType: 'workers_observability_real_time_issue',
  callbackUrl: 'https://receiver.example/callback',
  signingSecret: secret,
  ingressSecret: 'ans-only-secret',
  expiresAt: 200_000
}
const params = {
  name: 'cloudflare.alert.workers_observability_real_time_issue',
  arguments: { account_id: accountId, service: 'my-worker', afterOccurrences: 1 },
  delivery: { mode: 'webhook', url: subscription.callbackUrl, secret }
}
const alert = {
  name: 'ANS notification',
  text: 'Untrusted notification text',
  account_id: accountId,
  policy_id: 'policy-1',
  alert_type: 'workers_observability_real_time_issue',
  alert_correlation_id: 'persisted-vega-run-id',
  event_id: '6f1c2a7e-3b8d-4e5f-9a01-2c3d4e5f6a7b',
  ts: 100,
  data: {
    issue: { id: 'issue-1', services: [{ name: 'my-worker' }], title: 'Untrusted issue text' }
  }
}

/** What ANS POSTs to a webhook URL before it creates a destination for it. */
const destinationCheck = {
  name: 'mcp-events-destination',
  text: 'Hello World! This is a test message sent from https://cloudflare.com. If you can see this, your webhook is configured correctly.',
  ts: 1_800_000_000,
  severity: 'INFO'
}

function request(value: unknown = alert, token = subscription.ingressSecret) {
  return new Request('https://mcp.example/events/ans/sub_test', {
    method: 'POST',
    headers: { 'cf-webhook-auth': token },
    body: JSON.stringify(value)
  })
}

function deliveredEventIds(deps: BridgeDependencies): Array<string> {
  return vi
    .mocked(deps.webhookFetch)
    .mock.calls.map(([, init]) => JSON.parse(String(init?.body)).eventId as string)
}

function dependencies(status = 204): BridgeDependencies {
  return {
    loadSubscription: vi.fn(async () => ({ ...subscription })),
    webhookFetch: vi.fn(async () => new Response(null, { status })) as unknown as typeof fetch,
    now: () => 100_000
  }
}

describe('MCP event contract', () => {
  it('validates subscription arguments and signing keys', () => {
    expect(SubscribeParams.parse(params)).toEqual(params)
    for (const value of ['bad', 'whsec_!!!!', `whsec_${btoa('short')}`]) {
      expect(
        SubscribeParams.safeParse({ ...params, delivery: { ...params.delivery, secret: value } })
          .success
      ).toBe(false)
    }
  })

  it.each([
    'http://receiver.example',
    'https://user:pass@receiver.example',
    'https://receiver.example/#fragment',
    'https://127.0.0.1/events',
    'https://2130706433/events',
    'https://[::1]/events',
    'https://service.internal/events',
    'https://service.local./events',
    'https://receiver.example:8080/events'
  ])('rejects an invalid callback %s', (url) => {
    expect(
      SubscribeParams.safeParse({ ...params, delivery: { ...params.delivery, url } }).success
    ).toBe(false)
  })

  it('keeps identity stable across argument ordering, refresh and key rotation', async () => {
    const id = await subscriptionId('user:123', params)
    expect(
      await subscriptionId('user:123', {
        ...params,
        ttlMs: 1000,
        arguments: { afterOccurrences: 1, service: 'my-worker', account_id: accountId },
        delivery: { ...params.delivery, secret: `whsec_${btoa('b'.repeat(32))}` }
      })
    ).toBe(id)
    expect(await subscriptionId('user:456', params)).not.toBe(id)
    expect(
      await subscriptionId('user:123', {
        ...params,
        delivery: { mode: 'webhook', url: params.delivery.url }
      })
    ).toBe(id)
  })

  it('grants a finite bounded lifetime, clamping instead of rejecting', () => {
    expect(subscriptionExpiration(100, 600_000)).toBe(600_100)
    expect(subscriptionExpiration(100)).toBe(1_800_100)
    expect(subscriptionExpiration(100, null)).toBe(3_600_100)
    expect(subscriptionExpiration(100, 172_800_000)).toBe(3_600_100)
    expect(subscriptionExpiration(100, 1000)).toBe(60_100)
    expect(subscriptionExpiration(100, -1)).toBe(60_100)
    expect(subscriptionExpiration(100, Number.POSITIVE_INFINITY)).toBe(3_600_100)
  })

  it('accepts the draft fields for events without replay', () => {
    expect(
      SubscribeParams.safeParse({ ...params, cursor: 'opaque', maxAgeMs: 300_000, ttlMs: 0 })
        .success
    ).toBe(true)
    expect(
      UnsubscribeParams.safeParse({
        name: params.name,
        arguments: params.arguments,
        delivery: { url: params.delivery.url }
      }).success
    ).toBe(true)
  })

  it('matches an independently calculated Standard Webhooks signature', async () => {
    const body = '{"eventId":"evt_1"}'
    const headers = await signedHeaders(subscription, 'evt_1', body, 100_000)
    const expected = 'Uk++cO75SKUwxzWywfoTryzRPN77PsDiIixiMPVNwdg='
    expect(headers.get('webhook-signature')).toBe(`v1,${expected}`)
    expect(headers.get('webhook-id')).toBe('evt_1')
    expect(headers.get('X-MCP-Subscription-Id')).toBe(subscription.id)
  })

  it('supports a bounded dual-signature rotation window', async () => {
    const rotated = {
      ...subscription,
      previousSigningSecret: `whsec_${btoa('b'.repeat(32))}`,
      previousSecretExpiresAt: 101_000
    }
    expect(
      (await signedHeaders(rotated, 'evt_1', '{}', 100_000)).get('webhook-signature')?.split(' ')
    ).toHaveLength(2)
    expect(
      (await signedHeaders(rotated, 'evt_1', '{}', 102_000)).get('webhook-signature')?.split(' ')
    ).toHaveLength(1)
  })

  it('verifies a fresh callback challenge with redirect blocking', async () => {
    const transport = vi.fn(async (_url: unknown, init: RequestInit) => {
      expect(init.redirect).toBe('error')
      const body = JSON.parse(init.body as string)
      expect(body.type).toBe('verification')
      expect(new Headers(init.headers).get('webhook-id')).toMatch(/^msg_verification_/)
      return Response.json({ challenge: body.challenge })
    })
    await expect(
      verifyCallback(subscription, transport as unknown as typeof fetch, 100_000)
    ).resolves.toEqual({ _tag: 'verified' })
  })

  it('rejects a callback that does not echo the challenge', async () => {
    const transport = vi.fn(async () => Response.json({ challenge: 'wrong' }))
    await expect(
      verifyCallback(subscription, transport as unknown as typeof fetch, 100_000)
    ).resolves.toEqual({ _tag: 'failed', reason: 'challenge_failed' })
  })

  it.each([
    [async () => new Response(null, { status: 404 }), 'http_4xx'],
    [async () => new Response(null, { status: 502 }), 'http_5xx'],
    [
      async () => {
        throw new DOMException('timed out', 'TimeoutError')
      },
      'timeout'
    ],
    [
      async () => {
        throw new TypeError('Network connection lost')
      },
      'connection_refused'
    ]
  ])('categorizes callback verification failures', async (transport, reason) => {
    await expect(
      verifyCallback(subscription, transport as unknown as typeof fetch, 100_000)
    ).resolves.toEqual({ _tag: 'failed', reason })
  })
})

describe('ANS synchronous delivery bridge', () => {
  it('advertises only implemented events that are eligible in the ANS catalog', () => {
    const events = alertEventDefinitions({
      Workers: [
        {
          type: 'workers_observability_real_time_issue',
          display_name: 'Worker Issue',
          description: 'An issue',
          filter_options: []
        }
      ],
      Origin: [
        {
          type: 'http_alert_origin_error',
          display_name: 'Origin Error',
          description: 'Origin errors',
          filter_options: [{ Key: 'zones', Range: '1-n', AvailableValues: null }]
        }
      ]
    })
    expect(events.map((event) => event.name)).toEqual([
      'cloudflare.alert.workers_observability_real_time_issue'
    ])
    expect(
      alertEventDefinitions({
        Origin: [
          {
            type: 'http_alert_origin_error',
            display_name: 'Origin Error',
            description: 'Origin errors',
            filter_options: []
          }
        ]
      })
    ).toEqual([])
  })

  it('advertises event_id as a string, though a null one is dropped', () => {
    const [event] = alertEventDefinitions({
      Workers: [
        {
          type: 'workers_observability_real_time_issue',
          display_name: 'Worker Issue',
          description: 'An issue',
          filter_options: []
        }
      ]
    })
    expect(event?.payloadSchema).toMatchObject({ properties: { event_id: { type: 'string' } } })
  })

  it('lists the supported event from the generic destination catalog', () => {
    expect(alertEventDefinitions(genericCatalog.result).map((event) => event.name)).toEqual([
      'cloudflare.alert.workers_observability_real_time_issue'
    ])
  })

  it.each([
    ['missing type', { display_name: 'Broken', description: 'No type', filter_options: [] }],
    ['missing description', { type: 'broken_alert', display_name: 'Broken', filter_options: [] }],
    [
      'uppercase type',
      { type: 'Broken_Alert', display_name: 'Broken', description: 'Bad', filter_options: [] }
    ]
  ])('skips a malformed catalog entry (%s) and logs it', (_name, entry) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const events = alertEventDefinitions({
        ...genericCatalog.result,
        Broken: [entry]
      })
      expect(events.map((event) => event.name)).toEqual([
        'cloudflare.alert.workers_observability_real_time_issue'
      ])
      expect(warn).toHaveBeenCalledTimes(1)
      const logged = JSON.parse(String(warn.mock.calls[0][0]))
      expect(logged).toMatchObject({
        event: 'mcp_events_catalog_entry_skipped',
        product: 'Broken'
      })
      expect(logged.issues).toHaveLength(1)
      expect(Object.keys(logged.issues[0]).sort()).toEqual(['code', 'path'])
    } finally {
      warn.mockRestore()
    }
  })

  const [issueEntry, workersAlertEntry] = genericCatalog.result['Workers Observability']
  const { payload_schema: workersAlertSchema, ...workersAlertWithoutSchema } = workersAlertEntry

  function advertised(entry: Record<string, unknown>) {
    return advertisedPayloadSchema(AvailableAlert.parse(entry))
  }

  it('keeps our own payload schema for the Workers issue type even when the catalog has one', () => {
    const [event] = alertEventDefinitions(genericCatalog.result)
    expect(event.payloadSchema).not.toEqual(issueEntry.payload_schema)
    expect(event.payloadSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: expect.arrayContaining(['policy_id', 'alert_type', 'data']),
      properties: { data: { required: ['issue'] } }
    })
  })

  it("advertises the catalog's payload schema for a type without our own", () => {
    expect(advertised(workersAlertEntry)).toEqual(workersAlertSchema)
  })

  it("advertises the generic payload schema for a type without our own or the catalog's", () => {
    for (const entry of [
      workersAlertWithoutSchema,
      { ...workersAlertEntry, payload_schema: null }
    ]) {
      const schema = advertised(entry)
      expect(schema).toMatchObject({
        type: 'object',
        required: expect.arrayContaining(['name', 'text', 'policy_id', 'alert_type', 'ts'])
      })
      expect(schema).not.toHaveProperty('properties.data.required')
    }
  })

  it('drops $schema from the catalog payload schema', () => {
    expect(
      advertised({
        ...workersAlertEntry,
        payload_schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          ...workersAlertSchema
        }
      })
    ).toEqual(workersAlertSchema)
  })

  it.each([
    ['a string', 'object'],
    ['an array', [workersAlertSchema]],
    ['not an object schema', { type: 'array', items: {} }],
    ['without a type', { properties: {} }],
    ['a top-level oneOf', { ...workersAlertSchema, oneOf: [{ required: ['data'] }] }],
    ['a top-level anyOf', { ...workersAlertSchema, anyOf: [{ required: ['data'] }] }],
    ['a top-level allOf', { ...workersAlertSchema, allOf: [{ required: ['data'] }] }],
    ['a top-level not', { ...workersAlertSchema, not: { required: ['data'] } }],
    ['a top-level $ref', { type: 'object', $ref: '#/$defs/Alert' }]
  ])(
    'advertises the generic payload schema when the catalog gives %s, and logs it',
    (_name, payload_schema) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        expect(advertised({ ...workersAlertEntry, payload_schema })).toEqual(
          advertised(workersAlertWithoutSchema)
        )
        expect(warn).toHaveBeenCalledTimes(1)
        const logged = JSON.parse(String(warn.mock.calls[0][0]))
        expect(logged).toMatchObject({
          event: 'mcp_events_catalog_payload_schema_ignored',
          type: 'workers_observability_alert'
        })
        expect(logged.issues.length).toBeGreaterThan(0)
        expect(Object.keys(logged.issues[0]).sort()).toEqual(['code', 'path'])
      } finally {
        warn.mockRestore()
      }
    }
  )

  it("doesn't read or log the catalog's payload schema for a type with our own", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const [event] = alertEventDefinitions({
        'Workers Observability': [{ ...issueEntry, payload_schema: 'object' }]
      })
      expect(event.payloadSchema).toEqual(
        alertEventDefinitions(genericCatalog.result)[0].payloadSchema
      )
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('describes nested Tunnel filters and omits unsupported or unvalidated types', () => {
    const health = {
      type: 'tunnel_health_event',
      display_name: 'Tunnel health',
      description: 'Connection status',
      payload_schema: { type: 'object', properties: { data: { type: 'object' } } },
      filters_schema: {
        type: 'object',
        additionalProperties: false,
        required: ['new_status'],
        properties: {
          new_status: {
            type: 'array',
            description: 'Use the catalog statuses',
            items: { type: 'string', enum: ['down', 'healthy'] },
            minItems: 1,
            maxItems: 1
          }
        }
      }
    }
    const events = alertEventDefinitions({
      Tunnel: [
        { ...health, type: 'test_internal' },
        { ...health, type: 'tunnel_update_event', filters_schema: undefined },
        {
          ...health,
          type: 'tunnel_update_event',
          filters_schema: { ...health.filters_schema, additionalProperties: true }
        },
        health
      ]
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      name: 'cloudflare.alert.tunnel_health_event',
      inputSchema: {
        required: ['account_id', 'filters'],
        additionalProperties: false,
        properties: {
          filters: { ...health.filters_schema }
        }
      },
      payloadSchema: health.payload_schema
    })
  })

  it('keeps the Tunnel subscription key across reordered filters but not changed values', async () => {
    const key = {
      name: 'cloudflare.alert.tunnel_health_event',
      delivery: params.delivery,
      arguments: { account_id: accountId, filters: { tunnel_id: ['one'], new_status: ['down'] } }
    }
    const id = await subscriptionId('user:123', key)
    const unsubscribe = (tunnel: string) =>
      subscriptionId('user:123', {
        ...key,
        delivery: { url: params.delivery.url },
        arguments: { account_id: accountId, filters: { new_status: ['down'], tunnel_id: [tunnel] } }
      })
    expect(await unsubscribe('one')).toBe(id)
    expect(await unsubscribe('two')).not.toBe(id)
  })

  it('still rejects a catalog that is not a map of products to lists', () => {
    expect(() => alertEventDefinitions([])).toThrow()
    expect(() => alertEventDefinitions({ Workers: { type: 'x' } })).toThrow()
  })

  it('delivers any catalog type the subscription names, and withholds monitors from new subscriptions', async () => {
    const deps = dependencies()
    deps.loadSubscription = vi.fn(async () => ({
      ...subscription,
      alertType: 'health_check_status_notification'
    }))
    const { account_id: _accountId, ...notification } = {
      ...alert,
      alert_type: 'health_check_status_notification',
      data: { health_check_id: 'hc-1', status: 'Unhealthy' }
    }
    expect(await forwardAnsWebhook(request(notification), subscription.id, deps)).toMatchObject({
      outcome: 'delivered'
    })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()
    expect(isSupportedEventName('cloudflare.alert.health_check_status_notification')).toBe(true)
    expect(isSupportedEventName('cloudflare.alert.http_alert_origin_error')).toBe(false)
    expect(isSupportedEventName('cloudflare.alert.test')).toBe(false)
    expect(isSupportedEventName(params.name)).toBe(true)
  })

  it.each([
    [204, 'delivered', 204],
    [202, 'delivered', 204],
    [408, 'subscriber_error', 503],
    [429, 'subscriber_error', 503],
    [500, 'subscriber_error', 503],
    [502, 'subscriber_error', 503],
    [302, 'subscriber_error', 503],
    [401, 'subscriber_error', 503],
    [404, 'subscriber_error', 503],
    [410, 'dropped', 204],
    [413, 'dropped', 204]
  ] as const)(
    'maps subscriber status %i to outcome %s and ANS status %i',
    async (subscriberStatus, outcome, ansStatus) => {
      const result = await forwardAnsWebhook(
        request(),
        subscription.id,
        dependencies(subscriberStatus)
      )
      expect(result).toMatchObject({ outcome, subscriberStatus })
      expect(result.latencyMs).toBeGreaterThanOrEqual(0)
      expect(callbackStatus(result)).toBe(ansStatus)
    }
  )

  it('waits for callback acceptance before acknowledging ANS', async () => {
    const deps = dependencies()
    let resolve: (response: Response) => void = () => {}
    deps.webhookFetch = vi.fn(
      () =>
        new Promise<Response>((done) => {
          resolve = done
        })
    ) as unknown as typeof fetch
    const delivery = forwardAnsWebhook(request(), subscription.id, deps)
    await vi.waitFor(() => expect(deps.webhookFetch).toHaveBeenCalledOnce())
    let acknowledged = false
    void delivery.then(() => {
      acknowledged = true
    })
    expect(acknowledged).toBe(false)
    resolve(new Response(null, { status: 204 }))
    expect(await delivery).toMatchObject({ outcome: 'delivered' })
  })

  it('preserves event ID and body across retries while refreshing signatures', async () => {
    const deps = dependencies(503)
    await forwardAnsWebhook(request(), subscription.id, deps)
    deps.now = () => 110_000
    await forwardAnsWebhook(request(), subscription.id, deps)
    const calls = vi.mocked(deps.webhookFetch).mock.calls
    const first = calls[0][1]!
    const second = calls[1][1]!
    expect(first.body).toBe(second.body)
    const firstHeaders = new Headers(first.headers)
    const secondHeaders = new Headers(second.headers)
    expect(firstHeaders.get('webhook-id')).toBe(secondHeaders.get('webhook-id'))
    expect(firstHeaders.get('webhook-signature')).not.toBe(secondHeaders.get('webhook-signature'))
    expect(JSON.parse(first.body as string).timestamp).toBe('1970-01-01T00:01:40.000Z')
    expect(first.redirect).toBe('error')
  })

  it('forwards a real Workers issue alert, which carries no account_id', async () => {
    const { account_id: _account, ...issueAlert } = alert
    const deps = dependencies()
    expect(await forwardAnsWebhook(request(issueAlert), subscription.id, deps)).toMatchObject({
      outcome: 'delivered'
    })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()
  })

  it('matches a dashed UUID policy_id from ANS against the compact hex policyId stored from alerting', async () => {
    const compactId = '0da2b59ef118439d8097bdfb215203c9'
    const dashedId = '0da2b59e-f118-439d-8097-bdfb215203c9'
    const deps = dependencies()
    deps.loadSubscription = vi.fn(async () => ({ ...subscription, policyId: compactId }))
    expect(
      await forwardAnsWebhook(request({ ...alert, policy_id: dashedId }), subscription.id, deps)
    ).toMatchObject({ outcome: 'delivered' })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()

    expect(
      await forwardAnsWebhook(
        request({ ...alert, policy_id: dashedId.toUpperCase() }),
        subscription.id,
        deps
      )
    ).toMatchObject({ outcome: 'delivered' })
    expect(deps.webhookFetch).toHaveBeenCalledTimes(2)

    const mismatched = '0da2b59e-f118-439d-8097-bdfb215203c0'
    expect(
      await forwardAnsWebhook(request({ ...alert, policy_id: mismatched }), subscription.id, deps)
    ).toEqual({ outcome: 'mismatch', detail: 'policy_id' })
    expect(deps.webhookFetch).toHaveBeenCalledTimes(2)
  })

  it('matches a dashed account_id from ANS against the compact account ID of the subscription', async () => {
    const compactId = '3f2a9c1e7b4d4e8f9a0b1c2d3e4f5a6b'
    const dashedId = '3f2a9c1e-7b4d-4e8f-9a0b-1c2d3e4f5a6b'
    const deps = dependencies()
    deps.loadSubscription = vi.fn(async () => ({ ...subscription, accountId: compactId }))
    expect(
      await forwardAnsWebhook(request({ ...alert, account_id: dashedId }), subscription.id, deps)
    ).toMatchObject({ outcome: 'delivered' })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()

    expect(
      await forwardAnsWebhook(
        request({ ...alert, account_id: '3f2a9c1e-7b4d-4e8f-9a0b-1c2d3e4f5a60' }),
        subscription.id,
        deps
      )
    ).toEqual({ outcome: 'mismatch', detail: 'account_id' })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()
  })

  it('requires the ANS ingress secret and account/policy/alert-type scope', async () => {
    const deps = dependencies()
    expect(await forwardAnsWebhook(request(alert, 'wrong'), subscription.id, deps)).toEqual({
      outcome: 'unauthorized'
    })
    for (const [invalid, detail] of [
      [{ ...alert, account_id: 'b'.repeat(32) }, 'account_id'],
      [{ ...alert, policy_id: 'other-policy' }, 'policy_id'],
      [{ ...alert, alert_type: 'other-alert' }, 'alert_type']
    ] as const) {
      const result = await forwardAnsWebhook(request(invalid), subscription.id, deps)
      expect(result).toEqual({ outcome: 'mismatch', detail })
      expect(callbackStatus(result)).toBe(403)
    }
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it("gives an alert's START and END, which share a correlation ID, different event IDs", async () => {
    const deps = dependencies()
    const correlated = { ...alert, alert_correlation_id: '0b9e8d7c-6a5f-4e3d-8c2b-1a0f9e8d7c6b' }
    for (const [alertEvent, eventId] of [
      ['ALERT_STATE_EVENT_START', '11111111-2222-4333-8444-555555555555'],
      ['ALERT_STATE_EVENT_END', '66666666-7777-4888-9999-aaaaaaaaaaaa']
    ]) {
      const result = await forwardAnsWebhook(
        request({ ...correlated, alert_event: alertEvent, event_id: eventId }),
        subscription.id,
        deps
      )
      expect(result).toMatchObject({ outcome: 'delivered' })
    }
    const [start, end] = deliveredEventIds(deps)
    expect(start).toMatch(/^evt_[a-f0-9]{64}$/)
    expect(end).toMatch(/^evt_[a-f0-9]{64}$/)
    expect(start).not.toBe(end)
  })

  it('delivers an alert that has an event_id and no correlation ID', async () => {
    const { alert_correlation_id: _correlation, ...uncorrelated } = alert
    const deps = dependencies()
    expect(await forwardAnsWebhook(request(uncorrelated), subscription.id, deps)).toMatchObject({
      outcome: 'delivered'
    })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()
  })

  it('gives the same event_id the same event ID', async () => {
    const { alert_correlation_id: _correlation, ...uncorrelated } = alert
    const deps = dependencies()
    await forwardAnsWebhook(request(uncorrelated), subscription.id, deps)
    await forwardAnsWebhook(request(uncorrelated), subscription.id, deps)
    const [first, second] = deliveredEventIds(deps)
    expect(first).toMatch(/^evt_[a-f0-9]{64}$/)
    expect(second).toBe(first)
  })

  it('gives the same event_id on two subscriptions different event IDs', async () => {
    const deps = dependencies()
    await forwardAnsWebhook(request(), subscription.id, deps)
    deps.loadSubscription = vi.fn(async () => ({ ...subscription, id: 'sub_other' }))
    await forwardAnsWebhook(request(), 'sub_other', deps)
    const [first, second] = deliveredEventIds(deps)
    expect(first).toMatch(/^evt_[a-f0-9]{64}$/)
    expect(second).toMatch(/^evt_[a-f0-9]{64}$/)
    expect(second).not.toBe(first)
  })

  it.each([
    ['no event_id', (({ event_id: _eventId, ...rest }) => rest)(alert)],
    ['an empty event_id', { ...alert, event_id: '' }],
    ['a null event_id', { ...alert, event_id: null }]
  ])(
    'drops an alert with %s, logging its shape only, and tells ANS not to retry',
    async (_case, payload) => {
      const deps = dependencies()
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const result = await forwardAnsWebhook(request(payload), subscription.id, deps)
      const logged = log.mock.calls.map(([line]) => String(line)).join('\n')
      log.mockRestore()
      expect(result).toEqual({ outcome: 'missing_event_id' })
      expect(callbackStatus(result)).toBe(204)
      expect(deps.webhookFetch).not.toHaveBeenCalled()
      expect(logged).toContain('mcp_events_alert_dropped')
      expect(logged).toContain('"text":"string"')
      expect(logged).not.toContain('Untrusted')
      expect(logged).not.toContain(accountId)
    }
  )

  it('rejects notifications that do not match the issue payload contract', async () => {
    const deps = dependencies()
    const result = await forwardAnsWebhook(
      request({ ...alert, data: { unrelated: true } }),
      subscription.id,
      deps
    )
    expect(result).toEqual({ outcome: 'invalid_payload' })
    expect(callbackStatus(result)).toBe(400)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it("acknowledges ANS's destination check message without forwarding it", async () => {
    const deps = dependencies()
    expect(
      await forwardAnsWebhook(request(destinationCheck, 'wrong'), subscription.id, deps)
    ).toEqual({ outcome: 'unauthorized' })
    const result = await forwardAnsWebhook(request(destinationCheck), subscription.id, deps)
    expect(result).toEqual({ outcome: 'destination_check' })
    expect(callbackStatus(result)).toBe(204)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['an event_id', { event_id: 'evt-1' }],
    ['an account_id', { account_id: accountId }],
    ['data', { data: { source: 'ans-destination-test' } }],
    ['another severity', { severity: 'CRITICAL' }],
    ['no severity', { severity: undefined }]
  ])('still acknowledges a check message with %s', async (_case, extra) => {
    const deps = dependencies()
    const result = await forwardAnsWebhook(
      request({ ...destinationCheck, ...extra }),
      subscription.id,
      deps
    )
    expect(result).toEqual({ outcome: 'destination_check' })
    expect(callbackStatus(result)).toBe(204)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a check-shaped body with a policy_id', { ...destinationCheck, policy_id: 'policy-1' }],
    [
      'a check-shaped body with an alert_type',
      { ...destinationCheck, alert_type: alert.alert_type }
    ],
    ['an alert missing policy_id', { ...alert, policy_id: undefined }],
    ['an alert missing alert_type', { ...alert, alert_type: undefined }],
    ['an array', [destinationCheck]],
    ['null', null]
  ])('rejects %s as an invalid alert', async (_case, body) => {
    const deps = dependencies()
    const result = await forwardAnsWebhook(request(body), subscription.id, deps)
    expect(result).toEqual({ outcome: 'invalid_payload' })
    expect(callbackStatus(result)).toBe(400)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it('rejects a body that is not JSON and a notification with an invalid timestamp', async () => {
    const deps = dependencies()
    const notJson = new Request('https://mcp.example/events/ans/sub_test', {
      method: 'POST',
      headers: { 'cf-webhook-auth': subscription.ingressSecret },
      body: 'not json'
    })
    expect(await forwardAnsWebhook(notJson, subscription.id, deps)).toEqual({
      outcome: 'invalid_payload'
    })
    expect(
      await forwardAnsWebhook(request({ ...alert, ts: 1e300 }), subscription.id, deps)
    ).toEqual({ outcome: 'invalid_payload' })
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it('refuses anything but POST', async () => {
    const deps = dependencies()
    const get = new Request('https://mcp.example/events/ans/sub_test')
    expect(await forwardAnsWebhook(get, subscription.id, deps)).toEqual({
      outcome: 'method_not_allowed'
    })
  })

  it('does not send expired subscriptions', async () => {
    const deps = dependencies()
    deps.loadSubscription = vi.fn(async () => ({ ...subscription, expiresAt: 99_000 }))
    const result = await forwardAnsWebhook(request(), subscription.id, deps)
    expect(result).toEqual({ outcome: 'expired' })
    expect(callbackStatus(result)).toBe(204)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it('drops a delivery the receiver answers with 410, without retrying', async () => {
    const gone = dependencies(410)
    expect(await forwardAnsWebhook(request(), subscription.id, gone)).toMatchObject({
      outcome: 'dropped',
      subscriberStatus: 410
    })
    expect(gone.webhookFetch).toHaveBeenCalledOnce()
  })

  it.each([
    [new DOMException('timed out', 'TimeoutError'), 'timeout'],
    [new TypeError('Network connection lost'), 'connection_refused'],
    [new TypeError('TLS handshake failed'), 'tls_error'],
    [new Error('not a network failure'), 'other'],
    [new RangeError('certificate'), 'other']
  ] as const)('names why the subscriber could not be reached: %s', async (thrown, detail) => {
    const deps = dependencies()
    deps.webhookFetch = vi.fn(async () => {
      throw thrown
    }) as unknown as typeof fetch
    const result = await forwardAnsWebhook(request(), subscription.id, deps)
    expect(result).toMatchObject({ outcome: 'unreachable', detail, latencyMs: expect.any(Number) })
    expect(callbackStatus(result)).toBe(503)
    expect(deps.webhookFetch).toHaveBeenCalledOnce()
  })

  it('does not call an invalid callback URL a refused connection', async () => {
    const deps = dependencies()
    deps.loadSubscription = vi.fn(async () => ({
      ...subscription,
      callbackUrl: 'http://receiver.example.com/events'
    }))
    const result = await forwardAnsWebhook(request(), subscription.id, deps)
    expect(result).toMatchObject({ outcome: 'unreachable', detail: 'other' })
    expect(callbackStatus(result)).toBe(503)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })

  it('makes one delivery attempt and leaves retries to ANS', async () => {
    const deps = dependencies(503)
    const result = await forwardAnsWebhook(request(), subscription.id, deps)
    expect(result).toMatchObject({ outcome: 'subscriber_error', subscriberStatus: 503 })
    expect(deps.webhookFetch).toHaveBeenCalledOnce()
  })

  it('bounds inbound and outgoing event bodies', async () => {
    const deps = dependencies()
    const oversized = {
      ...alert,
      data: { issue: { ...alert.data.issue, title: 'x'.repeat(MAX_EVENT_BYTES) } }
    }
    const result = await forwardAnsWebhook(request(oversized), subscription.id, deps)
    expect(result).toEqual({ outcome: 'too_large' })
    expect(callbackStatus(result)).toBe(413)
    expect(deps.webhookFetch).not.toHaveBeenCalled()
  })
})
