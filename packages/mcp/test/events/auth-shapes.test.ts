/// <reference types="node" />
// Protocol & auth-shape test fixtures parse heterogeneous JSON-RPC and webhook envelopes.
/* oxlint-disable quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion */
import { createHash, randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  createContext,
  createContextKey,
  createServer,
  principalOf,
  tool,
  withPrincipal
} from '../../src/index.js'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { EventErrorCode, createEventsExtension, event } from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { authOf, stepUp } from '../../src/oauth/index.js'
import { createOAuth, createResourceAuth } from '../../src/oauth/workers.js'
import { MemoryKV } from '../oauth/kv.js'
import {
  buildModernMcpRequest,
  createLocalBetterAuth,
  createWebhookCapture,
  makeWebhookSecret,
  openSseFrameReader,
  startLocalAccessServer,
  startLocalJwksIdpServer,
  startLocalOidcServer,
  verifyCapturedWebhookSignature
} from './auth-fixtures.js'

const RESOURCE_URL = 'https://mcp.example.com/mcp'
const RECEIVER_URL = 'https://receiver.example.com/hook'

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

async function callJsonRpc(
  handler: (request: Request) => Promise<Response>,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ readonly status: number; readonly response: Response; readonly body: unknown }> {
  const response = await handler(buildModernMcpRequest(RESOURCE_URL, method, params, headers))
  const text = await response.text()
  let body: unknown = text
  if (text.startsWith('{') || text.startsWith('[')) {
    body = JSON.parse(text) as unknown
  }
  return { status: response.status, response, body }
}

const inspectTool = tool({
  name: 'inspect_identity',
  description: 'Returns principalOf(ctx) and authOf(ctx) for the current caller.',
  handle: (_args, ctx) => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          principal: principalOf(ctx) ?? null,
          clientId: authOf(ctx)?.clientId ?? null,
          userId: authOf(ctx)?.userId ?? null,
          scopes: authOf(ctx)?.scopes ?? null,
          expiresAt: authOf(ctx)?.expiresAt ?? null
        })
      }
    ]
  })
})

function extractToolJson(body: unknown): Record<string, unknown> {
  const result = (body as { result?: { content?: Array<{ type: string; text?: string }> } }).result
  const text = result?.content?.[0]?.text ?? '{}'
  return JSON.parse(text) as Record<string, unknown>
}

// ===========================================================================
// Shape 1: External OIDC (local OIDC server + createOAuth + RS256 id_token JWKS)
// ===========================================================================

async function completeOidcOAuthLogin(options: {
  readonly oauth: ReturnType<typeof createOAuth<{ readonly OAUTH_KV: MemoryKV }>>
  readonly env: { readonly OAUTH_KV: MemoryKV }
  readonly clientId: string
  readonly redirectUri: string
  readonly scope: string
}): Promise<string> {
  const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} }
  const verifier = randomBytes(32).toString('base64url')
  const challenge = s256(verifier)
  const state = randomBytes(12).toString('hex')

  // 1. GET /authorize -> renders consent form
  const authUrl = new URL('https://mcp.example.com/authorize')
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', options.clientId)
  authUrl.searchParams.set('redirect_uri', options.redirectUri)
  authUrl.searchParams.set('scope', options.scope)
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('resource', RESOURCE_URL)

  const consentRes = await options.oauth.handle(new Request(authUrl), options.env, execCtx)
  expect(consentRes?.status).toBe(200)
  const consentHtml = await consentRes!.text()
  const handleMatch = /name="handle" value="([^"]+)"/.exec(consentHtml)
  const cookie = consentRes!.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(handleMatch?.[1]).toBeTruthy()

  // 2. POST /authorize -> redirects to local OIDC provider /authorize
  const form = new URLSearchParams()
  form.set('action', 'approve')
  form.set('handle', handleMatch![1]!)
  const approveRes = await options.oauth.handle(
    new Request(authUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie,
        origin: 'https://mcp.example.com'
      },
      body: form.toString()
    }),
    options.env,
    execCtx
  )
  expect(approveRes?.status).toBe(302)
  const upstreamAuthorizeUrl = approveRes!.headers.get('location')!
  const upstreamStateCookie = approveRes!.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .filter((c) => c && !c.endsWith('='))
    .join('; ')

  // 3. Follow redirect to REAL local OIDC server /authorize -> returns 302 to /callback?code=...
  const oidcRes = await fetch(upstreamAuthorizeUrl, { redirect: 'manual' })
  expect(oidcRes.status).toBe(302)
  const callbackUrl = oidcRes.headers.get('location')!

  // 4. GET /callback on createOAuth -> exchanges code at local OIDC /token, verifies id_token, redirects to client
  const callbackRes = await options.oauth.handle(
    new Request(callbackUrl, {
      headers: upstreamStateCookie ? { cookie: upstreamStateCookie } : {}
    }),
    options.env,
    execCtx
  )
  expect(callbackRes?.status).toBe(302)
  const clientCallback = new URL(callbackRes!.headers.get('location')!)
  const mcpCode = clientCallback.searchParams.get('code')
  expect(mcpCode).toBeTruthy()
  expect(clientCallback.searchParams.get('state')).toBe(state)

  // 5. POST /token -> returns MCP Bearer access_token
  const tokenForm = new URLSearchParams({
    grant_type: 'authorization_code',
    code: mcpCode!,
    redirect_uri: options.redirectUri,
    client_id: options.clientId,
    code_verifier: verifier,
    resource: RESOURCE_URL
  })
  const tokenRes = await options.oauth.handle(
    new Request('https://mcp.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: tokenForm.toString()
    }),
    options.env,
    execCtx
  )
  expect(tokenRes?.status).toBe(200)
  const tokenBody = (await tokenRes!.json()) as { access_token: string }
  return tokenBody.access_token
}

describe('Auth Shape 1: External OIDC (local OIDC provider + createOAuth)', () => {
  const workspaceUpdated = event({
    name: 'workspace.updated',
    description: 'Emitted when a workspace changes.',
    inputSchema: z.object({ workspaceId: z.string() }),
    payloadSchema: z.object({ workspaceId: z.string(), seq: z.number() }),
    matches: ({ args, occurrence }) => args.workspaceId === occurrence.data.workspaceId,
    delivery: {
      poll: { authorize: (_input, ctx) => principalOf(ctx) !== undefined },
      push: { authorize: (_input, ctx) => principalOf(ctx) !== undefined },
      webhook: { authorize: (_input, ctx) => principalOf(ctx) !== undefined }
    }
  })

  it('flows verified OIDC sub into principalOf, isolates webhooks across users sharing one clientId, revokes by principal, and fails closed', async () => {
    const oidc = await startLocalOidcServer()
    const discoveryRes = await fetch(oidc.discoveryUrl)
    const discovery = (await discoveryRes.json()) as {
      issuer: string
      authorization_endpoint: string
      token_endpoint: string
      jwks_uri: string
    }
    const jwks = createRemoteJWKSet(new URL(discovery.jwks_uri))

    const env = { OAUTH_KV: new MemoryKV() }
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} }
    const webhooks = createWebhookCapture()
    const runtime = memoryEventRuntime({ fetch: webhooks.fetch })
    const server = createServer({
      name: 'oidc-events-mcp',
      version: '1.0.0',
      tools: [inspectTool],
      events: [workspaceUpdated],
      eventRuntime: runtime
    })

    const oauth = createOAuth<{ readonly OAUTH_KV: MemoryKV }>({
      resource: RESOURCE_URL,
      scopes: ['events:read', 'events:write'],
      requiredScopes: ['events:read'],
      upstream: () => ({
        authorizationUrl: discovery.authorization_endpoint,
        tokenUrl: discovery.token_endpoint,
        clientId: 'mcp-oidc-rp',
        clientSecret: 'mcp-oidc-secret'
      }),
      resolveGrant: async ({ token }) => {
        const raw = token.raw as { id_token?: string } | undefined
        if (!raw?.id_token) {
          throw new Error('OIDC provider did not return id_token')
        }
        const { payload } = await jwtVerify(raw.id_token, jwks, {
          issuer: discovery.issuer,
          audience: 'mcp-oidc-rp'
        })
        if (!payload.sub) {
          throw new Error('OIDC id_token missing sub')
        }
        return {
          userId: payload.sub,
          principal: `oidc:${discovery.issuer}:${payload.sub}`,
          props: { email: payload.email }
        }
      }
    })

    const handleMcp = async (request: Request): Promise<Response> => {
      const oauthRes = await oauth.handle(request, env, execCtx)
      if (oauthRes) {
        return oauthRes
      }
      const auth = await oauth.authenticate(request, env)
      if (!auth.ok) {
        return auth.response
      }
      return server.fetch(request, { context: auth.context })
    }

    // Register ONE shared OAuth clientId for both Alice and Bob
    const redirectUri = 'https://client.example.com/callback'
    const regRes = await oauth.handle(
      new Request('https://mcp.example.com/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Shared MCP Client',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none'
        })
      }),
      env,
      execCtx
    )
    expect(regRes?.status).toBe(201)
    const { client_id: sharedClientId } = (await regRes!.json()) as { client_id: string }

    // Unauthenticated & invalid bearer fail closed with 401
    const unauth = await callJsonRpc(handleMcp, 'events/list', {})
    expect(unauth.status).toBe(401)
    expect(unauth.response.headers.get('www-authenticate')).toContain('resource_metadata=')

    const badBearer = await callJsonRpc(
      handleMcp,
      'events/list',
      {},
      { authorization: 'Bearer forged-token' }
    )
    expect(badBearer.status).toBe(401)

    // Alice signs in through local OIDC provider
    oidc.setUser({ sub: 'user-alice', email: 'alice@oidc.test', name: 'Alice' })
    const aliceToken = await completeOidcOAuthLogin({
      oauth,
      env,
      clientId: sharedClientId,
      redirectUri,
      scope: 'events:read events:write'
    })

    // Bob signs in through the SAME OAuth clientId
    oidc.setUser({ sub: 'user-bob', email: 'bob@oidc.test', name: 'Bob' })
    const bobToken = await completeOidcOAuthLogin({
      oauth,
      env,
      clientId: sharedClientId,
      redirectUri,
      scope: 'events:read events:write'
    })

    // Verify caller identity flows cleanly into principalOf(ctx)
    const aliceInspect = await callJsonRpc(
      handleMcp,
      'tools/call',
      { name: 'inspect_identity', arguments: {} },
      { authorization: `Bearer ${aliceToken}` }
    )
    const aliceIdentity = extractToolJson(aliceInspect.body)
    expect(aliceIdentity.principal).toBe(`oidc:${oidc.issuer}:user-alice`)
    expect(aliceIdentity.clientId).toBe(sharedClientId)

    const bobInspect = await callJsonRpc(
      handleMcp,
      'tools/call',
      { name: 'inspect_identity', arguments: {} },
      { authorization: `Bearer ${bobToken}` }
    )
    const bobIdentity = extractToolJson(bobInspect.body)
    expect(bobIdentity.principal).toBe(`oidc:${oidc.issuer}:user-bob`)
    expect(bobIdentity.clientId).toBe(sharedClientId)

    // Both Alice and Bob subscribe to the SAME event, args, and webhook URL (sharing clientId)
    const secretAlice = makeWebhookSecret(1)
    const secretBob = makeWebhookSecret(2)
    const aliceSub = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'workspace.updated',
        arguments: { workspaceId: 'ws-shared' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretAlice.header }
      },
      { authorization: `Bearer ${aliceToken}` }
    )
    expect(aliceSub.status).toBe(200)
    const aliceSubId = (aliceSub.body as { result: { id: string } }).result.id

    const bobSub = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'workspace.updated',
        arguments: { workspaceId: 'ws-shared' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretBob.header }
      },
      { authorization: `Bearer ${bobToken}` }
    )
    expect(bobSub.status).toBe(200)
    const bobSubId = (bobSub.body as { result: { id: string } }).result.id

    // Distinct principals produce distinct subscriptionIds even with identical clientId + args + URL
    expect(aliceSubId).not.toBe(bobSubId)

    // Publish event -> both receive deliveries signed with their own secrets
    await server.events.publish(workspaceUpdated, {
      eventId: 'evt-oidc-1',
      data: { workspaceId: 'ws-shared', seq: 1 }
    })
    await runtime.flush()

    const aliceDelivery1 = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === aliceSubId
    )
    const bobDelivery1 = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === bobSubId
    )
    expect(aliceDelivery1).toBeDefined()
    expect(bobDelivery1).toBeDefined()
    expect(await verifyCapturedWebhookSignature(aliceDelivery1!, secretAlice.bytes)).toBe(true)
    expect(await verifyCapturedWebhookSignature(bobDelivery1!, secretBob.bytes)).toBe(true)

    // Revoke Alice's principal -> Alice gets signed terminated webhook, Bob stays active
    const revokeResult = await server.events.revoke({
      principal: `oidc:${oidc.issuer}:user-alice`,
      reason: 'OIDC session revoked'
    })
    expect(revokeResult.revokedCount).toBe(1)
    await runtime.flush()

    const terminated = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === aliceSubId && d.json.type === 'terminated'
    )
    expect(terminated).toBeDefined()
    expect(await verifyCapturedWebhookSignature(terminated!, secretAlice.bytes)).toBe(true)

    // Subsequent publish delivers ONLY to Bob
    const beforeCount = webhooks.deliveries.length
    await server.events.publish(workspaceUpdated, {
      eventId: 'evt-oidc-2',
      data: { workspaceId: 'ws-shared', seq: 2 }
    })
    await runtime.flush()
    const newDeliveries = webhooks.deliveries.slice(beforeCount)
    expect(newDeliveries).toHaveLength(1)
    expect(newDeliveries[0]!.headers.get('x-mcp-subscription-id')).toBe(bobSubId)

    // Cross-principal unsubscribe: Bob unsubscribing Alice's already-revoked or another URL fails with NotFound
    const bobUnsubOther = await callJsonRpc(
      handleMcp,
      'events/unsubscribe',
      {
        name: 'workspace.updated',
        arguments: { workspaceId: 'ws-shared' },
        delivery: { url: 'https://receiver.example.com/other' }
      },
      { authorization: `Bearer ${bobToken}` }
    )
    expect(bobUnsubOther.body).toMatchObject({ error: { code: EventErrorCode.NotFound } })
  })

  it('fails closed on webhook subscribe if resolveGrant omits principal (never promotes userId or clientId)', async () => {
    const oidc = await startLocalOidcServer()
    const env = { OAUTH_KV: new MemoryKV() }
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} }
    const webhooks = createWebhookCapture()
    const server = createServer({
      name: 'oidc-no-principal',
      version: '1.0.0',
      events: [
        event({
          name: 'open.event',
          description: 'Allows authorize to pass so runtime principal check is tested.',
          payloadSchema: z.object({ ok: z.boolean() }),
          delivery: { webhook: {} }
        })
      ],
      eventRuntime: memoryEventRuntime({ fetch: webhooks.fetch })
    })

    const oauth = createOAuth<{ readonly OAUTH_KV: MemoryKV }>({
      resource: RESOURCE_URL,
      scopes: ['events:read'],
      requiredScopes: ['events:read'],
      upstream: () => ({
        authorizationUrl: `${oidc.issuer}/authorize`,
        tokenUrl: `${oidc.issuer}/token`,
        clientId: 'mcp-oidc-rp',
        clientSecret: 'mcp-oidc-secret'
      }),
      // Intentionally omit `principal` — only return `userId`
      resolveGrant: () => ({ userId: 'user-without-principal' })
    })

    const redirectUri = 'https://client.example.com/callback'
    const regRes = await oauth.handle(
      new Request('https://mcp.example.com/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Client',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none'
        })
      }),
      env,
      execCtx
    )
    const { client_id: clientId } = (await regRes!.json()) as { client_id: string }
    const accessToken = await completeOidcOAuthLogin({
      oauth,
      env,
      clientId,
      redirectUri,
      scope: 'events:read'
    })

    const auth = await oauth.authenticate(
      new Request(RESOURCE_URL, { headers: { authorization: `Bearer ${accessToken}` } }),
      env
    )
    expect(auth.ok).toBe(true)
    if (!auth.ok) {
      return
    }
    expect(principalOf(auth.context)).toBeUndefined()

    const subRes = await server.fetch(
      buildModernMcpRequest(RESOURCE_URL, 'events/subscribe', {
        name: 'open.event',
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: makeWebhookSecret(9).header }
      }),
      { context: auth.context }
    )
    expect(await subRes.json()).toMatchObject({
      error: {
        code: EventErrorCode.Forbidden,
        message: expect.stringContaining('authenticated principal')
      }
    })
  })
})

// ===========================================================================
// Shape 2: JWKS IdP (Auth0/Clerk/WorkOS/Stytch style + WWW-Authenticate step-up)
// ===========================================================================

describe('Auth Shape 2: JWKS IdP (local JWKS + createResourceAuth + WWW-Authenticate step-up)', () => {
  const webhookRefreshes: Array<boolean> = []
  const billingEvent = event({
    name: 'billing.invoice',
    description: 'Emitted when an invoice is finalized.',
    inputSchema: z.object({ orgId: z.string() }),
    payloadSchema: z.object({ orgId: z.string(), invoiceId: z.string() }),
    matches: ({ args, occurrence }) => args.orgId === occurrence.data.orgId,
    delivery: {
      poll: {
        authorize: (_input, ctx) => {
          if (!authOf(ctx)?.scopes.includes('events:read')) {
            stepUp(ctx, ['events:read'], 'Reading billing events requires events:read')
          }
          return true
        }
      },
      push: {
        authorize: (_input, ctx) => {
          if (!authOf(ctx)?.scopes.includes('events:stream')) {
            stepUp(ctx, ['events:stream'], 'Streaming billing events requires events:stream')
          }
          return true
        }
      },
      webhook: {
        authorize: (_input, ctx) => {
          if (!authOf(ctx)?.scopes.includes('events:write')) {
            stepUp(ctx, ['events:write'], 'Webhook subscriptions require events:write')
          }
          return true
        },
        onSubscribe: ({ isRefresh }) => {
          webhookRefreshes.push(isRefresh)
        }
      }
    }
  })

  it('verifies RS256 JWTs against local JWKS (including key rotation), triggers 403 WWW-Authenticate step-up, clamps TTL to JWT exp, isolates principals, and revokes', async () => {
    const idp = await startLocalJwksIdpServer()
    const jwks = createRemoteJWKSet(new URL(idp.jwksUrl), { cooldownDuration: 0 })
    const webhooks = createWebhookCapture()
    const runtime = memoryEventRuntime({ fetch: webhooks.fetch })
    const server = createServer({
      name: 'jwks-idp-mcp',
      version: '1.0.0',
      tools: [inspectTool],
      events: [billingEvent],
      eventRuntime: runtime
    })

    const resourceAuth = createResourceAuth({
      resource: RESOURCE_URL,
      authorizationServers: [idp.issuer],
      scopes: ['events:read', 'events:write', 'events:stream'],
      requiredScopes: ['events:read'],
      validateToken: () => async (resource, bearer) => {
        try {
          const { payload } = await jwtVerify(bearer, jwks, {
            issuer: idp.issuer,
            audience: resource
          })
          const scope =
            typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : []
          const clientId = typeof payload.azp === 'string' ? payload.azp : undefined
          return {
            token: bearer,
            audience: resource,
            scope,
            ...(typeof payload.sub === 'string' && {
              userId: payload.sub,
              principal: `idp:${idp.issuer}:${payload.sub}`
            }),
            ...(clientId !== undefined && { clientId }),
            ...(typeof payload.exp === 'number' && { expiresAt: payload.exp }),
            props: { orgId: payload.org_id }
          }
        } catch {
          return null
        }
      }
    })

    // Serve protected-resource metadata (RFC 9728)
    const metaRes = resourceAuth.handle(
      new Request('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
    )
    expect(metaRes?.status).toBe(200)
    expect(await metaRes!.json()).toMatchObject({
      resource: RESOURCE_URL,
      authorization_servers: [idp.issuer],
      scopes_supported: ['events:read']
    })

    const handleMcp = async (request: Request): Promise<Response> => {
      const auth = await resourceAuth.authenticate(request, {})
      if (!auth.ok) {
        return auth.response
      }
      return server.fetch(request, { context: auth.context })
    }

    // 1. Fail closed on missing, forged, wrong-audience, and expired tokens
    expect((await callJsonRpc(handleMcp, 'events/list', {})).status).toBe(401)
    const forged = await idp.mintForgedToken({ sub: 'auth0|mallory', aud: RESOURCE_URL })
    expect(
      (await callJsonRpc(handleMcp, 'events/list', {}, { authorization: `Bearer ${forged}` }))
        .status
    ).toBe(401)
    const wrongAud = await idp.mintAccessToken({
      sub: 'auth0|alice',
      aud: 'https://other.example.com/mcp',
      scope: 'events:read events:write',
      azp: 'shared-idp-client'
    })
    expect(
      (await callJsonRpc(handleMcp, 'events/list', {}, { authorization: `Bearer ${wrongAud}` }))
        .status
    ).toBe(401)
    const expired = await idp.mintAccessToken({
      sub: 'auth0|alice',
      aud: RESOURCE_URL,
      scope: 'events:read events:write',
      azp: 'shared-idp-client',
      expiresInSec: -10
    })
    expect(
      (await callJsonRpc(handleMcp, 'events/list', {}, { authorization: `Bearer ${expired}` }))
        .status
    ).toBe(401)

    // 2. Verify validateToken's principal flows directly into principalOf(auth.context)
    const aliceReadOnlyJwt = await idp.mintAccessToken({
      sub: 'auth0|alice',
      aud: RESOURCE_URL,
      scope: 'events:read',
      azp: 'shared-idp-client',
      expiresInSec: 300
    })
    const rawAuthResult = await resourceAuth.authenticate(
      new Request(RESOURCE_URL, { headers: { authorization: `Bearer ${aliceReadOnlyJwt}` } }),
      {}
    )
    expect(rawAuthResult.ok).toBe(true)
    if (!rawAuthResult.ok) {
      throw new Error('Expected authenticate() to succeed')
    }
    expect(principalOf(rawAuthResult.context)).toBe(`idp:${idp.issuer}:auth0|alice`)

    // 3. Step-up: Alice with only events:read tries events/subscribe -> HTTP 403 WWW-Authenticate
    const secretAlice = makeWebhookSecret(21)
    const stepUpRes = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'billing.invoice',
        arguments: { orgId: 'org-1' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretAlice.header }
      },
      { authorization: `Bearer ${aliceReadOnlyJwt}` }
    )
    expect(stepUpRes.status).toBe(403)
    const wwwAuth = stepUpRes.response.headers.get('www-authenticate') ?? ''
    expect(wwwAuth).toContain('error="insufficient_scope"')
    expect(wwwAuth).toContain('events:write')
    expect(wwwAuth).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )

    // Step-up on events/stream returns HTTP 403 WWW-Authenticate before opening an SSE stream
    const streamStepUpRes = await handleMcp(
      buildModernMcpRequest(
        RESOURCE_URL,
        'events/stream',
        { name: 'billing.invoice', arguments: { orgId: 'org-1' } },
        { authorization: `Bearer ${aliceReadOnlyJwt}` }
      )
    )
    expect(streamStepUpRes.status).toBe(403)
    expect(streamStepUpRes.headers.get('content-type') ?? '').not.toContain('text/event-stream')
    const streamWwwAuth = streamStepUpRes.headers.get('www-authenticate') ?? ''
    expect(streamWwwAuth).toContain('error="insufficient_scope"')
    expect(streamWwwAuth).toContain('events:stream')
    expect(streamWwwAuth).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )

    // 4. Alice steps up (also tests JWKS key rotation with kid: idp-k2)
    idp.publishSecondKey()
    const aliceWriteJwt = await idp.mintAccessToken({
      sub: 'auth0|alice',
      aud: RESOURCE_URL,
      scope: 'events:read events:write',
      azp: 'shared-idp-client',
      expiresInSec: 120,
      kid: 'idp-k2'
    })
    const bobWriteJwt = await idp.mintAccessToken({
      sub: 'auth0|bob',
      aud: RESOURCE_URL,
      scope: 'events:read events:write',
      azp: 'shared-idp-client',
      expiresInSec: 600,
      kid: 'idp-k1'
    })

    // Alice subscribes requesting a 1-hour TTL -> clamped to her 120s JWT exp!
    const aliceSub = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'billing.invoice',
        arguments: { orgId: 'org-1' },
        ttlMs: 3_600_000,
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretAlice.header }
      },
      { authorization: `Bearer ${aliceWriteJwt}` }
    )
    expect(aliceSub.status).toBe(200)
    const aliceSubResult = (aliceSub.body as { result: { id: string; refreshBefore: string } })
      .result
    const remainingMs = Date.parse(aliceSubResult.refreshBefore) - Date.now()
    expect(remainingMs).toBeGreaterThan(0)
    expect(remainingMs).toBeLessThanOrEqual(125_000)

    // Renew Alice's JWT with a longer exp (900s) and refresh the active webhook subscription
    webhookRefreshes.length = 0
    const aliceRenewedJwt = await idp.mintAccessToken({
      sub: 'auth0|alice',
      aud: RESOURCE_URL,
      scope: 'events:read events:write',
      azp: 'shared-idp-client',
      expiresInSec: 900,
      kid: 'idp-k2'
    })
    const aliceRefresh = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'billing.invoice',
        arguments: { orgId: 'org-1' },
        ttlMs: 3_600_000,
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretAlice.header }
      },
      { authorization: `Bearer ${aliceRenewedJwt}` }
    )
    expect(aliceRefresh.status).toBe(200)
    const aliceRefreshResult = (
      aliceRefresh.body as { result: { id: string; refreshBefore: string } }
    ).result
    expect(aliceRefreshResult.id).toBe(aliceSubResult.id)
    expect(webhookRefreshes).toEqual([true])
    const refreshedRemainingMs = Date.parse(aliceRefreshResult.refreshBefore) - Date.now()
    expect(refreshedRemainingMs).toBeGreaterThan(500_000)
    expect(refreshedRemainingMs).toBeLessThanOrEqual(905_000)

    // Bob subscribes with the SAME azp (clientId), same event, same args, same URL
    const secretBob = makeWebhookSecret(22)
    const bobSub = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'billing.invoice',
        arguments: { orgId: 'org-1' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretBob.header }
      },
      { authorization: `Bearer ${bobWriteJwt}` }
    )
    expect(bobSub.status).toBe(200)
    const bobSubId = (bobSub.body as { result: { id: string } }).result.id
    expect(bobSubId).not.toBe(aliceSubResult.id)

    // Revoke Alice -> signed terminated webhook delivered to Alice; Bob keeps receiving
    const revoked = await server.events.revoke({
      principal: `idp:${idp.issuer}:auth0|alice`,
      reason: 'IdP user deactivated'
    })
    expect(revoked.revokedCount).toBe(1)
    await runtime.flush()

    const aliceTerminated = webhooks.deliveries.find(
      (d) =>
        d.headers.get('x-mcp-subscription-id') === aliceSubResult.id && d.json.type === 'terminated'
    )
    expect(aliceTerminated).toBeDefined()
    expect(await verifyCapturedWebhookSignature(aliceTerminated!, secretAlice.bytes)).toBe(true)

    const before = webhooks.deliveries.length
    await server.events.publish(billingEvent, {
      eventId: 'inv-1',
      data: { orgId: 'org-1', invoiceId: 'inv-1' }
    })
    await runtime.flush()
    const after = webhooks.deliveries.slice(before)
    expect(after).toHaveLength(1)
    expect(after[0]!.headers.get('x-mcp-subscription-id')).toBe(bobSubId)
  })

  it('supports stepUp 403 WWW-Authenticate and optional props in createResourceAuth when JWT has no azp/client_id', async () => {
    const idp = await startLocalJwksIdpServer()
    const jwks = createRemoteJWKSet(new URL(idp.jwksUrl))
    const resourceAuth = createResourceAuth({
      resource: RESOURCE_URL,
      authorizationServers: [idp.issuer],
      scopes: ['events:read', 'events:write'],
      requiredScopes: ['events:read'],
      validateToken: () => async (resource, bearer) => {
        const { payload } = await jwtVerify(bearer, jwks, {
          issuer: idp.issuer,
          audience: resource
        })
        return {
          token: bearer,
          audience: resource,
          scope: typeof payload.scope === 'string' ? payload.scope.split(' ') : [],
          ...(typeof payload.sub === 'string' && {
            userId: payload.sub,
            principal: `idp:${idp.issuer}:${payload.sub}`
          })
        }
      }
    })

    const jwtWithoutAzp = await idp.mintAccessToken({
      sub: 'auth0|no-azp',
      aud: RESOURCE_URL,
      scope: 'events:read'
    })
    const auth = await resourceAuth.authenticate(
      new Request(RESOURCE_URL, { headers: { authorization: `Bearer ${jwtWithoutAzp}` } }),
      {}
    )
    expect(auth.ok).toBe(true)
    if (!auth.ok) {
      throw new Error('Expected authenticate() to succeed')
    }
    expect(principalOf(auth.context)).toBe(`idp:${idp.issuer}:auth0|no-azp`)
    expect(auth.auth.clientId).toBeUndefined()

    let thrown: unknown
    try {
      stepUp(auth.context, ['events:write'], 'Webhook subscriptions require events:write')
    } catch (error) {
      thrown = error
    }
    const response = thrown as Response
    expect(response.status).toBe(403)
    const wwwAuth = response.headers.get('www-authenticate') ?? ''
    expect(wwwAuth).toContain('error="insufficient_scope"')
    expect(wwwAuth).toContain('events:write')
    expect(wwwAuth).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )
  })
})

// ===========================================================================
// Shape 3: Cloudflare Access (local /cdn-cgi/access/certs + Cf-Access-Jwt-Assertion)
// ===========================================================================

describe('Auth Shape 3: Cloudflare Access (Cf-Access-Jwt-Assertion + /cdn-cgi/access/certs)', () => {
  interface AccessIdentity {
    readonly principal: string
    readonly email?: string
    readonly commonName?: string
    readonly expiresAtMs: number
  }
  const kAccess = createContextKey<AccessIdentity | undefined>(undefined, {
    description: 'cf-access-identity'
  })

  const deployEvent = event({
    name: 'deploy.completed',
    description: 'Emitted when an internal deployment completes.',
    inputSchema: z.object({ service: z.string() }),
    payloadSchema: z.object({ service: z.string(), version: z.string() }),
    matches: ({ args, occurrence }) => args.service === occurrence.data.service,
    delivery: {
      poll: { authorize: (_input, ctx) => ctx.get(kAccess) !== undefined },
      push: {
        authorize: (_input, ctx) => {
          const identity = ctx.get(kAccess)
          if (!identity) {
            return { allow: false, reason: 'Missing Cloudflare Access identity' }
          }
          return { allow: true, expiresAtMs: identity.expiresAtMs }
        }
      },
      webhook: {
        // Non-OAuth callers keep withPrincipal auth-agnostic and bound
        // lifetimes explicitly via authorize() expiresAtMs.
        authorize: (_input, ctx) => {
          const identity = ctx.get(kAccess)
          if (!identity) {
            return { allow: false, reason: 'Missing Cloudflare Access identity' }
          }
          return { allow: true, expiresAtMs: identity.expiresAtMs }
        }
      }
    }
  })

  it('verifies Cf-Access-Jwt-Assertion against /cdn-cgi/access/certs without OAuth imports, isolates user and service-token principals, revokes, and fails closed', async () => {
    const access = await startLocalAccessServer()
    const policyAud = '68b329da9893e34099c7d8ad5cb9c940'
    const certsJwks = createRemoteJWKSet(new URL(access.certsUrl))
    const webhooks = createWebhookCapture()
    const runtime = memoryEventRuntime({ fetch: webhooks.fetch })
    const server = createServer({
      name: 'cf-access-mcp',
      version: '1.0.0',
      tools: [inspectTool],
      events: [deployEvent],
      eventRuntime: runtime
    })

    const handleMcp = async (request: Request): Promise<Response> => {
      const assertion = request.headers.get('cf-access-jwt-assertion')
      if (!assertion) {
        return new Response('Missing Cf-Access-Jwt-Assertion', { status: 401 })
      }
      try {
        const { payload } = await jwtVerify(assertion, certsJwks, {
          issuer: access.teamDomain,
          audience: policyAud
        })
        const sub =
          typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : undefined
        const commonName =
          typeof payload.common_name === 'string' && payload.common_name.length > 0
            ? payload.common_name
            : undefined
        const principal = sub
          ? `access:${access.teamDomain}:${sub}`
          : commonName
            ? `access-service:${access.teamDomain}:${commonName}`
            : undefined
        if (!principal || typeof payload.exp !== 'number') {
          return new Response('Invalid Access claims', { status: 401 })
        }
        const context = withPrincipal(createContext(), principal).set(kAccess, {
          principal,
          ...(typeof payload.email === 'string' && { email: payload.email }),
          ...(commonName !== undefined && { commonName }),
          expiresAtMs: payload.exp * 1000
        })
        return await server.fetch(request, { context })
      } catch {
        return new Response('Invalid Cf-Access-Jwt-Assertion', { status: 401 })
      }
    }

    // Fail closed: missing header, forged signature, wrong AUD, expired assertion
    expect((await callJsonRpc(handleMcp, 'events/list', {})).status).toBe(401)
    const forged = await access.mintForgedAssertion({ sub: 'cf-evil', aud: policyAud })
    expect(
      (await callJsonRpc(handleMcp, 'events/list', {}, { 'cf-access-jwt-assertion': forged }))
        .status
    ).toBe(401)
    const wrongAud = await access.mintUserAssertion({
      sub: 'cf-alice',
      email: 'alice@cloudflare.com',
      aud: 'wrong-aud-tag'
    })
    expect(
      (await callJsonRpc(handleMcp, 'events/list', {}, { 'cf-access-jwt-assertion': wrongAud }))
        .status
    ).toBe(401)
    const expired = await access.mintUserAssertion({
      sub: 'cf-alice',
      email: 'alice@cloudflare.com',
      aud: policyAud,
      expiresInSec: -10
    })
    expect(
      (await callJsonRpc(handleMcp, 'events/list', {}, { 'cf-access-jwt-assertion': expired }))
        .status
    ).toBe(401)

    // Valid user assertion (Alice) and valid Service Token assertion (CI bot)
    const aliceJwt = await access.mintUserAssertion({
      sub: 'cf-alice',
      email: 'alice@cloudflare.com',
      aud: policyAud,
      expiresInSec: 180
    })
    const ciServiceJwt = await access.mintServiceTokenAssertion({
      commonName: 'ci-deploy-bot.access',
      aud: policyAud,
      expiresInSec: 600
    })

    // Verify principalOf(ctx) without any OAuth authOf(ctx)
    const aliceInspect = await callJsonRpc(
      handleMcp,
      'tools/call',
      { name: 'inspect_identity', arguments: {} },
      { 'cf-access-jwt-assertion': aliceJwt }
    )
    expect(extractToolJson(aliceInspect.body)).toMatchObject({
      principal: `access:${access.teamDomain}:cf-alice`,
      clientId: null,
      userId: null,
      scopes: null
    })

    const secretAlice = makeWebhookSecret(31)
    const secretCi = makeWebhookSecret(32)

    const aliceSub = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'deploy.completed',
        arguments: { service: 'edge-api' },
        ttlMs: 3_600_000,
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretAlice.header }
      },
      { 'cf-access-jwt-assertion': aliceJwt }
    )
    expect(aliceSub.status).toBe(200)
    const aliceSubResult = (aliceSub.body as { result: { id: string; refreshBefore: string } })
      .result
    // Explicit expiresAtMs from authorize() clamped the TTL to Alice's 180s Access JWT
    const aliceRemainingMs = Date.parse(aliceSubResult.refreshBefore) - Date.now()
    expect(aliceRemainingMs).toBeGreaterThan(0)
    expect(aliceRemainingMs).toBeLessThanOrEqual(185_000)

    const ciSub = await callJsonRpc(
      handleMcp,
      'events/subscribe',
      {
        name: 'deploy.completed',
        arguments: { service: 'edge-api' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretCi.header }
      },
      { 'cf-access-jwt-assertion': ciServiceJwt }
    )
    expect(ciSub.status).toBe(200)
    const ciSubId = (ciSub.body as { result: { id: string } }).result.id
    expect(ciSubId).not.toBe(aliceSubResult.id)

    // Revoke Alice's Access principal -> Alice receives signed terminated webhook, CI service token stays active
    const revoked = await server.events.revoke({
      principal: `access:${access.teamDomain}:cf-alice`,
      reason: 'Access policy revoked'
    })
    expect(revoked.revokedCount).toBe(1)
    await runtime.flush()

    const aliceTerminated = webhooks.deliveries.find(
      (d) =>
        d.headers.get('x-mcp-subscription-id') === aliceSubResult.id && d.json.type === 'terminated'
    )
    expect(aliceTerminated).toBeDefined()
    expect(await verifyCapturedWebhookSignature(aliceTerminated!, secretAlice.bytes)).toBe(true)

    const before = webhooks.deliveries.length
    await server.events.publish(deployEvent, {
      eventId: 'dep-1',
      data: { service: 'edge-api', version: '2.0.0' }
    })
    await runtime.flush()
    const after = webhooks.deliveries.slice(before)
    expect(after).toHaveLength(1)
    expect(after[0]!.headers.get('x-mcp-subscription-id')).toBe(ciSubId)
  })

  it('terminates a live Cloudflare Access SSE events/stream cleanly when expiresAtMs elapses', async () => {
    const access = await startLocalAccessServer()
    const policyAud = 'access-sse-aud'
    const certsJwks = createRemoteJWKSet(new URL(access.certsUrl))
    const runtime = memoryEventRuntime()
    const server = createServer({
      name: 'cf-access-sse-mcp',
      version: '1.0.0',
      events: [deployEvent],
      eventRuntime: runtime
    })

    const aliceJwt = await access.mintUserAssertion({
      sub: 'cf-sse-alice',
      email: 'alice@cloudflare.com',
      aud: policyAud,
      expiresInSec: 60
    })

    const { payload } = await jwtVerify(aliceJwt, certsJwks, {
      issuer: access.teamDomain,
      audience: policyAud
    })
    const principal = `access:${access.teamDomain}:${payload.sub}`
    const context = withPrincipal(createContext(), principal).set(kAccess, {
      principal,
      expiresAtMs: Date.now() + 200
    })

    const res = await server.fetch(
      buildModernMcpRequest(RESOURCE_URL, 'events/stream', {
        name: 'deploy.completed',
        arguments: { service: 'edge-api' }
      }),
      { context }
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('content-encoding')).toBe('identity')

    const sse = openSseFrameReader(res)
    try {
      const active = await sse.next()
      expect(active.method).toBe('notifications/events/active')

      await server.events.publish(deployEvent, {
        eventId: 'dep-sse-1',
        data: { service: 'edge-api', version: '3.0.0' }
      })
      const evt = await sse.next()
      expect(evt.method).toBe('notifications/events/event')
      expect((evt.params as { eventId: string }).eventId).toBe('dep-sse-1')

      const terminated = await sse.next(3000)
      expect(terminated.method).toBe('notifications/events/terminated')
      expect((terminated.params as { error: { code: number } }).error.code).toBe(
        EventErrorCode.Forbidden
      )
      const complete = await sse.next(2000)
      expect((complete.result as { resultType: string }).resultType).toBe('complete')
      expect(await sse.nextOrEnd(2000)).toBeUndefined()
    } finally {
      await sse.cancel()
    }
  })
})

// ===========================================================================
// Shape 4: Embedded JS Auth Library (Better Auth + workersEventRuntime)
// ===========================================================================

describe('Auth Shape 4: Embedded Better Auth (in-process alongside @cloudflare/mcp)', () => {
  const projectEvent = event({
    name: 'project.updated',
    description: 'Emitted when a project is updated.',
    inputSchema: z.object({ projectId: z.string() }),
    payloadSchema: z.object({ projectId: z.string(), status: z.string() }),
    matches: ({ args, occurrence }) => args.projectId === occurrence.data.projectId,
    delivery: {
      poll: { authorize: (_input, ctx) => principalOf(ctx) !== undefined },
      webhook: { authorize: (_input, ctx) => principalOf(ctx) !== undefined }
    }
  })

  it('authenticates Better Auth sessions into withPrincipal, isolates webhooks, revokes on sign-out, and fails closed', async () => {
    const better = createLocalBetterAuth('https://mcp.example.com')
    const webhooks = createWebhookCapture()
    const runtime = memoryEventRuntime({ fetch: webhooks.fetch })
    const server = createServer({
      name: 'better-auth-mcp',
      version: '1.0.0',
      tools: [inspectTool],
      events: [projectEvent],
      eventRuntime: runtime
    })

    const handleRequest = async (request: Request): Promise<Response> => {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/auth/')) {
        return better.auth.handler(request)
      }
      const session = await better.auth.api.getSession({ headers: request.headers })
      if (!session?.user?.id) {
        return new Response('Unauthorized', { status: 401 })
      }
      const context = withPrincipal(`better-auth:${session.user.id}`)
      return server.fetch(request, { context })
    }

    // Fail closed on missing or forged session cookie
    expect((await callJsonRpc(handleRequest, 'events/list', {})).status).toBe(401)
    expect(
      (
        await callJsonRpc(
          handleRequest,
          'events/list',
          {},
          { cookie: 'better-auth.session_token=forged.token' }
        )
      ).status
    ).toBe(401)

    // Real Better Auth sign-up for Alice and Bob
    const alice = await better.signUp('alice@example.com', 'super-secret-pass-1', 'Alice')
    const bob = await better.signUp('bob@example.com', 'super-secret-pass-2', 'Bob')
    expect(alice.userId).not.toBe(bob.userId)

    // Verify caller identity flows cleanly into principalOf(ctx)
    const aliceInspect = await callJsonRpc(
      handleRequest,
      'tools/call',
      { name: 'inspect_identity', arguments: {} },
      { cookie: alice.cookie }
    )
    expect(extractToolJson(aliceInspect.body)).toMatchObject({
      principal: `better-auth:${alice.userId}`
    })

    // Both Alice and Bob subscribe to the same project + webhook URL
    const secretAlice = makeWebhookSecret(41)
    const secretBob = makeWebhookSecret(42)

    const aliceSub = await callJsonRpc(
      handleRequest,
      'events/subscribe',
      {
        name: 'project.updated',
        arguments: { projectId: 'proj-1' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretAlice.header }
      },
      { cookie: alice.cookie }
    )
    expect(aliceSub.status).toBe(200)
    const aliceSubId = (aliceSub.body as { result: { id: string } }).result.id

    const bobSub = await callJsonRpc(
      handleRequest,
      'events/subscribe',
      {
        name: 'project.updated',
        arguments: { projectId: 'proj-1' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: secretBob.header }
      },
      { cookie: bob.cookie }
    )
    expect(bobSub.status).toBe(200)
    const bobSubId = (bobSub.body as { result: { id: string } }).result.id
    expect(aliceSubId).not.toBe(bobSubId)

    // Publish and drain Workers Queue -> both receive signed deliveries
    await server.events.publish(projectEvent, {
      eventId: 'proj-evt-1',
      data: { projectId: 'proj-1', status: 'active' }
    })
    await runtime.flush()

    const aliceDel = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === aliceSubId
    )
    const bobDel = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === bobSubId
    )
    expect(aliceDel).toBeDefined()
    expect(bobDel).toBeDefined()
    expect(await verifyCapturedWebhookSignature(aliceDel!, secretAlice.bytes)).toBe(true)
    expect(await verifyCapturedWebhookSignature(bobDel!, secretBob.bytes)).toBe(true)

    // Alice signs out + server revokes her Better Auth principal
    await better.signOut(alice.cookie)
    const revoked = await server.events.revoke({
      principal: `better-auth:${alice.userId}`,
      reason: 'User signed out'
    })
    expect(revoked.revokedCount).toBe(1)
    await runtime.flush()

    // Alice's old cookie now fails closed with 401
    expect(
      (await callJsonRpc(handleRequest, 'events/list', {}, { cookie: alice.cookie })).status
    ).toBe(401)

    // Alice's webhook received signed terminated envelope
    const aliceTerminated = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === aliceSubId && d.json.type === 'terminated'
    )
    expect(aliceTerminated).toBeDefined()
    expect(await verifyCapturedWebhookSignature(aliceTerminated!, secretAlice.bytes)).toBe(true)

    // Subsequent publish delivers ONLY to Bob
    const before = webhooks.deliveries.length
    await server.events.publish(projectEvent, {
      eventId: 'proj-evt-2',
      data: { projectId: 'proj-1', status: 'archived' }
    })
    await runtime.flush()
    const after = webhooks.deliveries.slice(before)
    expect(after).toHaveLength(1)
    expect(after[0]!.headers.get('x-mcp-subscription-id')).toBe(bobSubId)
  })
})

// ===========================================================================
// Standalone createEventsExtension (Hono-style direct McpServer composition)
// ===========================================================================

describe('Standalone createEventsExtension (direct McpServer + createMcpHandler)', () => {
  const auditEvent = event({
    name: 'audit.entry',
    description: 'Emitted when an audit log entry is recorded.',
    inputSchema: z.object({ tenantId: z.string() }),
    payloadSchema: z.object({ tenantId: z.string(), action: z.string() }),
    matches: ({ args, occurrence }) => args.tenantId === occurrence.data.tenantId,
    delivery: {
      poll: { authorize: (_input, ctx) => principalOf(ctx) !== undefined },
      webhook: {
        authorize: (_input, ctx) => {
          const oauth = authOf(ctx)
          if (oauth && !oauth.scopes.includes('events:write')) {
            stepUp(ctx, ['events:write'], 'Audit webhooks require events:write')
          }
          return principalOf(ctx) !== undefined
        }
      }
    }
  })

  it('captures stepUp 403 WWW-Authenticate for JWKS IdP and isolates/revokes Cloudflare Access webhooks via handleRequest', async () => {
    const idp = await startLocalJwksIdpServer()
    const idpJwks = createRemoteJWKSet(new URL(idp.jwksUrl))
    const access = await startLocalAccessServer()
    const accessJwks = createRemoteJWKSet(new URL(access.certsUrl))
    const policyAud = 'ext-access-aud'

    const webhooks = createWebhookCapture()
    const runtime = memoryEventRuntime({ fetch: webhooks.fetch })
    const eventsExt = createEventsExtension({
      events: [auditEvent],
      eventRuntime: runtime
    })

    const resourceAuth = createResourceAuth({
      resource: RESOURCE_URL,
      authorizationServers: [idp.issuer],
      scopes: ['events:read', 'events:write'],
      requiredScopes: ['events:read'],
      validateToken: () => async (resource, bearer) => {
        try {
          const { payload } = await jwtVerify(bearer, idpJwks, {
            issuer: idp.issuer,
            audience: resource
          })
          return {
            token: bearer,
            audience: resource,
            scope: typeof payload.scope === 'string' ? payload.scope.split(' ') : [],
            ...(typeof payload.sub === 'string' && {
              userId: payload.sub,
              principal: `idp:${idp.issuer}:${payload.sub}`
            }),
            ...(typeof payload.azp === 'string' && { clientId: payload.azp })
          }
        } catch {
          return null
        }
      }
    })

    const runDirectMcp = (request: Request, context: ReturnType<typeof createContext>) =>
      eventsExt.handleRequest(request, { context }, (extension, req) => {
        const handler = createMcpHandler(() => {
          const mcp = new McpServer(
            { name: 'direct-ext-mcp', version: '1.0.0' },
            { extensions: [extension] }
          )
          return mcp
        })
        return handler.fetch(req)
      })

    const readOnlyJwt = await idp.mintAccessToken({
      sub: 'idp|ext-alice',
      aud: RESOURCE_URL,
      scope: 'events:read',
      azp: 'ext-client'
    })
    const authRes = await resourceAuth.authenticate(
      new Request(RESOURCE_URL, { headers: { authorization: `Bearer ${readOnlyJwt}` } }),
      {}
    )
    if (!authRes.ok) {
      throw new Error('Expected JWKS authenticate() to succeed')
    }
    const jwksCtx = authRes.context
    const stepUpRes = await runDirectMcp(
      buildModernMcpRequest(RESOURCE_URL, 'events/subscribe', {
        name: 'audit.entry',
        arguments: { tenantId: 't-1' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: makeWebhookSecret(81).header }
      }),
      jwksCtx
    )
    expect(stepUpRes.status).toBe(403)
    const wwwAuth = stepUpRes.headers.get('www-authenticate') ?? ''
    expect(wwwAuth).toContain('error="insufficient_scope"')
    expect(wwwAuth).toContain('events:write')
    expect(wwwAuth).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )

    const accessJwt = await access.mintUserAssertion({
      sub: 'cf-ext-alice',
      email: 'alice@cloudflare.com',
      aud: policyAud
    })
    const { payload } = await jwtVerify(accessJwt, accessJwks, {
      issuer: access.teamDomain,
      audience: policyAud
    })
    const accessPrincipal = `access:${access.teamDomain}:${payload.sub}`
    const accessSecret = makeWebhookSecret(82)

    const subRes = await runDirectMcp(
      buildModernMcpRequest(RESOURCE_URL, 'events/subscribe', {
        name: 'audit.entry',
        arguments: { tenantId: 't-1' },
        delivery: { mode: 'webhook', url: RECEIVER_URL, secret: accessSecret.header }
      }),
      withPrincipal(accessPrincipal)
    )
    expect(subRes.status).toBe(200)
    const subId = ((await subRes.json()) as { result: { id: string } }).result.id

    const revoked = await eventsExt.events.revoke({
      principal: accessPrincipal,
      reason: 'Extension principal revoked'
    })
    expect(revoked.revokedCount).toBe(1)
    await runtime.flush()

    const terminated = webhooks.deliveries.find(
      (d) => d.headers.get('x-mcp-subscription-id') === subId && d.json.type === 'terminated'
    )
    expect(terminated).toBeDefined()
    expect(await verifyCapturedWebhookSignature(terminated!, accessSecret.bytes)).toBe(true)
  })
})
