// Protocol & auth-shape test fixtures parse heterogeneous JSON-RPC and webhook envelopes.
/* oxlint-disable quality/no-known-value-widening, quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion, typescript/no-unsafe-return, typescript/no-unsafe-call */
import { exports } from 'cloudflare:workers'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import type { JWK } from 'jose'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server'
import { EVENTS_EXTENSION_ID, EventErrorCode } from '@cloudflare/mcp/beta/events'
async function verifyStandardWebhookSignature(opts: {
  readonly secret: Uint8Array
  readonly webhookId: string
  readonly timestampSec: string
  readonly rawBody: string
  readonly signatureHeader: string
}): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    opts.secret,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signed = new TextEncoder().encode(`${opts.webhookId}.${opts.timestampSec}.${opts.rawBody}`)
  const sig = await crypto.subtle.sign('HMAC', key, signed)
  const expected = `v1,${btoa(String.fromCharCode(...new Uint8Array(sig)))}`
  return opts.signatureHeader.split(' ').includes(expected)
}
const STANDARD_WEBHOOK_ID_HEADER = 'webhook-id'
const STANDARD_WEBHOOK_TIMESTAMP_HEADER = 'webhook-timestamp'
const STANDARD_WEBHOOK_SIGNATURE_HEADER = 'webhook-signature'
function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}
import {
  ACCESS_POLICY_AUD,
  ACCESS_TEAM_DOMAIN,
  JWKS_IDP_ISSUER,
  JWKS_RESOURCE_URL
} from './workerd-auth-worker.js'

const RECEIVER_URL = 'https://receiver.example.com/hook'
const MODERN_VERSION = '2026-07-28'
let reqId = 10_000

function makeSecret(seed: number) {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => (seed + i * 17) & 0xff)
  return { header: `whsec_${encodeBase64(bytes)}`, bytes }
}

function mcpInit(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): RequestInit {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': MODERN_VERSION,
    'mcp-method': method,
    ...extraHeaders
  }
  if (
    (method === 'tools/call' ||
      method === 'events/poll' ||
      method === 'events/stream' ||
      method === 'events/subscribe' ||
      method === 'events/unsubscribe') &&
    typeof params.name === 'string'
  ) {
    headers['mcp-name'] = params.name
  }
  return {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++reqId,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
          [CLIENT_CAPABILITIES_META_KEY]: {
            extensions: { [EVENTS_EXTENSION_ID]: {} }
          }
        }
      }
    })
  }
}

interface CapturedWebhook {
  readonly url: string
  readonly headers: Headers
  readonly rawBody: string
  readonly json: Record<string, unknown>
}

async function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (predicate(value)) {
      return value
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30)
    })
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

function verifySig(record: CapturedWebhook, secret: Uint8Array): Promise<boolean> {
  return verifyStandardWebhookSignature({
    secret,
    webhookId: record.headers.get(STANDARD_WEBHOOK_ID_HEADER) ?? '',
    timestampSec: record.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER) ?? '',
    rawBody: record.rawBody,
    signatureHeader: record.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER) ?? ''
  })
}

describe('Auth shapes + MCP Events in real workerd (SQLite McpEventHub DO + Queue)', () => {
  const verifications: Array<CapturedWebhook> = []
  const deliveries: Array<CapturedWebhook> = []

  let accessKeyPair: Awaited<ReturnType<typeof generateKeyPair>>
  let idpKeyPair: Awaited<ReturnType<typeof generateKeyPair>>
  let untrustedKeyPair: Awaited<ReturnType<typeof generateKeyPair>>
  let accessJwk: JWK
  let idpJwk: JWK

  const mswServer = setupServer(
    http.post('https://receiver.example.com/*', async ({ request }) => {
      const rawBody = await request.text()
      const json = JSON.parse(rawBody) as Record<string, unknown>
      const record: CapturedWebhook = {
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
      return new HttpResponse('ok', { status: 200 })
    }),
    http.get(`${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, () =>
      HttpResponse.json({ keys: [accessJwk] })
    ),
    http.get(`${JWKS_IDP_ISSUER}/.well-known/jwks.json`, () =>
      HttpResponse.json({ keys: [idpJwk] })
    )
  )

  const worker = {
    fetch(path: string, init?: RequestInit) {
      return exports.default.fetch(new Request(new URL(path, 'https://example.com'), init))
    }
  }

  beforeAll(async () => {
    accessKeyPair = await generateKeyPair('RS256')
    idpKeyPair = await generateKeyPair('RS256')
    untrustedKeyPair = await generateKeyPair('RS256')
    accessJwk = {
      ...(await exportJWK(accessKeyPair.publicKey)),
      kid: 'access-k1',
      use: 'sig',
      alg: 'RS256'
    }
    idpJwk = {
      ...(await exportJWK(idpKeyPair.publicKey)),
      kid: 'idp-k1',
      use: 'sig',
      alg: 'RS256'
    }
    mswServer.listen({ onUnhandledRequest: 'error' })
  })

  beforeEach(() => {
    verifications.length = 0
    deliveries.length = 0
  })

  afterAll(() => {
    mswServer.close()
  })

  it('runs Better Auth in-Worker alongside @cloudflare/mcp, isolates SQLite DO webhooks, and delivers signed terminated webhook via real Queue on revoke', async () => {
    // Unauthenticated fails closed
    const unauth = await worker.fetch('/better-auth/mcp', mcpInit('events/list'))
    expect(unauth.status).toBe(401)

    // Real Better Auth sign-up inside the workerd isolate
    const signUp = async (email: string, password: string, name: string) => {
      const res = await worker.fetch('/better-auth/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, name })
      })
      expect(res.status).toBe(200)
      const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
      const body = (await res.json()) as { user: { id: string } }
      return { userId: body.user.id, cookie }
    }

    const alice = await signUp('alice-workerd@example.com', 'workerd-pass-1', 'Alice')
    const bob = await signUp('bob-workerd@example.com', 'workerd-pass-2', 'Bob')
    expect(alice.userId).not.toBe(bob.userId)

    const secretAlice = makeSecret(101)
    const secretBob = makeSecret(102)
    const hookUrl = `${RECEIVER_URL}/better-auth`

    const aliceSubRes = await worker.fetch(
      '/better-auth/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-ba' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretAlice.header }
        },
        { cookie: alice.cookie }
      )
    )
    expect(aliceSubRes.status).toBe(200)
    const aliceSubId = ((await aliceSubRes.json()) as { result: { id: string } }).result.id

    const bobSubRes = await worker.fetch(
      '/better-auth/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-ba' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretBob.header }
        },
        { cookie: bob.cookie }
      )
    )
    expect(bobSubRes.status).toBe(200)
    const bobSubId = ((await bobSubRes.json()) as { result: { id: string } }).result.id
    expect(aliceSubId).not.toBe(bobSubId)

    // Publish -> real Queue delivers to both Alice and Bob
    await worker.fetch('/admin/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventId: 'ba-evt-1', workspaceId: 'ws-ba', rev: 1 })
    })
    const delivered = await waitFor(
      () => deliveries.filter((d) => d.url === hookUrl && d.json.eventId === 'ba-evt-1'),
      (list) => list.length === 2
    )
    const aliceDel = delivered.find((d) => d.headers.get('x-mcp-subscription-id') === aliceSubId)
    const bobDel = delivered.find((d) => d.headers.get('x-mcp-subscription-id') === bobSubId)
    expect(aliceDel).toBeDefined()
    expect(bobDel).toBeDefined()
    expect(await verifySig(aliceDel!, secretAlice.bytes)).toBe(true)
    expect(await verifySig(bobDel!, secretBob.bytes)).toBe(true)

    // Revoke Alice -> real Queue delivers signed terminated webhook
    const revokeRes = await worker.fetch('/admin/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ principal: `better-auth:${alice.userId}`, reason: 'Signed out' })
    })
    expect(await revokeRes.json()).toEqual({ revokedCount: 1 })

    const [terminated] = await waitFor(
      () =>
        deliveries.filter(
          (d) =>
            d.headers.get('x-mcp-subscription-id') === aliceSubId && d.json.type === 'terminated'
        ),
      (list) => list.length === 1
    )
    if (!terminated) {
      throw new Error('Expected terminated webhook delivery')
    }
    expect(await verifySig(terminated, secretAlice.bytes)).toBe(true)
  })

  it('verifies Cloudflare Access Cf-Access-Jwt-Assertion in-Worker, isolates user & service token principals, and revokes via Queue', async () => {
    expect((await worker.fetch('/access/mcp', mcpInit('events/list'))).status).toBe(401)

    const forged = await new SignJWT({ email: 'evil@test' })
      .setProtectedHeader({ alg: 'RS256', kid: 'access-k1' })
      .setIssuer(ACCESS_TEAM_DOMAIN)
      .setSubject('evil')
      .setAudience([ACCESS_POLICY_AUD])
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(untrustedKeyPair.privateKey)
    expect(
      (
        await worker.fetch(
          '/access/mcp',
          mcpInit('events/list', {}, { 'cf-access-jwt-assertion': forged })
        )
      ).status
    ).toBe(401)

    const aliceJwt = await new SignJWT({ email: 'alice@cloudflare.com', type: 'app' })
      .setProtectedHeader({ alg: 'RS256', kid: 'access-k1' })
      .setIssuer(ACCESS_TEAM_DOMAIN)
      .setSubject('cf-workerd-alice')
      .setAudience([ACCESS_POLICY_AUD])
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(accessKeyPair.privateKey)

    const svcJwt = await new SignJWT({ common_name: 'ci-bot.access', type: 'app' })
      .setProtectedHeader({ alg: 'RS256', kid: 'access-k1' })
      .setIssuer(ACCESS_TEAM_DOMAIN)
      .setSubject('')
      .setAudience([ACCESS_POLICY_AUD])
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(accessKeyPair.privateKey)

    const secretAlice = makeSecret(111)
    const secretSvc = makeSecret(112)
    const hookUrl = `${RECEIVER_URL}/access`

    const aliceSubRes = await worker.fetch(
      '/access/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-access' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretAlice.header }
        },
        { 'cf-access-jwt-assertion': aliceJwt }
      )
    )
    expect(aliceSubRes.status).toBe(200)
    const aliceSubId = ((await aliceSubRes.json()) as { result: { id: string } }).result.id

    const svcSubRes = await worker.fetch(
      '/access/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-access' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretSvc.header }
        },
        { 'cf-access-jwt-assertion': svcJwt }
      )
    )
    expect(svcSubRes.status).toBe(200)
    const svcSubId = ((await svcSubRes.json()) as { result: { id: string } }).result.id
    expect(aliceSubId).not.toBe(svcSubId)

    const revokeRes = await worker.fetch('/admin/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principal: `access:${ACCESS_TEAM_DOMAIN}:cf-workerd-alice`,
        reason: 'Access revoked'
      })
    })
    expect(await revokeRes.json()).toEqual({ revokedCount: 1 })

    const [terminated] = await waitFor(
      () =>
        deliveries.filter(
          (d) =>
            d.headers.get('x-mcp-subscription-id') === aliceSubId && d.json.type === 'terminated'
        ),
      (list) => list.length === 1
    )
    if (!terminated) {
      throw new Error('Expected terminated webhook delivery')
    }
    expect(await verifySig(terminated, secretAlice.bytes)).toBe(true)
  })

  it('verifies JWKS IdP JWTs in-Worker via createResourceAuth, returns 403 WWW-Authenticate step-up, isolates principals sharing azp, and revokes via Queue', async () => {
    expect((await worker.fetch('/jwks/mcp', mcpInit('events/list'))).status).toBe(401)

    const readOnlyJwt = await new SignJWT({ scope: 'events:read', azp: 'shared-client' })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-k1' })
      .setIssuer(JWKS_IDP_ISSUER)
      .setSubject('idp|alice')
      .setAudience(JWKS_RESOURCE_URL)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(idpKeyPair.privateKey)

    const secretAlice = makeSecret(121)
    const hookUrl = `${RECEIVER_URL}/jwks`

    // Step-up 403 WWW-Authenticate when events:write is missing
    const stepUpRes = await worker.fetch(
      '/jwks/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-jwks' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretAlice.header }
        },
        { authorization: `Bearer ${readOnlyJwt}` }
      )
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    expect(stepUpRes.headers.get('www-authenticate')).toContain('events:write')
    expect(stepUpRes.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://example.com/.well-known/oauth-protected-resource/jwks/mcp"'
    )

    // Stepped-up tokens for Alice & Bob sharing azp: 'shared-client'
    const aliceWriteJwt = await new SignJWT({
      scope: 'events:read events:write',
      azp: 'shared-client'
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-k1' })
      .setIssuer(JWKS_IDP_ISSUER)
      .setSubject('idp|alice')
      .setAudience(JWKS_RESOURCE_URL)
      .setIssuedAt()
      .setExpirationTime('3m')
      .sign(idpKeyPair.privateKey)

    const bobWriteJwt = await new SignJWT({
      scope: 'events:read events:write',
      azp: 'shared-client'
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-k1' })
      .setIssuer(JWKS_IDP_ISSUER)
      .setSubject('idp|bob')
      .setAudience(JWKS_RESOURCE_URL)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(idpKeyPair.privateKey)

    const secretBob = makeSecret(122)
    const aliceSubRes = await worker.fetch(
      '/jwks/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-jwks' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretAlice.header }
        },
        { authorization: `Bearer ${aliceWriteJwt}` }
      )
    )
    expect(aliceSubRes.status).toBe(200)
    const aliceSubId = ((await aliceSubRes.json()) as { result: { id: string } }).result.id

    const bobSubRes = await worker.fetch(
      '/jwks/mcp',
      mcpInit(
        'events/subscribe',
        {
          name: 'workspace.updated',
          arguments: { workspaceId: 'ws-jwks' },
          delivery: { mode: 'webhook', url: hookUrl, secret: secretBob.header }
        },
        { authorization: `Bearer ${bobWriteJwt}` }
      )
    )
    expect(bobSubRes.status).toBe(200)
    const bobSubId = ((await bobSubRes.json()) as { result: { id: string } }).result.id
    expect(aliceSubId).not.toBe(bobSubId)

    const revokeRes = await worker.fetch('/admin/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principal: `idp:${JWKS_IDP_ISSUER}:idp|alice`,
        reason: 'IdP token revoked'
      })
    })
    expect(await revokeRes.json()).toEqual({ revokedCount: 1 })

    const [terminated] = await waitFor(
      () =>
        deliveries.filter(
          (d) =>
            d.headers.get('x-mcp-subscription-id') === aliceSubId && d.json.type === 'terminated'
        ),
      (list) => list.length === 1
    )
    if (!terminated) {
      throw new Error('Expected terminated webhook delivery')
    }
    expect(await verifySig(terminated, secretAlice.bytes)).toBe(true)
  })

  it('terminates an open Better Auth SSE events/stream in real workerd when events.revoke({ principal }) is called', async () => {
    const signUpRes = await worker.fetch('/better-auth/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'sse-workerd@example.com',
        password: 'workerd-sse-password',
        name: 'SSE User'
      })
    })
    expect(signUpRes.status).toBe(200)
    const cookie = signUpRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    const { user } = (await signUpRes.json()) as { user: { id: string } }

    const abortController = new AbortController()
    const streamRes = await worker.fetch('/better-auth/mcp', {
      ...mcpInit(
        'events/stream',
        { name: 'workspace.updated', arguments: { workspaceId: 'ws-sse-ba' } },
        { cookie }
      ),
      signal: abortController.signal
    })
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
    expect(streamRes.headers.get('content-encoding')).toBe('identity')

    const reader = streamRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const frames: Array<Record<string, unknown>> = []

    const nextFrame = async (): Promise<Record<string, unknown> | undefined> => {
      while (frames.length === 0) {
        const chunk = await reader.read()
        if (chunk.done) {
          return undefined
        }
        buffer += decoder.decode(chunk.value, { stream: true })
        let idx = buffer.indexOf('\n\n')
        while (idx !== -1) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const dataLines = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
          if (dataLines.length > 0) {
            frames.push(JSON.parse(dataLines.join('\n')) as Record<string, unknown>)
          }
          idx = buffer.indexOf('\n\n')
        }
      }
      return frames.shift()
    }

    try {
      const active = await nextFrame()
      expect(active?.method).toBe('notifications/events/active')

      await worker.fetch('/admin/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventId: 'ba-sse-1', workspaceId: 'ws-sse-ba', rev: 1 })
      })
      const evt = await nextFrame()
      if (!evt) {
        throw new Error('Expected live event frame')
      }
      expect(evt.method).toBe('notifications/events/event')
      expect((evt.params as { eventId: string }).eventId).toBe('ba-sse-1')

      const revokeRes = await worker.fetch('/admin/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          principal: `better-auth:${user.id}`,
          reason: 'Better Auth session revoked'
        })
      })
      expect(revokeRes.status).toBe(200)

      const terminated = await nextFrame()
      if (!terminated) {
        throw new Error('Expected terminated frame')
      }
      expect(terminated.method).toBe('notifications/events/terminated')
      expect((terminated.params as { error: { code: number } }).error.code).toBe(
        EventErrorCode.Forbidden
      )
      const complete = await nextFrame()
      if (!complete) {
        throw new Error('Expected final complete frame')
      }
      expect((complete.result as { resultType: string }).resultType).toBe('complete')
      expect(await nextFrame()).toBeUndefined()
    } finally {
      abortController.abort()
      await reader.cancel().catch(() => {})
    }
  })
})
