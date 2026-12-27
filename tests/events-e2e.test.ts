import { env, exports } from 'cloudflare:workers'
import { getOAuthApi } from '@cloudflare/workers-oauth-provider'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTOMATIONS, POLICIES, WEBHOOKS } from '../src/events/api'
import { USER_AGENT } from '../src/constants'
import {
  SWEEP_COOLDOWN_MS,
  SWEEP_GRACE_MS,
  MOST_REMOVED_PER_SWEEP,
  managedName
} from '../src/events/service'
import { isolate } from '../src/lib/isolate'
import { getPermissionPaths, setSpecArtifacts } from '../src/isolate-cache'
import { findOperation } from '../src/api-permissions'
import { EVENTS_METHOD_NEEDS } from '../src/events/step-up'
import type { EventsMethod } from '../src/metrics'
import { decryptState, encryptState } from '../src/events/state'
import { subscriptionId } from '../src/events/ans-bridge'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'
import genericCatalog from './fixtures/available-alerts-generic.json'

const accountId = 'a'.repeat(32)
const token = 'cfat_events-local-test-token'
/**
 * Another token for the same account. Every token for an account shares its
 * principal, so this one names the same subscriptions, but it may only read.
 */
const readOnlyToken = 'cfat_events-local-test-read-only-token'
/** The Cloudflare token behind every connection `connectWithOAuth` makes. */
const oauthUpstreamToken = 'upstream-access-token'
const callbackUrl = 'https://receiver.example.com/events'
const signingSecret = `whsec_${btoa('a'.repeat(32))}`
const params = {
  name: 'cloudflare.alert.workers_observability_real_time_issue',
  arguments: { account_id: accountId, service: 'checkout', afterOccurrences: 1 },
  delivery: { mode: 'webhook', url: callbackUrl, secret: signingSecret }
}

interface Resource {
  id: string
  name: string
  [key: string]: unknown
}
interface RpcResponse {
  result?: {
    id?: string
    refreshBefore?: string
    capabilities?: { events?: object; extensions?: Record<string, unknown> }
    events?: unknown[]
    nextCursor?: string
  }
  error?: { code: number; data?: Record<string, unknown> }
}
const resources = new Map<string, Map<string, Resource>>()
const requests: Array<{ method: string; path: string }> = []
const catalogDestinationTypes: Array<string | null> = []
const deliveries: Array<{ body: string; headers: Headers }> = []
let callbackStatus = 204
let rejectVerification = false
let failNext = ''
let policyReadStatus = 200
let verificationCount = 0
let bootstrapCount = 0
let validKeys = [signingSecret]

const otherCallbackUrl = 'https://other-receiver.example.com/events'
const alertType = 'workers_observability_real_time_issue'

interface SeededSubscription {
  id: string
  policyId: string
  webhookId: string
  automationId: string
}

async function seedSubscription(
  n: number,
  options: {
    principal?: string
    expiresAt: number
    description?: string
    name?: string
  }
): Promise<SeededSubscription> {
  const id = `sub_${n.toString(16).padStart(64, '0')}`
  const name = options.name ?? managedName(id)
  const seeded = {
    id,
    policyId: `policy-${n}`,
    webhookId: `webhook-${n}`,
    automationId: `automation-${n}`
  }
  const state = {
    version: 2,
    id,
    principal: options.principal ?? `account:${accountId}`,
    params: { name: params.name, arguments: params.arguments, delivery: { url: callbackUrl } },
    signingSecretHash: '0'.repeat(64),
    webhookId: seeded.webhookId,
    expiresAt: options.expiresAt,
    verifiedUntil: 0
  }
  records(POLICIES).set(seeded.policyId, {
    id: seeded.policyId,
    name,
    description: options.description ?? (await encryptState(env, `policy:${id}`, state)),
    enabled: true,
    alert_type: alertType,
    mechanisms: { webhooks: [{ id: seeded.webhookId }] }
  })
  records(WEBHOOKS).set(seeded.webhookId, { id: seeded.webhookId, name, url: 'x', secret: 'x' })
  records(AUTOMATIONS).set(seeded.automationId, {
    id: seeded.automationId,
    name,
    policyId: seeded.policyId,
    enabled: true
  })
  return seeded
}

function isSeeded({ policyId, webhookId, automationId }: SeededSubscription) {
  return [
    records(POLICIES).has(policyId),
    records(WEBHOOKS).has(webhookId),
    records(AUTOMATIONS).has(automationId)
  ]
}

type SweepLog = Record<
  'candidates' | 'expired' | 'removed' | 'failed' | 'unreadable' | 'foreign',
  number
>

async function awaitSweepLog(log: { mock: { calls: unknown[][] } }): Promise<SweepLog> {
  return vi.waitFor(() => {
    const line = log.mock.calls
      .map(([value]) => String(value))
      .find((value) => value.includes('"mcp_events_sweep"'))
    expect(line).toBeDefined()
    const { event: _event, ...counts } = JSON.parse(line!)
    return counts as SweepLog
  })
}

function moveClockTo(time: number) {
  vi.spyOn(Date, 'now').mockReturnValue(time)
}

function records(path: string) {
  return resources.get(path)!
}

async function rpc(
  method: string,
  input: Record<string, unknown> = {},
  bearer = token
): Promise<RpcResponse> {
  const response = await exports.default.fetch(modernMcpRequest(bearer, method, input))
  const text = await response.text()
  const body =
    text.startsWith('event:') || text.startsWith('data:')
      ? text
          .split('\n')
          .find((line) => line.startsWith('data:'))!
          .slice(5)
      : text
  return JSON.parse(body)
}

async function checkSignature(request: { headers: Headers }, body: string) {
  const signatures = request.headers.get('webhook-signature')!.split(' ')
  const signed = `${request.headers.get('webhook-id')}.${request.headers.get('webhook-timestamp')}.${body}`
  for (const secret of validKeys) {
    const key = await crypto.subtle.importKey(
      'raw',
      Uint8Array.from(atob(secret.slice(6)), (character) => character.charCodeAt(0)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signed))
    if (signatures.includes(`v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`)) return
  }
  throw new Error('Receiver rejected webhook signature')
}

/**
 * Everything this server stores about subscriptions, decrypted wherever it can
 * decrypt it: KV values and the policy descriptions it writes into ANS. The
 * destination secret is excluded: ANS holds it and we cannot read it back.
 */
async function storedByServer(): Promise<string> {
  const { keys } = await env.OAUTH_KV.list({ prefix: 'mcp-events:' })
  const kv = await Promise.all(keys.map(({ name }) => env.OAUTH_KV.get(name)))
  const policies = await Promise.all(
    [...records(POLICIES).values()].map(async (policy) =>
      JSON.stringify(
        await decryptState(
          env,
          `policy:${String(policy.name).slice('MCP Events '.length)}`,
          String(policy.description)
        )
      )
    )
  )
  return JSON.stringify([kv, policies])
}

function dataPoints(
  write: { mock: { calls: Array<[AnalyticsEngineDataPoint?]> } },
  index: string
): Array<AnalyticsEngineDataPoint> {
  return write.mock.calls.flatMap(([dataPoint]) =>
    dataPoint?.indexes?.[0] === index ? [dataPoint] : []
  )
}

function toDashedUuid(hex: string): string {
  return /^[0-9a-f]{32}$/i.test(hex)
    ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    : hex
}

function ansRequest(destination = [...records(WEBHOOKS).values()][0], overrides = {}) {
  const policy = [...records(POLICIES).values()][0]
  return new Request(destination.url as string, {
    method: 'POST',
    headers: { 'cf-webhook-auth': destination.secret as string },
    // The shape of a real Workers issue alert from ANS. It has no account_id
    // (or includes account_id on newer payloads); ANS sends policy_id as a
    // dashed UUID even though /alerting/v3/policies returns 32 compact hex digits.
    body: JSON.stringify({
      name: destination.name,
      text: 'Checkout issue',
      ts: 1_800_000_000,
      policy_id: policy ? toDashedUuid(policy.id) : 'deleted',
      policy_name: destination.name,
      alert_type: 'workers_observability_real_time_issue',
      alert_event: 'ALERT_STATE_EVENT_START',
      alert_correlation_id: 'vega-persisted-run-1',
      event_id: '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a',
      data: {
        issue: {
          id: 'issue-1',
          fingerprint: 'fp-1',
          title: 'Unhandled exception',
          type: 'exception',
          status: 'active',
          count: '9',
          first_observed: '2026-10-12T16:00:00Z',
          last_observed: '2026-10-12T16:05:00Z',
          services: [
            {
              name: 'checkout',
              type: 'worker',
              first_observed: '2026-10-12T16:00:00Z',
              last_observed: '2026-10-12T16:05:00Z'
            }
          ]
        },
        state_correlation_id: 'state-1',
        state_event: 'ALERT_STATE_EVENT_START'
      },
      ...overrides
    })
  })
}

beforeEach(async () => {
  isolate.resetAll()
  resources.clear()
  for (const path of [WEBHOOKS, POLICIES, AUTOMATIONS]) resources.set(path, new Map())
  requests.length = 0
  catalogDestinationTypes.length = 0
  deliveries.length = 0
  callbackStatus = 204
  rejectVerification = false
  failNext = ''
  policyReadStatus = 200
  verificationCount = 0
  bootstrapCount = 0
  validKeys = [signingSecret]
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: accountId, name: 'Events test' }] })
  server.use(
    http.get(`${API_BASE}/accounts/${accountId}/alerting/v3/available_alerts`, ({ request }) => {
      catalogDestinationTypes.push(new URL(request.url).searchParams.get('destination_type'))
      return HttpResponse.json(genericCatalog)
    }),
    http.post(callbackUrl, async ({ request }) => {
      const body = await request.text()
      await checkSignature(request, body)
      expect(request.headers.get('User-Agent')).toBe(USER_AGENT)
      const value = JSON.parse(body)
      if (value.type === 'verification') {
        verificationCount++
        return HttpResponse.json({ challenge: rejectVerification ? 'wrong' : value.challenge })
      }
      expect(request.headers.get('webhook-id')).toBe(value.eventId)
      deliveries.push({ body, headers: request.headers })
      return new HttpResponse(null, { status: callbackStatus })
    }),
    http.post(otherCallbackUrl, async ({ request }) => {
      const value = JSON.parse(await request.text())
      return HttpResponse.json({ challenge: value.challenge })
    }),
    http.all(`${API_BASE}/accounts/${accountId}/*`, async ({ request }) => {
      const bearer = request.headers.get('Authorization')
      expect([
        `Bearer ${token}`,
        `Bearer ${readOnlyToken}`,
        `Bearer ${oauthUpstreamToken}`
      ]).toContain(bearer)
      expect(request.headers.get('User-Agent')).toBe(USER_AGENT)
      const path = new URL(request.url).pathname.slice(`/client/v4/accounts/${accountId}`.length)
      const collection = [WEBHOOKS, POLICIES, AUTOMATIONS].find(
        (prefix) => path === prefix || path.startsWith(prefix + '/')
      )
      if (!collection) throw new Error(`Unexpected API path ${path}`)
      const records = resources.get(collection)!
      const resourceId = path === collection ? undefined : path.slice(collection.length + 1)
      requests.push({ method: request.method, path })
      // The real automations list is unpaginated and rejects page/per_page with 400.
      const search = new URL(request.url).searchParams
      if (
        collection === AUTOMATIONS &&
        request.method === 'GET' &&
        (search.has('page') || search.has('per_page'))
      )
        return HttpResponse.json({ success: false, errors: [] }, { status: 400 })
      if (failNext === `${request.method} ${collection}`) {
        failNext = ''
        return HttpResponse.json({ success: false, errors: [] }, { status: 503 })
      }
      if (bearer === `Bearer ${readOnlyToken}` && request.method !== 'GET')
        return HttpResponse.json({ success: false, errors: [] }, { status: 403 })
      if (
        resourceId &&
        collection === POLICIES &&
        request.method === 'GET' &&
        policyReadStatus !== 200
      )
        return new HttpResponse(null, { status: policyReadStatus })
      if (request.method === 'GET') {
        if (resourceId && !records.has(resourceId)) return new HttpResponse(null, { status: 404 })
        const value = resourceId ? records.get(resourceId) : [...records.values()]
        return HttpResponse.json(
          cfSuccess(
            collection === AUTOMATIONS
              ? { [resourceId ? 'automation' : 'automations']: value }
              : value
          )
        )
      }
      if (request.method === 'DELETE') {
        records.delete(resourceId!)
        return HttpResponse.json(cfSuccess({ id: resourceId }))
      }
      const input = (await request.json()) as Record<string, unknown>
      if (collection === WEBHOOKS && request.method === 'POST') {
        // ANS's check message: one attempt, and the create fails unless it gets a 2xx.
        const probe = await exports.default.fetch(
          new Request(input.url as string, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'cf-webhook-auth': input.secret as string
            },
            body: JSON.stringify({
              name: input.name,
              text: 'Hello World! This is a test message sent from https://cloudflare.com. If you can see this, your webhook is configured correctly.',
              ts: Math.floor(Date.now() / 1000),
              severity: 'INFO'
            })
          })
        )
        expect(probe.status).toBe(204)
        bootstrapCount++
      }
      const id = resourceId ?? crypto.randomUUID().replaceAll('-', '')
      const value = { ...input, id } as Resource
      // Like real ANS: a destination keeps the secret it was created with.
      if (collection === WEBHOOKS && request.method === 'PUT' && records.has(id))
        value.secret = records.get(id)!.secret
      records.set(id, value)
      return HttpResponse.json(
        cfSuccess(collection === AUTOMATIONS ? { automation: value } : { id })
      )
    })
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

async function issueOAuthToken(redirectUri: string) {
  const registration = await exports.default.fetch(
    new Request('https://mcp.cloudflare.com/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' })
    })
  )
  expect(registration.status).toBe(201)
  const client = (await registration.json()) as { client_id: string }
  const verifier = 'x'.repeat(43)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
  const helpers = getOAuthApi(
    {
      apiHandlers: { '/mcp': { fetch: () => new Response(null, { status: 404 }) } },
      defaultHandler: { fetch: () => new Response(null, { status: 404 }) },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      resourceMetadata: { resource: env.MCP_RESOURCE }
    },
    env
  )
  const authorize = new URL('https://mcp.cloudflare.com/authorize')
  authorize.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'user:read account:read',
    resource: env.MCP_RESOURCE,
    code_challenge: challenge,
    code_challenge_method: 'S256'
  }).toString()
  const request = await helpers.parseAuthRequest(new Request(authorize))
  const approved = await helpers.completeAuthorization({
    request,
    userId: 'events-user',
    scope: request.scope,
    metadata: {},
    props: {
      type: 'account_token',
      accessToken: token,
      account: { id: accountId, name: 'Events test' }
    }
  })
  const exchange = await exports.default.fetch(
    new Request('https://mcp.cloudflare.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: new URL(approved.redirectTo).searchParams.get('code')!,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: env.MCP_RESOURCE
      }).toString()
    })
  )
  expect(exchange.status).toBe(200)
  return { issued: (await exchange.json()) as { access_token: string }, helpers }
}

describe('MCP Events through the real Worker', () => {
  it('uses provider-issued credentials and stops when their grant is revoked', async () => {
    const { issued, helpers } = await issueOAuthToken('https://app.example.com/cb')
    const subscribed = await rpc('events/subscribe', params, issued.access_token)
    expect(subscribed.error).toBeUndefined()
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(1)

    // Neither the MCP token nor the upstream Cloudflare token is stored.
    const stored = await storedByServer()
    expect(stored).not.toContain(issued.access_token)
    expect(stored).not.toContain(token)

    // Revoking the grant blocks the next refresh; with no stored credential,
    // delivery continues only until the granted expiry.
    const summary = await helpers.unwrapToken(issued.access_token)
    await helpers.revokeGrant(summary!.grantId, summary!.userId)
    expect(
      (await rpc('events/subscribe', params, issued.access_token).catch(() => null))?.result
    ).toBeUndefined()
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(2)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(subscribed.result!.refreshBefore!) + 1)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(2)
  })
  it('advertises a catalogue of event types without creating resources', async () => {
    const capabilities = (await rpc('server/discover')).result?.capabilities
    expect(capabilities?.extensions).toMatchObject({
      'io.modelcontextprotocol/events': { listChanged: false },
      'io.modelcontextprotocol/skills': {}
    })
    expect(capabilities?.events).toEqual({ listChanged: false })
    const list = await rpc('events/list')
    // The fixture's one supported type has our own schema, which wins over the catalog's.
    const [issueEntry] = genericCatalog.result['Workers Observability']
    expect(list.result?.events).toEqual([
      expect.objectContaining({
        name: `cloudflare.alert.${issueEntry.type}`,
        payloadSchema: expect.objectContaining({
          required: expect.arrayContaining(['policy_id', 'alert_type', 'data'])
        })
      })
    ])
    expect(list.result?.events?.[0]).not.toMatchObject({ payloadSchema: issueEntry.payload_schema })
    expect(catalogDestinationTypes).toEqual(['generic'])
    expect(requests.every((request) => request.method === 'GET')).toBe(true)
  })

  it('subscribes, provisions real API shapes, delivers a signed event and unsubscribes', async () => {
    const subscribed = await rpc('events/subscribe', params)
    expect(subscribed.error).toBeUndefined()
    expect(subscribed.result?.id).toMatch(/^sub_[a-f0-9]{64}$/)
    expect(bootstrapCount).toBe(1)
    expect(verificationCount).toBe(1)
    const policy = [...records(POLICIES).values()][0]
    expect(policy.enabled).toBe(true)
    expect(JSON.stringify(policy)).not.toContain(signingSecret)
    expect(JSON.stringify(policy)).not.toContain(token)
    expect([...records(AUTOMATIONS).values()][0]).toMatchObject({
      service: 'checkout',
      afterOccurrences: 1,
      policyId: policy.id,
      enabled: true
    })
    const request = ansRequest()
    expect((await exports.default.fetch(request.clone())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
    expect(JSON.parse(deliveries[0].body)).toMatchObject({
      name: params.name,
      data: { data: { issue: { id: 'issue-1' } } },
      cursor: null
    })
    // The draft's unsubscribe sends delivery as `{ url }` alone.
    const delivery = { url: params.delivery.url }
    expect((await rpc('events/unsubscribe', { ...params, delivery })).error).toBeUndefined()
    expect((await rpc('events/unsubscribe', { ...params, delivery })).error).toBeUndefined()
    expect([...resources.values()].every((collection) => collection.size === 0)).toBe(true)
    // The destination is under five minutes old, so ANS retries until a missing record is believed.
    expect((await exports.default.fetch(request.clone())).status).toBe(503)
    expect(deliveries).toHaveLength(1)
  })

  it('records a subscribe, a list and an unsubscribe as mcp_events_call events', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await rpc('events/list')
    await rpc('events/subscribe', params)
    await rpc('events/unsubscribe', { ...params, delivery: { url: params.delivery.url } })
    const calls = dataPoints(write, 'mcp_events_call').map(({ blobs, doubles }) => ({
      method: blobs?.[3],
      client: blobs?.slice(4, 10),
      error: blobs?.slice(10, 12),
      eventName: blobs?.[12],
      doubles
    }))
    const client = ['cloudflare-mcp-tests', '1.0.0', null, '2026-07-28', 'codemode', 'direct']
    expect(calls).toEqual([
      { method: 'events/list', client, error: [null, null], eventName: null, doubles: [0, 0] },
      {
        method: 'events/subscribe',
        client,
        error: [null, null],
        eventName: params.name,
        doubles: [0, 0]
      },
      {
        method: 'events/unsubscribe',
        client,
        error: [null, null],
        eventName: params.name,
        doubles: [0, 0]
      }
    ])
  })

  it('records why an events method failed', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    rejectVerification = true
    await rpc('events/subscribe', params)
    rejectVerification = false
    await rpc('events/subscribe', { ...params, name: 'cloudflare.alert.http_alert_origin_error' })
    failNext = `POST ${AUTOMATIONS}`
    await rpc('events/subscribe', params)
    await rpc('events/subscribe', params)
    policyReadStatus = 403
    await rpc('events/subscribe', params)
    const failures = dataPoints(write, 'mcp_events_call')
      .filter(({ blobs }) => blobs?.[10])
      .map(({ blobs, doubles }) => ({
        kind: blobs?.[10],
        reason: blobs?.[11],
        eventName: blobs?.[12],
        doubles
      }))
    expect(failures).toEqual([
      {
        kind: 'callback_endpoint',
        reason: 'challenge_failed',
        eventName: params.name,
        doubles: [-32_027, 0]
      },
      {
        kind: 'not_found',
        reason: null,
        eventName: 'cloudflare.alert.http_alert_origin_error',
        doubles: [-32_023, 0]
      },
      { kind: 'api_error', reason: null, eventName: params.name, doubles: [-32_603, 503] },
      { kind: 'forbidden', reason: null, eventName: params.name, doubles: [-32_024, 403] }
    ])
  })

  it('records a delivered alert as an mcp_events_callback event', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const subscribed = await rpc('events/subscribe', params)
    write.mockClear()
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    const [callback, ...others] = dataPoints(write, 'mcp_events_callback')
    expect(others).toEqual([])
    expect(callback.blobs).toEqual([
      'cloudflare-api',
      '0.1.0',
      null,
      'delivered',
      null,
      'workers_observability_real_time_issue',
      subscribed.result?.id
    ])
    expect(callback.doubles?.slice(0, 2)).toEqual([204, 204])
    expect(callback.doubles?.[2]).toBeGreaterThanOrEqual(0)
  })

  it('records why a callback was refused or not delivered', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await rpc('events/subscribe', params)
    write.mockClear()
    const destination = [...records(WEBHOOKS).values()][0]
    const body = JSON.parse(await ansRequest(destination).text())
    const send = (override: Record<string, unknown>) =>
      exports.default.fetch(
        new Request(destination.url as string, {
          method: 'POST',
          headers: { 'cf-webhook-auth': destination.secret as string },
          body: JSON.stringify({ ...body, ...override })
        })
      )
    expect((await send({ policy_id: 'f'.repeat(32) })).status).toBe(403)
    expect((await send({ event_id: '' })).status).toBe(204)
    expect(deliveries).toEqual([])
    callbackStatus = 500
    expect((await send({})).status).toBe(503)
    const outcomes = dataPoints(write, 'mcp_events_callback').map(({ blobs, doubles }) => ({
      outcome: blobs?.[3],
      detail: blobs?.[4],
      status: doubles?.[0],
      subscriberStatus: doubles?.[1]
    }))
    expect(outcomes).toEqual([
      { outcome: 'mismatch', detail: 'policy_id', status: 403, subscriberStatus: 0 },
      { outcome: 'missing_event_id', detail: null, status: 204, subscriberStatus: 0 },
      { outcome: 'subscriber_error', detail: null, status: 503, subscriberStatus: 500 }
    ])
  })

  it('refreshes without duplicates and verifies a replacement signing key', async () => {
    const first = await rpc('events/subscribe', params)
    expect((await rpc('events/subscribe', params)).result?.id).toBe(first.result?.id)
    expect(verificationCount).toBe(1)
    const replacement = `whsec_${btoa('b'.repeat(32))}`
    validKeys = [replacement]
    expect(
      (
        await rpc('events/subscribe', {
          ...params,
          delivery: { ...params.delivery, secret: replacement }
        })
      ).result?.id
    ).toBe(first.result?.id)
    expect(verificationCount).toBe(2)
    // A new destination holds the new secret; the old one is gone, and the
    // policy points at the new one.
    expect([...resources.values()].every((collection) => collection.size === 1)).toBe(true)
    const [destination] = [...records(WEBHOOKS).values()]
    expect([...records(POLICIES).values()][0].mechanisms).toEqual({
      webhooks: [{ id: destination.id }]
    })
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
  })

  it('ignores a replaced destination that ANS still calls', async () => {
    await rpc('events/subscribe', params)
    const old = { ...[...records(WEBHOOKS).values()][0] }
    const replacement = `whsec_${btoa('b'.repeat(32))}`
    validKeys = [replacement]
    await rpc('events/subscribe', {
      ...params,
      delivery: { ...params.delivery, secret: replacement }
    })
    expect((await exports.default.fetch(ansRequest(old))).status).toBe(204)
    expect(deliveries).toHaveLength(0)
  })

  it("answers a new destination's check message without reading the record", async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await rpc('events/subscribe', params)
    expect(
      dataPoints(write, 'mcp_events_callback').map(({ blobs, doubles }) => [
        blobs?.[3],
        doubles?.[0]
      ])
    ).toEqual([['destination_check', 204]])
  })

  it("asks ANS to retry while a new subscription's record catches up", async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const { result } = await rpc('events/subscribe', params)
    const key = `mcp-events:subscription:${result!.id}`
    const saved = (await env.OAUTH_KV.get(key))!
    // KV can answer "no record" for a minute or more where the key was read before it was written.
    await env.OAUTH_KV.delete(key)
    write.mockClear()
    expect((await exports.default.fetch(ansRequest())).status).toBe(503)
    expect(deliveries).toHaveLength(0)
    await env.OAUTH_KV.put(key, saved)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
    // Long after the destination was made, a missing record means the subscription ended.
    await env.OAUTH_KV.delete(key)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
    expect(
      dataPoints(write, 'mcp_events_callback').map(({ blobs, doubles }) => [
        blobs?.[3],
        doubles?.[0]
      ])
    ).toEqual([
      ['record_pending', 503],
      ['delivered', 204],
      ['no_subscription', 204]
    ])
  })

  it('asks ANS to retry a new signing secret while the record catches up', async () => {
    const { result } = await rpc('events/subscribe', params)
    const key = `mcp-events:subscription:${result!.id}`
    const before = (await env.OAUTH_KV.get(key))!
    const old = { ...[...records(WEBHOOKS).values()][0] }
    const replacement = `whsec_${btoa('b'.repeat(32))}`
    validKeys = [replacement]
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
    await rpc('events/subscribe', {
      ...params,
      delivery: { ...params.delivery, secret: replacement }
    })
    const after = (await env.OAUTH_KV.get(key))!
    // A location that read the record before the refresh still has the old one.
    await env.OAUTH_KV.put(key, before)
    expect((await exports.default.fetch(ansRequest())).status).toBe(503)
    expect(deliveries).toHaveLength(0)
    await env.OAUTH_KV.put(key, after)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect((await exports.default.fetch(ansRequest(old))).status).toBe(204)
    expect(deliveries).toHaveLength(1)
  })

  it('reuses the destination when a refresh keeps the same signing secret', async () => {
    await rpc('events/subscribe', params)
    const [before] = [...records(WEBHOOKS).values()]
    bootstrapCount = 0
    await rpc('events/subscribe', params)
    expect([...records(WEBHOOKS).values()].map(({ id }) => id)).toEqual([before.id])
    expect(bootstrapCount).toBe(0)
  })

  it('recreates a destination deleted outside MCP Events when a refresh keeps the signing secret', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const subscribed = await rpc('events/subscribe', params)
    const [deleted] = [...records(WEBHOOKS).values()]
    records(WEBHOOKS).delete(deleted.id)
    write.mockClear()
    const refreshed = await rpc('events/subscribe', params)
    expect(refreshed.error).toBeUndefined()
    expect(refreshed.result?.id).toBe(subscribed.result?.id)
    const [created] = [...records(WEBHOOKS).values()]
    expect(created.id).not.toBe(deleted.id)
    expect([...records(POLICIES).values()][0].mechanisms).toEqual({
      webhooks: [{ id: created.id }]
    })
    expect(
      dataPoints(write, 'mcp_events_callback').map(({ blobs, doubles }) => [
        blobs?.[3],
        doubles?.[0]
      ])
    ).toEqual([['destination_check', 204]])
    expect((await exports.default.fetch(ansRequest(created))).status).toBe(204)
    expect(deliveries).toHaveLength(1)
  })

  it('returns transient failures to ANS and preserves event identity on redelivery', async () => {
    await rpc('events/subscribe', params)
    callbackStatus = 429
    expect((await exports.default.fetch(ansRequest())).status).toBe(503)
    expect(deliveries).toHaveLength(1)
    callbackStatus = 204
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(2)
    expect(deliveries[1].body).toBe(deliveries[0].body)
  })

  it('rejects failed verification before creating ANS resources', async () => {
    rejectVerification = true
    const failed = await rpc('events/subscribe', params)
    expect(failed.error?.code).toBe(-32027)
    expect(failed.error?.data).toEqual({ reason: 'challenge_failed' })
    expect([...resources.values()].every((collection) => collection.size === 0)).toBe(true)
  })

  it("gives ChatGPT the earlier draft's error codes", async () => {
    const { issued } = await issueOAuthToken(
      'https://chatgpt.com/connector_platform_oauth_redirect'
    )
    const unknown = await rpc(
      'events/subscribe',
      { ...params, name: 'cloudflare.alert.http_alert_origin_error' },
      issued.access_token
    )
    expect(unknown.error).toMatchObject({ code: -32011, data: { kind: 'event' } })
    rejectVerification = true
    const failed = await rpc('events/subscribe', params, issued.access_token)
    expect(failed.error).toMatchObject({ code: -32015, data: { reason: 'challenge_failed' } })
  })

  it('recovers partial provisioning on the next subscribe', async () => {
    failNext = `POST ${AUTOMATIONS}`
    expect((await rpc('events/subscribe', params)).error).toBeDefined()
    expect([...records(POLICIES).values()][0].enabled).toBe(false)
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect([...resources.values()].every((collection) => collection.size === 1)).toBe(true)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
  })

  it('stops after expiry without a background scheduler', async () => {
    const result = await rpc('events/subscribe', params)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(result.result!.refreshBefore!) + 1)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(0)
  })

  it('keeps delivering after a refresh extends the subscription past its first expiry', async () => {
    const initial = await rpc('events/subscribe', { ...params, ttlMs: 10 * 60_000 })
    const firstExpiry = Date.parse(initial.result!.refreshBefore!)
    // Refresh shortly before expiry, with a longer lifetime.
    vi.spyOn(Date, 'now').mockReturnValue(firstExpiry - 60_000)
    const refreshed = await rpc('events/subscribe', { ...params, ttlMs: 30 * 60_000 })
    expect(Date.parse(refreshed.result!.refreshBefore!)).toBeGreaterThan(firstExpiry)
    // Past the first expiry: the destination never changed, but the KV record did.
    vi.spyOn(Date, 'now').mockReturnValue(firstExpiry + 60_000)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
  })

  it('stops forwarding on unsubscribe even when ANS cleanup fails', async () => {
    await rpc('events/subscribe', params)
    const destination = [...records(WEBHOOKS).values()][0]
    failNext = `DELETE ${AUTOMATIONS}`
    const { secret: _secret, ...delivery } = params.delivery
    expect((await rpc('events/unsubscribe', { ...params, delivery })).error).toBeDefined()
    expect([...records(POLICIES).values()][0].enabled).toBe(false)
    expect((await exports.default.fetch(ansRequest(destination))).status).toBe(503)
    expect(deliveries).toHaveLength(0)
  })

  it('keeps delivering when a token that may not manage the subscription unsubscribes', async () => {
    await rpc('events/subscribe', params)
    const { secret: _secret, ...delivery } = params.delivery
    const unsubscribe = { ...params, delivery }
    // It may read the policy but not change it, then not even read it.
    expect((await rpc('events/unsubscribe', unsubscribe, readOnlyToken)).error?.code).toBe(-32024)
    policyReadStatus = 403
    expect((await rpc('events/unsubscribe', unsubscribe, readOnlyToken)).error?.code).toBe(-32024)
    expect([...records(POLICIES).values()][0].enabled).toBe(true)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
  })

  it('stores no token or signing secret; only ANS holds the sealed secret', async () => {
    await rpc('events/subscribe', params)
    const stored = await storedByServer()
    expect(stored).toContain('signingSecretHash')
    expect(stored).not.toContain(signingSecret)
    expect(stored).not.toContain(signingSecret.slice('whsec_'.length))
    expect(stored).not.toContain(token)
    const { keys } = await env.OAUTH_KV.list({ prefix: 'mcp-events:' })
    expect(keys.map(({ name }) => name)).toEqual([
      expect.stringMatching(/^mcp-events:subscription:sub_/)
    ])
    // The signing secret travels only inside the ANS destination secret.
    expect(String([...records(WEBHOOKS).values()][0].secret)).not.toContain(signingSecret)
  })

  it('drops a delivery the receiver rejects with 410 but keeps the subscription', async () => {
    await rpc('events/subscribe', params)
    callbackStatus = 410
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect([...records(POLICIES).values()][0].enabled).toBe(true)
    callbackStatus = 204
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(2)
  })

  it('re-checks access on refresh and stops delivering at expiry once it fails', async () => {
    const subscribed = await rpc('events/subscribe', params)
    policyReadStatus = 403
    expect((await rpc('events/subscribe', params)).error?.code).toBe(-32024)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(subscribed.result!.refreshBefore!) + 1)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(0)
  })

  it('does not extend delivery when a token that may only read refreshes', async () => {
    const subscribed = await rpc('events/subscribe', params)
    const refresh = { ...params, ttlMs: 60 * 60_000 }
    expect((await rpc('events/subscribe', refresh, readOnlyToken)).error?.code).toBe(-32024)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(subscribed.result!.refreshBefore!) + 1)
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(deliveries).toHaveLength(0)
  })

  it('forwards an alert without calling the Cloudflare API', async () => {
    await rpc('events/subscribe', params)
    requests.length = 0
    expect((await exports.default.fetch(ansRequest())).status).toBe(204)
    expect(requests).toHaveLength(0)
    expect(deliveries).toHaveLength(1)
  })

  it('rejects another account and forged ingress credentials', async () => {
    expect(
      (
        await rpc('events/subscribe', {
          ...params,
          arguments: { ...params.arguments, account_id: 'b'.repeat(32) }
        })
      ).error
    ).toBeDefined()
    await rpc('events/subscribe', params)
    const request = ansRequest()
    request.headers.set('cf-webhook-auth', 'forged')
    expect((await exports.default.fetch(request)).status).toBe(401)
    expect(
      (await exports.default.fetch(ansRequest(undefined, { account_id: 'b'.repeat(32) }))).status
    ).toBe(403)
    expect(deliveries).toHaveLength(0)
  })

  it('serializes overlapping local subscriptions and keeps one resource set', async () => {
    const results = await Promise.all([
      rpc('events/subscribe', params),
      rpc('events/subscribe', params)
    ])
    expect(results[0].result?.id).toBeTruthy()
    expect(results[1].result?.id).toBe(results[0].result?.id)
    expect([...resources.values()].every((collection) => collection.size === 1)).toBe(true)
  })

  it('accepts the draft subscribe fields and clamps the requested lifetime', async () => {
    const result = await rpc('events/subscribe', {
      ...params,
      cursor: 'opaque-cursor',
      maxAgeMs: 300_000,
      ttlMs: 1
    })
    expect(result.error).toBeUndefined()
    expect(result.result).toMatchObject({ cursor: null, truncated: false })
  })

  it('answers unknown events with NotFound before provisioning', async () => {
    const result = await rpc('events/subscribe', {
      ...params,
      name: 'cloudflare.alert.http_alert_origin_error'
    })
    expect(result.error?.code).toBe(-32023)
    expect(result.error?.data).toEqual({ kind: 'event' })
    expect([...resources.values()].every((collection) => collection.size === 0)).toBe(true)
  })

  it('describes the event with a schema ChatGPT accepts', async () => {
    const list = await rpc('events/list')
    const [event] = (list.result?.events ?? []) as Array<{
      inputSchema: Record<string, unknown>
      payloadSchema: Record<string, unknown>
    }>
    for (const schema of [event.inputSchema, event.payloadSchema]) {
      expect(schema.type).toBe('object')
      for (const key of ['$schema', 'oneOf', 'anyOf', 'allOf', 'not'])
        expect(schema).not.toHaveProperty(key)
    }
  })

  it('notifies on new issues when no trigger is given', async () => {
    const { afterOccurrences: _trigger, ...args } = params.arguments
    expect((await rpc('events/subscribe', { ...params, arguments: args })).error).toBeUndefined()
    expect([...records(AUTOMATIONS).values()][0]).toMatchObject({ afterOccurrences: 1 })
  })

  it('rejects invalid trigger combinations before provisioning', async () => {
    for (const args of [
      { ...params.arguments, afterInactivitySeconds: 3600 },
      { account_id: accountId, filters: { services: ['checkout'] } }
    ]) {
      expect((await rpc('events/subscribe', { ...params, arguments: args })).error?.code).toBe(
        -32602
      )
    }
    expect([...resources.values()].every((collection) => collection.size === 0)).toBe(true)
  })

  it('refuses to refresh when stored policy metadata is changed', async () => {
    await rpc('events/subscribe', params)
    const policy = [...records(POLICIES).values()][0]
    policy.description = 'changed'
    expect((await rpc('events/subscribe', params)).error).toBeDefined()
  })

  it('never follows a callback redirect', async () => {
    await rpc('events/subscribe', params)
    server.use(
      http.post(
        callbackUrl,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { Location: 'https://127.0.0.1/private' }
          })
      )
    )
    expect((await exports.default.fetch(ansRequest())).status).toBe(503)
    expect(deliveries).toHaveLength(0)
  })
})

describe('sweeping expired subscriptions', () => {
  const unsubscribeParams = (url: string) => ({
    name: params.name,
    arguments: params.arguments,
    delivery: { url }
  })

  it('removes an expired subscription when the same principal subscribes again', async () => {
    const log = vi.spyOn(console, 'log')
    const first = await rpc('events/subscribe', params)
    const destination = { ...[...records(WEBHOOKS).values()][0] }
    const firstPolicyId = [...records(POLICIES).values()][0].id
    moveClockTo(Date.parse(first.result!.refreshBefore!) + SWEEP_GRACE_MS)
    const second = await rpc('events/subscribe', {
      ...params,
      delivery: { ...params.delivery, url: otherCallbackUrl }
    })
    expect(second.error).toBeUndefined()
    expect(await awaitSweepLog(log)).toEqual({
      candidates: 1,
      expired: 1,
      removed: 1,
      failed: 0,
      unreadable: 0,
      foreign: 0
    })
    expect([...records(POLICIES).values()].map(({ name }) => name)).toEqual([
      managedName(second.result!.id!)
    ])
    expect([...resources.values()].every((collection) => collection.size === 1)).toBe(true)
    expect([...records(POLICIES).values()][0].enabled).toBe(true)
    const ended = await exports.default.fetch(ansRequest(destination, { policy_id: firstPolicyId }))
    expect(ended.status).toBe(204)
    expect(deliveries).toHaveLength(0)
  })

  it('leaves what it cannot prove is expired and owned by the caller', async () => {
    const log = vi.spyOn(console, 'log')
    const withinGrace = await rpc('events/subscribe', params)
    const expiry = Date.parse(withinGrace.result!.refreshBefore!)
    moveClockTo(expiry + SWEEP_GRACE_MS - 1)
    const foreign = await seedSubscription(1, { principal: 'account:someone-else', expiresAt: 1 })
    const unreadable = await seedSubscription(2, { expiresAt: 1, description: 'not encrypted' })
    const otherName = await seedSubscription(3, { expiresAt: 1, name: 'MCP Events other' })
    const uppercase = await seedSubscription(4, {
      expiresAt: 1,
      name: `MCP Events ${'SUB_'.padEnd(68, 'A')}`
    })
    const current = await rpc('events/subscribe', {
      ...params,
      delivery: { ...params.delivery, url: otherCallbackUrl }
    })
    expect(current.error).toBeUndefined()
    expect(await awaitSweepLog(log)).toEqual({
      candidates: 3,
      expired: 0,
      removed: 0,
      failed: 0,
      unreadable: 1,
      foreign: 1
    })
    for (const seeded of [foreign, unreadable, otherName, uppercase]) {
      expect(isSeeded(seeded)).toEqual([true, true, true])
    }
    expect(records(POLICIES).size).toBe(6)
  })

  it('also sweeps on unsubscribe', async () => {
    const log = vi.spyOn(console, 'log')
    const first = await rpc('events/subscribe', params)
    moveClockTo(Date.parse(first.result!.refreshBefore!) + SWEEP_GRACE_MS)
    const result = await rpc('events/unsubscribe', unsubscribeParams(otherCallbackUrl))
    expect(result.error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ candidates: 1, expired: 1, removed: 1 })
    expect([...resources.values()].every((collection) => collection.size === 0)).toBe(true)
  })

  it('does not sweep when the call fails', async () => {
    const log = vi.spyOn(console, 'log')
    const seeded = await seedSubscription(1, { expiresAt: 1 })
    rejectVerification = true
    expect((await rpc('events/subscribe', params)).error?.code).toBe(-32027)
    failNext = `GET ${POLICIES}`
    expect((await rpc('events/unsubscribe', unsubscribeParams(callbackUrl))).error).toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(log.mock.calls.some(([value]) => String(value).includes('mcp_events_sweep'))).toBe(false)
    expect(isSeeded(seeded)).toEqual([true, true, true])
  })

  it('keeps going when one removal fails, and still answers the call', async () => {
    const log = vi.spyOn(console, 'log')
    const older = await seedSubscription(1, { expiresAt: 1_000 })
    const newer = await seedSubscription(2, { expiresAt: 2_000 })
    failNext = `DELETE ${AUTOMATIONS}`
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ expired: 2, removed: 1, failed: 1 })
    expect(isSeeded(older)).toEqual([true, true, true])
    expect(records(POLICIES).get(older.policyId)!.enabled).toBe(false)
    expect(isSeeded(newer)).toEqual([false, false, false])
  })

  it('removes at most ten per call, oldest first, and the rest on the next call', async () => {
    const log = vi.spyOn(console, 'log')
    const seeded: Array<SeededSubscription> = []
    for (let n = 1; n <= MOST_REMOVED_PER_SWEEP + 2; n++) {
      seeded.push(await seedSubscription(n, { expiresAt: n * 1_000 }))
    }
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ candidates: 12, expired: 12, removed: 10 })
    expect(seeded.map((subscription) => isSeeded(subscription)[0])).toEqual([
      ...Array(MOST_REMOVED_PER_SWEEP).fill(false),
      true,
      true
    ])
    const listings = (path: string) =>
      requests.filter((request) => request.method === 'GET' && request.path === path).length
    // The subscribe itself reads automations twice and destinations once.
    expect([listings(AUTOMATIONS), listings(WEBHOOKS)]).toEqual([3, 2])
    log.mockClear()
    moveClockTo(Date.now() + SWEEP_COOLDOWN_MS)
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ candidates: 2, removed: 2 })
    expect(records(POLICIES).size).toBe(1)
  })

  it('sweeps an account at most once per cooldown for the same principal', async () => {
    const log = vi.spyOn(console, 'log')
    const start = Date.now()
    moveClockTo(start)
    const first = await seedSubscription(1, { expiresAt: 1_000 })
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ removed: 1 })
    expect(isSeeded(first)).toEqual([false, false, false])
    log.mockClear()
    const second = await seedSubscription(2, { expiresAt: 1_000 })
    moveClockTo(start + SWEEP_COOLDOWN_MS - 1)
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(log.mock.calls.some(([value]) => String(value).includes('mcp_events_sweep'))).toBe(false)
    expect(isSeeded(second)).toEqual([true, true, true])
    moveClockTo(start + SWEEP_COOLDOWN_MS)
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ removed: 1 })
    expect(isSeeded(second)).toEqual([false, false, false])
  })

  it('finishes a removal cut short on the next sweep, since the policy goes last', async () => {
    const log = vi.spyOn(console, 'log')
    const seeded = await seedSubscription(1, { expiresAt: 1_000 })
    failNext = `DELETE ${WEBHOOKS}`
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ removed: 0, failed: 1 })
    expect(isSeeded(seeded)).toEqual([true, true, false])
    expect(records(POLICIES).get(seeded.policyId)!.enabled).toBe(false)
    log.mockClear()
    moveClockTo(Date.now() + SWEEP_COOLDOWN_MS)
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ expired: 1, removed: 1 })
    expect(isSeeded(seeded)).toEqual([false, false, false])
  })

  it('leaves a subscription a refresh extended after the sweep listed it', async () => {
    const log = vi.spyOn(console, 'log')
    const seeded = await seedSubscription(1, { expiresAt: 1_000 })
    const refreshed = await encryptState(env, `policy:${seeded.id}`, {
      version: 2,
      id: seeded.id,
      principal: `account:${accountId}`,
      params: { name: params.name, arguments: params.arguments, delivery: { url: callbackUrl } },
      signingSecretHash: '0'.repeat(64),
      webhookId: seeded.webhookId,
      expiresAt: Date.now() + 60_000,
      verifiedUntil: 0
    })
    server.use(
      http.get(`${API_BASE}/accounts/${accountId}/alerting/v3/policies/${seeded.policyId}`, () =>
        HttpResponse.json(
          cfSuccess({ ...records(POLICIES).get(seeded.policyId), description: refreshed })
        )
      )
    )
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ expired: 1, removed: 0, failed: 0 })
    expect(isSeeded(seeded)).toEqual([true, true, true])
  })

  it('skips a subscription someone else already removed', async () => {
    const log = vi.spyOn(console, 'log')
    const seeded = await seedSubscription(1, { expiresAt: 1_000 })
    server.use(
      http.get(
        `${API_BASE}/accounts/${accountId}/alerting/v3/policies/${seeded.policyId}`,
        () => new HttpResponse(null, { status: 404 })
      )
    )
    expect((await rpc('events/subscribe', params)).error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ expired: 1, removed: 0, failed: 0 })
  })
})

describe('stepping up OAuth scopes', () => {
  const BASELINE = ['user:read', 'account:read']
  const WRITE_SCOPES = ['notifications.write', 'workers-observability.write']
  const unsubscribeParams = { ...params, delivery: { url: callbackUrl } }

  beforeEach(() => {
    // The pinned spec's permissions decide which scopes are asked for.
    setSpecArtifacts()
  })

  /** Cloudflare refusing the OAuth connection's requests, every one or those `refuses` picks. */
  function refuseOAuth(
    refuses: (request: { method: string; url: string }) => boolean = () => true
  ) {
    server.use(
      http.all(`${API_BASE}/accounts/${accountId}/*`, ({ request }) => {
        if (request.headers.get('Authorization') !== `Bearer ${oauthUpstreamToken}`) return
        if (!refuses(request)) return
        return HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      })
    )
  }

  function connect(scopes: ReadonlyArray<string>, redirectUri?: string) {
    return connectWithOAuth(scopes, { id: accountId, name: 'Events test' }, undefined, redirectUri)
  }

  function expectChallenge(response: Response, scopes: ReadonlyArray<string>) {
    expect(response.status).toBe(403)
    const challenge = response.headers.get('WWW-Authenticate') ?? ''
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain(`scope="${scopes.join(' ')}"`)
  }

  it('knows every request each method sends', async () => {
    const sent: Array<[string, string | undefined]> = []
    server.use(
      http.all(`${API_BASE}/accounts/${accountId}/*`, ({ request }) => {
        const path = new URL(request.url).pathname.slice('/client/v4'.length)
        const template = findOperation(getPermissionPaths(), request.method, path)?.template
        sent.push([request.method, template])
      })
    )
    const run = async (method: EventsMethod, input?: Record<string, unknown>) => {
      sent.length = 0
      expect((await rpc(method, input)).error).toBeUndefined()
      return [...new Set(sent.map((request) => request.join(' ')))].sort()
    }
    const needs = (method: EventsMethod) =>
      EVENTS_METHOD_NEEDS[method].requests.map((request) => request.join(' ')).sort()

    expect(await run('events/list')).toEqual(needs('events/list'))
    const subscribed = await run('events/subscribe', params)
    const otherSecret = `whsec_${btoa('b'.repeat(32))}`
    validKeys = [otherSecret]
    const delivery = { ...params.delivery, secret: otherSecret }
    const refreshed = await run('events/subscribe', { ...params, delivery })
    expect([...new Set([...subscribed, ...refreshed])].sort()).toEqual(needs('events/subscribe'))
    expect(await run('events/unsubscribe', unsubscribeParams)).toEqual(needs('events/unsubscribe'))
  })

  it('asks a connection without the write scopes for every one subscribe needs, at once', async () => {
    const token = await connect(BASELINE)
    refuseOAuth()
    expectChallenge(
      await exports.default.fetch(modernMcpRequest(token, 'events/subscribe', params)),
      [...BASELINE, ...WRITE_SCOPES]
    )
  })

  it('asks for the scope unsubscribe needs as well', async () => {
    const token = await connect(BASELINE)
    refuseOAuth()
    expectChallenge(
      await exports.default.fetch(modernMcpRequest(token, 'events/unsubscribe', unsubscribeParams)),
      [...BASELINE, ...WRITE_SCOPES]
    )
  })

  it('keeps the scopes the connection holds and asks only for the ones it lacks', async () => {
    const token = await connect([...BASELINE, 'notifications.write'])
    refuseOAuth(({ url }) => new URL(url).pathname.includes(AUTOMATIONS))
    expectChallenge(
      await exports.default.fetch(modernMcpRequest(token, 'events/subscribe', params)),
      [...BASELINE, 'notifications.write', 'workers-observability.write']
    )
  })

  it('asks a read-only connection for both write scopes before creating anything', async () => {
    const readScopes = ['notifications.read', 'workers-observability.read']
    const token = await connect([...BASELINE, ...readScopes])
    refuseOAuth(({ method }) => method !== 'GET')
    expectChallenge(
      await exports.default.fetch(modernMcpRequest(token, 'events/subscribe', params)),
      [...BASELINE, ...readScopes, ...WRITE_SCOPES]
    )
    expect(requests.map(({ method }) => method)).toContain('GET')
    expect([...resources.values()].every((collection) => collection.size === 0)).toBe(true)
  })

  it('challenges a 2025-era request too', async () => {
    const token = await connect(BASELINE)
    refuseOAuth()
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          Host: 'mcp.cloudflare.com',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe', params })
      })
    )
    expectChallenge(response, [...BASELINE, ...WRITE_SCOPES])
  })

  it('puts the challenge in the error data with scopeChallenge=tool', async () => {
    const token = await connect(BASELINE)
    refuseOAuth()
    const response = await exports.default.fetch(
      modernMcpRequest(token, 'events/subscribe', params, {
        url: `${MCP_URL}?scopeChallenge=tool`
      })
    )
    expect(response.status).toBe(200)
    const { error } = (await response.json()) as RpcResponse
    expect(error).toMatchObject({ code: -32024, data: { reason: expect.any(String) } })
    const [challenge] = error?.data?.['mcp/www_authenticate'] as Array<string>
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain(`scope="${[...BASELINE, ...WRITE_SCOPES].join(' ')}"`)
  })

  it("puts the challenge in ChatGPT's error data with the draft's code", async () => {
    const token = await connect(BASELINE, 'https://chatgpt.com/connector_platform_oauth_redirect')
    refuseOAuth()
    const response = await exports.default.fetch(
      modernMcpRequest(token, 'events/subscribe', params)
    )
    expect(response.status).toBe(200)
    const { error } = (await response.json()) as RpcResponse
    expect(error?.code).toBe(-32012)
    expect(error?.data?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining('error="insufficient_scope"')
    ])
  })

  it('does not challenge a connection that holds the scopes Cloudflare still refuses', async () => {
    const token = await connect([...BASELINE, ...WRITE_SCOPES])
    refuseOAuth()
    const response = await exports.default.fetch(
      modernMcpRequest(token, 'events/subscribe', params)
    )
    expect(response.status).toBe(200)
    const { error } = (await response.json()) as RpcResponse
    expect(error?.code).toBe(-32024)
    expect(error?.data).not.toHaveProperty('mcp/www_authenticate')
  })

  it('never challenges a direct credential', async () => {
    await rpc('events/subscribe', params)
    const response = await exports.default.fetch(
      modernMcpRequest(readOnlyToken, 'events/unsubscribe', unsubscribeParams)
    )
    expect(response.status).toBe(200)
    const { error } = (await response.json()) as RpcResponse
    expect(error?.code).toBe(-32024)
    expect(error?.data).not.toHaveProperty('mcp/www_authenticate')
  })
})

const vegaRequests = () => requests.filter(({ path }) => path.startsWith(AUTOMATIONS))
const nothingProvisioned = () =>
  [...resources.values()].every((collection) => collection.size === 0)

describe('Tunnel event subscriptions', () => {
  const updateName = 'cloudflare.alert.tunnel_update_event'
  const healthName = 'cloudflare.alert.tunnel_health_event'
  const tunnelId = '11111111-2222-4333-8444-555555555555'
  const down = 'TUNNEL_STATUS_TYPE_DOWN'
  const filters = { tunnel_id: [tunnelId], new_status: [down] }
  const tunnelParams = {
    name: healthName,
    arguments: { account_id: accountId, filters },
    delivery: params.delivery
  }
  const stringArray = { type: 'array', items: { type: 'string' } }
  const tunnelEntries = [
    {
      display_name: 'Tunnel update',
      type: 'tunnel_update_event',
      description: 'A tunnel was created, changed or deleted',
      filter_options: [],
      filters_schema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      display_name: 'Tunnel health',
      type: 'tunnel_health_event',
      description: 'A tunnel changed health status',
      filter_options: [],
      filters_schema: {
        type: 'object',
        properties: { tunnel_id: stringArray, new_status: stringArray },
        additionalProperties: false
      }
    }
  ]
  const catalogPath = `${API_BASE}/accounts/${accountId}/alerting/v3/available_alerts`
  const automationsPath = `${API_BASE}/accounts/${accountId}${AUTOMATIONS}`

  function useCatalog(entries: Array<object> = tunnelEntries) {
    server.use(
      http.get(catalogPath, () =>
        HttpResponse.json({
          ...genericCatalog,
          result: { ...genericCatalog.result, 'Cloudflare Tunnel': entries }
        })
      )
    )
  }
  function forbidVega() {
    server.use(http.all(automationsPath, () => HttpResponse.json(cfError([]), { status: 403 })))
  }
  function tunnelAlert(overrides: Record<string, string | undefined> = {}) {
    return ansRequest(undefined, {
      text: 'Tunnel is down',
      alert_type: 'tunnel_health_event',
      account_id: accountId,
      data: { tunnel_id: tunnelId, new_status: down },
      ...overrides
    })
  }

  beforeEach(() => useCatalog())

  it('lists both types when Vega is forbidden, without the Workers one', async () => {
    forbidVega()
    const { result } = await rpc('events/list')
    const payloadSchema = expect.objectContaining({
      required: expect.arrayContaining(['policy_id', 'alert_type'])
    })
    expect(result?.events).toHaveLength(2)
    expect(result?.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: updateName, payloadSchema }),
        expect.objectContaining({
          name: healthName,
          payloadSchema,
          inputSchema: expect.objectContaining({
            properties: expect.objectContaining({
              filters: expect.objectContaining({
                properties: {
                  tunnel_id: expect.objectContaining({
                    description: expect.stringContaining('UUID')
                  }),
                  new_status: expect.objectContaining({
                    description: expect.stringContaining(down)
                  })
                }
              })
            })
          })
        })
      ])
    )
  })

  it('keeps Tunnel events when Vega fails, but reports the failure for a Workers-only catalog', async () => {
    server.use(http.get(automationsPath, () => HttpResponse.json(cfError([]), { status: 503 })))
    const partial = await rpc('events/list')
    expect(partial.result?.events).toEqual([
      expect.objectContaining({ name: updateName }),
      expect.objectContaining({ name: healthName })
    ])

    useCatalog([])
    const failed = await rpc('events/list')
    expect(failed.error).toMatchObject({ code: -32_603, data: { status: 503 } })
  })

  it('moves to the next page of accounts only while a page offers nothing', async () => {
    const bearer = await connectWithOAuth(['user:read', 'account:read', 'notifications.write'], {
      id: accountId,
      name: 'First'
    })
    const second = 'b'.repeat(32)
    forbidVega()
    server.use(
      http.get(`${API_BASE}/accounts`, ({ request }) => {
        const page = new URL(request.url).searchParams.get('page')
        return HttpResponse.json({
          ...cfSuccess([{ id: page === '1' ? accountId : second }]),
          result_info: { total_pages: 3 }
        })
      }),
      http.get(catalogPath, () => HttpResponse.json(cfError([]), { status: 403 })),
      http.get(`${API_BASE}/accounts/${second}/alerting/v3/available_alerts`, () =>
        HttpResponse.json(cfSuccess({ Tunnel: tunnelEntries }))
      )
    )
    const first = await rpc('events/list', {}, bearer)
    expect(first.result?.events).toEqual([])
    expect(first.result?.nextCursor).toBe('2')
    const last = await rpc('events/list', { cursor: first.result?.nextCursor }, bearer)
    expect(last.result?.events).toEqual([
      expect.objectContaining({ name: updateName }),
      expect.objectContaining({ name: healthName })
    ])
    expect(last.result?.nextCursor).toBeUndefined()
  })

  it("lists the union of a page's accounts once each, reading five catalogs at a time", async () => {
    const bearer = await connectWithOAuth(['user:read', 'account:read', 'notifications.write'], {
      id: accountId,
      name: 'First'
    })
    const ids = [accountId, ...[...'bcdef0'].map((letter) => letter.repeat(32))]
    const last = ids.at(-1)
    const catalogReads: Array<string> = []
    let inFlight = 0
    let mostInFlight = 0
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json({
          ...cfSuccess(ids.map((id) => ({ id }))),
          result_info: { total_pages: 2 }
        })
      ),
      http.get(`${API_BASE}/accounts/:account/alerting/v3/available_alerts`, async ({ params }) => {
        catalogReads.push(String(params.account))
        mostInFlight = Math.max(mostInFlight, ++inFlight)
        await new Promise((resolve) => setTimeout(resolve, 20))
        inFlight--
        const health = params.account === last ? [tunnelEntries[1]] : []
        return HttpResponse.json(cfSuccess({ Tunnel: [tunnelEntries[0], ...health] }))
      })
    )
    const listed = await rpc('events/list', {}, bearer)
    expect(listed.error).toBeUndefined()
    expect(listed.result?.events).toEqual([
      expect.objectContaining({ name: updateName }),
      expect.objectContaining({ name: healthName })
    ])
    expect(listed.result?.nextCursor).toBeUndefined()
    expect(catalogReads.sort()).toEqual([...ids].sort())
    expect(mostInFlight).toBe(5)
  })

  it("lists other accounts' types when one account's catalog fails, and fails when none is left", async () => {
    const bearer = await connectWithOAuth(['user:read', 'account:read', 'notifications.write'], {
      id: accountId,
      name: 'First'
    })
    const second = 'b'.repeat(32)
    const warn = vi.spyOn(console, 'warn')
    let secondOffers = true
    forbidVega()
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json({
          ...cfSuccess([{ id: accountId }, { id: second }]),
          result_info: { total_pages: 1 }
        })
      ),
      http.get(catalogPath, () => HttpResponse.json(cfError([]), { status: 500 })),
      http.get(`${API_BASE}/accounts/${second}/alerting/v3/available_alerts`, () =>
        HttpResponse.json(cfSuccess(secondOffers ? { Tunnel: tunnelEntries } : {}))
      )
    )
    const partial = await rpc('events/list', {}, bearer)
    expect(partial.error).toBeUndefined()
    expect(partial.result?.events).toEqual([
      expect.objectContaining({ name: updateName }),
      expect.objectContaining({ name: healthName })
    ])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"mcp_events_list_partial"'))
    secondOffers = false
    const failed = await rpc('events/list', {}, bearer)
    expect(failed.error).toBeDefined()
    expect(failed.result).toBeUndefined()
  })

  it('lists newly offered catalog types, without monitors', async () => {
    useCatalog([
      ...tunnelEntries,
      {
        display_name: 'Health check status',
        type: 'health_check_status_notification',
        description: 'A health check changed status',
        filter_options: [],
        filters_schema: {
          type: 'object',
          properties: { status: stringArray },
          required: ['status'],
          additionalProperties: false
        }
      },
      { ...tunnelEntries[0], type: 'http_alert_origin_error' }
    ])
    const names = (await rpc('events/list')).result?.events?.map(
      (event) => (event as { name: string }).name
    )
    expect(names).toContain('cloudflare.alert.health_check_status_notification')
    expect(names).not.toContain('cloudflare.alert.http_alert_origin_error')
    const subscribed = await rpc('events/subscribe', {
      name: 'cloudflare.alert.health_check_status_notification',
      arguments: { account_id: accountId, filters: { status: ['Unhealthy'] } },
      delivery: params.delivery
    })
    expect(subscribed.error).toBeUndefined()
    expect([...records(POLICIES).values()]).toMatchObject([
      { alert_type: 'health_check_status_notification', filters: { status: ['Unhealthy'] } }
    ])
  })

  function rejectPolicyCreation() {
    server.use(
      http.post(`${API_BASE}/accounts/${accountId}${POLICIES}`, () =>
        HttpResponse.json(
          cfError([{ code: 17_101, message: 'filters.tunnel_id: invalid value' }]),
          {
            status: 400
          }
        )
      )
    )
  }

  it('removes the new webhook when ANS rejects the policy, not an existing subscription', async () => {
    const existing = await rpc('events/subscribe', {
      ...tunnelParams,
      name: updateName,
      arguments: { account_id: accountId }
    })
    expect(existing.error).toBeUndefined()
    const original = [...records(WEBHOOKS).keys()]
    rejectPolicyCreation()
    const refused = await rpc('events/subscribe', tunnelParams)
    expect(refused.error).toEqual({
      code: -32_602,
      message: 'Cloudflare rejected the subscription: filters.tunnel_id: invalid value'
    })
    expect([...records(WEBHOOKS).keys()]).toEqual(original)
    expect(records(POLICIES).size).toBe(1)
  })

  it('reports the filter error even if removing the new webhook fails', async () => {
    rejectPolicyCreation()
    failNext = `DELETE ${WEBHOOKS}`
    const refused = await rpc('events/subscribe', tunnelParams)
    expect(refused.error).toMatchObject({
      code: -32_602,
      message: expect.stringContaining('filters.tunnel_id')
    })
    const [webhookId] = records(WEBHOOKS).keys()
    expect(requests).toContainEqual({ method: 'DELETE', path: `${WEBHOOKS}/${webhookId}` })
  })

  it('keeps the webhook when a policy create may have succeeded', async () => {
    failNext = `POST ${POLICIES}`
    const failed = await rpc('events/subscribe', tunnelParams)
    expect(failed.error).toMatchObject({ code: -32_603, data: { status: 503 } })
    expect(records(WEBHOOKS).size).toBe(1)
    expect((await rpc('events/subscribe', tunnelParams)).error).toBeUndefined()
    expect([records(POLICIES).size, records(WEBHOOKS).size]).toEqual([1, 1])
  })

  it('treats empty optional filters as omitted across subscribe, refresh and unsubscribe', async () => {
    const unfiltered = { ...tunnelParams, arguments: { account_id: accountId } }
    const empty = { ...tunnelParams, arguments: { account_id: accountId, filters: {} } }
    const first = await rpc('events/subscribe', unfiltered)
    expect(first.result?.id).toBeTruthy()
    const refreshed = await rpc('events/subscribe', empty)
    expect(refreshed.result?.id).toBe(first.result?.id)
    expect([records(POLICIES).size, records(WEBHOOKS).size]).toEqual([1, 1])
    expect([...records(POLICIES).values()][0]).not.toHaveProperty('filters')
    const removed = await rpc('events/unsubscribe', { ...empty, delivery: { url: callbackUrl } })
    expect(removed.error).toBeUndefined()
    expect(nothingProvisioned()).toBe(true)
  })

  it('keeps one subscription when filter values are reordered, repeated or upper-cased', async () => {
    const other = '66666666-7777-4888-9999-aaaaaaaaaaaa'
    const first = await rpc('events/subscribe', {
      ...tunnelParams,
      arguments: {
        account_id: accountId,
        filters: { tunnel_id: [tunnelId, other], new_status: [down] }
      }
    })
    const again = await rpc('events/subscribe', {
      ...tunnelParams,
      arguments: {
        account_id: accountId,
        filters: { new_status: [down, down], tunnel_id: [other.toUpperCase(), tunnelId, tunnelId] }
      }
    })
    expect(again.result?.id).toBe(first.result?.id)
    expect([records(POLICIES).size, records(WEBHOOKS).size]).toEqual([1, 1])
    expect([...records(POLICIES).values()]).toMatchObject([
      { filters: { tunnel_id: [tunnelId, other].sort(), new_status: [down] } }
    ])
  })

  it('unsubscribes when Cloudflare now refuses the filters it accepted on subscribe', async () => {
    const subscribed = await rpc('events/subscribe', tunnelParams)
    expect(subscribed.error).toBeUndefined()
    expect([...records(POLICIES).values()]).toMatchObject([{ filters }])
    const disables: Array<Record<string, unknown>> = []
    server.use(
      http.put(`${API_BASE}/accounts/${accountId}${POLICIES}/:id`, async ({ request }) => {
        const body = (await request.clone().json()) as Record<string, unknown>
        disables.push(body)
        if ('filters' in body) {
          return HttpResponse.json(
            { success: false, errors: [{ code: 1001, message: 'invalid filter' }], result: null },
            { status: 400 }
          )
        }
      })
    )
    const removed = await rpc('events/unsubscribe', {
      ...tunnelParams,
      delivery: { url: tunnelParams.delivery.url }
    })
    expect(removed.error).toBeUndefined()
    expect(disables).toMatchObject([{ enabled: false }])
    expect(disables[0]).not.toHaveProperty('filters')
    expect([records(POLICIES).size, records(WEBHOOKS).size]).toEqual([0, 0])
  })

  it('creates a policy with nested filters and makes no Vega call', async () => {
    forbidVega()
    const subscribed = await rpc('events/subscribe', tunnelParams)
    expect(subscribed.error).toBeUndefined()
    expect(subscribed.result?.id).toMatch(/^sub_[a-f0-9]{64}$/)
    expect(records(AUTOMATIONS).size).toBe(0)
    expect(vegaRequests()).toEqual([])
    expect([...records(POLICIES).values()]).toEqual([
      expect.objectContaining({
        enabled: true,
        alert_type: 'tunnel_health_event',
        filters
      })
    ])
    expect(records(WEBHOOKS).size).toBe(1)
  })

  it('has a callback record before activation and reuses the disabled policy on retry', async () => {
    failNext = `PUT ${POLICIES}`
    expect((await rpc('events/subscribe', tunnelParams)).error).toBeDefined()
    const [policy] = records(POLICIES).values()
    expect(policy.enabled).toBe(false)
    expect(
      await env.OAUTH_KV.get(
        `mcp-events:subscription:${policy.name.slice('MCP Events '.length)}`,
        'json'
      )
    ).toMatchObject({ policyId: policy.id })
    expect((await rpc('events/subscribe', tunnelParams)).error).toBeUndefined()
    expect([...records(POLICIES).values()]).toMatchObject([
      { id: policy.id, enabled: true, filters }
    ])
    expect(records(WEBHOOKS).size).toBe(1)
  })

  it('does not extend a Tunnel lease when the policy write is denied', async () => {
    const first = await rpc('events/subscribe', tunnelParams)
    expect(first.result?.id).toBeTruthy()
    const before = await storedByServer()
    const refused = await rpc(
      'events/subscribe',
      { ...tunnelParams, ttlMs: 600_000 },
      readOnlyToken
    )
    expect(refused.error?.code).toBe(-32_024)
    expect(await storedByServer()).toBe(before)
  })

  it('refreshes the same subscription without duplicates', async () => {
    const first = await rpc('events/subscribe', tunnelParams)
    expect((await rpc('events/subscribe', tunnelParams)).result?.id).toBe(first.result?.id)
    expect([records(POLICIES).size, records(WEBHOOKS).size]).toEqual([1, 1])
    expect(verificationCount).toBe(1)
    expect(vegaRequests()).toEqual([])
  })

  it('delivers a signed event that carries account_id', async () => {
    await rpc('events/subscribe', tunnelParams)
    expect((await exports.default.fetch(tunnelAlert())).status).toBe(204)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].headers.get('webhook-signature')).toBeTruthy()
    expect(JSON.parse(deliveries[0].body)).toMatchObject({
      name: healthName,
      data: {
        account_id: accountId,
        alert_type: 'tunnel_health_event',
        data: { tunnel_id: tunnelId, new_status: down }
      },
      cursor: null
    })
  })

  it('refuses a callback for another account or alert type, and accepts one without account_id', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await rpc('events/subscribe', tunnelParams)
    write.mockClear()
    for (const override of [
      { account_id: 'b'.repeat(32) },
      { alert_type: 'tunnel_update_event' }
    ]) {
      expect((await exports.default.fetch(tunnelAlert(override))).status).toBe(403)
    }
    expect(deliveries).toEqual([])
    expect((await exports.default.fetch(tunnelAlert({ account_id: undefined }))).status).toBe(204)
    expect(deliveries).toHaveLength(1)
    expect(
      dataPoints(write, 'mcp_events_callback').map(({ blobs }) => [blobs?.[3], blobs?.[4]])
    ).toEqual([
      ['mismatch', 'account_id'],
      ['mismatch', 'alert_type'],
      ['delivered', null]
    ])
  })

  it('rejects an invalid filter with -32602 before provisioning', async () => {
    const invalid = [
      { name: updateName, filters: {} },
      { name: updateName, filters: { tunnel_id: [tunnelId] } },
      { name: healthName, filters: { tunnel_id: [] } },
      { name: healthName, filters: { new_status: [' '] } },
      { name: healthName, filters: { zone_id: ['zone-1'] } },
      { name: healthName, filters: { tunnel_id: [5] } },
      { name: healthName, filters: { new_status: down } }
    ]
    for (const { name, filters } of invalid) {
      const result = await rpc('events/subscribe', {
        ...tunnelParams,
        name,
        arguments: { account_id: accountId, filters }
      })
      expect(result.error?.code).toBe(-32_602)
    }
    expect(nothingProvisioned()).toBe(true)
    expect(requests.filter(({ method }) => method !== 'GET')).toEqual([])
    expect(verificationCount).toBe(0)
  })

  it('enforces required filters, enum values and array bounds from the account catalog', async () => {
    useCatalog([
      {
        ...tunnelEntries[1],
        filters_schema: {
          type: 'object',
          additionalProperties: false,
          required: ['new_status'],
          properties: {
            new_status: {
              type: 'array',
              items: { type: 'string', enum: ['DOWN', 'HEALTHY'] },
              minItems: 2,
              maxItems: 2
            }
          }
        }
      }
    ])
    for (const args of [
      {},
      { filters: {} },
      ...[['DOWN'], ['DOWN', 'OTHER'], ['DOWN', 'DOWN']].map((new_status) => ({
        filters: { new_status }
      }))
    ]) {
      const result = await rpc('events/subscribe', {
        ...tunnelParams,
        arguments: { account_id: accountId, ...args }
      })
      expect(result.error?.code).toBe(-32_602)
    }
    expect(verificationCount).toBe(0)
    const valid = await rpc('events/subscribe', {
      ...tunnelParams,
      arguments: { account_id: accountId, filters: { new_status: ['DOWN', 'HEALTHY'] } }
    })
    expect(valid.result?.id).toBeTruthy()
  })

  it('accepts a subscription with no filters', async () => {
    const { arguments: _filters, ...rest } = tunnelParams
    const subscribed = await rpc('events/subscribe', {
      ...rest,
      name: updateName,
      arguments: { account_id: accountId }
    })
    expect(subscribed.error).toBeUndefined()
    expect([...records(POLICIES).values()][0]).toMatchObject({ alert_type: 'tunnel_update_event' })
  })

  it('answers NotFound once a type leaves the catalog, yet unsubscribes by stored identity', async () => {
    await rpc('events/subscribe', tunnelParams)
    useCatalog([tunnelEntries[0]])
    forbidVega()
    expect((await rpc('events/list')).result?.events).toEqual([
      expect.objectContaining({ name: updateName })
    ])
    const refreshed = await rpc('events/subscribe', tunnelParams)
    expect(refreshed.error?.code).toBe(-32_023)
    expect(refreshed.error?.data).toEqual({ kind: 'event' })
    const removed = await rpc('events/unsubscribe', {
      ...tunnelParams,
      delivery: { url: callbackUrl }
    })
    expect(removed.error).toBeUndefined()
    expect(nothingProvisioned()).toBe(true)
    expect(vegaRequests().filter(({ method }) => method !== 'GET')).toEqual([])
  })

  it('unsubscribes a type withheld after it was subscribed', async () => {
    const withheld = {
      name: 'cloudflare.alert.http_alert_origin_error',
      arguments: { account_id: accountId },
      delivery: { url: callbackUrl }
    }
    const id = await subscriptionId(`${env.MCP_RESOURCE}:account:${accountId}`, withheld)
    const state = {
      version: 2,
      id,
      principal: `account:${accountId}`,
      params: withheld,
      signingSecretHash: '0'.repeat(64),
      webhookId: 'webhook-withheld',
      expiresAt: Date.now() + 600_000,
      verifiedUntil: 0
    }
    records(POLICIES).set('policy-withheld', {
      id: 'policy-withheld',
      name: managedName(id),
      description: await encryptState(env, `policy:${id}`, state),
      enabled: true,
      alert_type: 'http_alert_origin_error',
      mechanisms: { webhooks: [{ id: 'webhook-withheld' }] }
    })
    records(WEBHOOKS).set('webhook-withheld', {
      id: 'webhook-withheld',
      name: managedName(id),
      url: 'x',
      secret: 'x'
    })
    const removed = await rpc('events/unsubscribe', withheld)
    expect(removed.error).toBeUndefined()
    expect(nothingProvisioned()).toBe(true)
  })

  it('sweeps an expired subscription whose type left the catalog', async () => {
    const log = vi.spyOn(console, 'log')
    const first = await rpc('events/subscribe', tunnelParams)
    useCatalog([])
    moveClockTo(Date.parse(first.result!.refreshBefore!) + SWEEP_GRACE_MS)
    const workers = await rpc('events/subscribe', {
      ...params,
      delivery: { ...params.delivery, url: otherCallbackUrl }
    })
    expect(workers.error).toBeUndefined()
    expect(await awaitSweepLog(log)).toMatchObject({ candidates: 1, expired: 1, removed: 1 })
    expect([...records(POLICIES).values()].map(({ name }) => name)).toEqual([
      managedName(workers.result!.id!)
    ])
  })

  it('asks a tunnel subscription for notifications.write only', async () => {
    const BASELINE = ['user:read', 'account:read']
    const readScopes = ['notifications.read', 'workers-observability.read']
    setSpecArtifacts()
    const bearer = await connectWithOAuth([...BASELINE, ...readScopes], {
      id: accountId,
      name: 'Events test'
    })
    server.use(
      http.all(`${API_BASE}/accounts/${accountId}/*`, ({ request }) => {
        if (
          request.headers.get('Authorization') !== `Bearer ${oauthUpstreamToken}` ||
          request.method === 'GET'
        ) {
          return
        }
        return HttpResponse.json(cfError([{ code: 10_000, message: 'Authentication error' }]), {
          status: 403
        })
      })
    )
    const response = await exports.default.fetch(
      modernMcpRequest(bearer, 'events/subscribe', tunnelParams)
    )
    expect(response.status).toBe(403)
    const challenge = response.headers.get('WWW-Authenticate') ?? ''
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain(
      `scope="${[...BASELINE, ...readScopes, 'notifications.write'].join(' ')}"`
    )
    expect(challenge).not.toContain('workers-observability.write')
    expect(nothingProvisioned()).toBe(true)
  })
})
