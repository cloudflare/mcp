/// <reference types="node" />
// Protocol & auth-shape test fixtures parse heterogeneous JSON-RPC and webhook envelopes.
/* oxlint-disable quality/no-known-value-widening, quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import type { JWK } from 'jose'
import { onTestFinished } from 'vitest'
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server'
import { EVENTS_EXTENSION_ID } from '../../src/beta/events/index.js'
import {
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  verifyStandardWebhookSignature
} from '../../src/beta/events/webhook/index.js'
import { encodeBase64 } from '../../src/openapi/bytes.js'

export const MODERN_VERSION = '2026-07-28'

let reqSeq = 5000

export function makeWebhookSecret(seed: number): {
  readonly header: string
  readonly bytes: Uint8Array
} {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => (seed + i * 11) & 0xff)
  return { header: `whsec_${encodeBase64(bytes)}`, bytes }
}

/** Builds a 2026-07-28 Streamable HTTP JSON-RPC POST request with SEP-2243 headers. */
export function buildModernMcpRequest(
  url: string,
  method: string,
  params: Record<string, unknown> = {},
  headersInit: Record<string, string> = {}
): Request {
  const headers = new Headers(headersInit)
  headers.set('content-type', 'application/json')
  headers.set('accept', 'application/json, text/event-stream')
  headers.set('mcp-protocol-version', MODERN_VERSION)
  headers.set('mcp-method', method)

  if (
    (method === 'tools/call' ||
      method === 'events/poll' ||
      method === 'events/stream' ||
      method === 'events/subscribe' ||
      method === 'events/unsubscribe') &&
    typeof params.name === 'string'
  ) {
    headers.set('mcp-name', params.name)
  }

  const body = {
    jsonrpc: '2.0',
    id: ++reqSeq,
    method,
    params: {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
        [CLIENT_CAPABILITIES_META_KEY]: {
          extensions: {
            [EVENTS_EXTENSION_ID]: {}
          }
        }
      }
    }
  }

  return new Request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  })
}

export interface CapturedWebhook {
  readonly url: string
  readonly headers: Headers
  readonly rawBody: string
  readonly json: Record<string, unknown>
}

export function createWebhookCapture() {
  const verifications: Array<CapturedWebhook> = []
  const deliveries: Array<CapturedWebhook> = []

  const webhookFetch: typeof fetch = async (input, init) => {
    const request =
      typeof input === 'object' && input !== null && 'headers' in input && 'method' in input
        ? input
        : new Request(input, init)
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
      return Response.json({ challenge: json.challenge })
    }
    deliveries.push(record)
    return new Response('ok', { status: 200 })
  }

  return { verifications, deliveries, fetch: webhookFetch }
}

export function verifyCapturedWebhookSignature(
  captured: CapturedWebhook,
  secret: Uint8Array
): Promise<boolean> {
  const webhookId = captured.headers.get(STANDARD_WEBHOOK_ID_HEADER)
  const timestampSec = captured.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)
  const signatureHeader = captured.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)
  if (!webhookId || !timestampSec || !signatureHeader) {
    return Promise.resolve(false)
  }
  return verifyStandardWebhookSignature({
    secret,
    webhookId,
    timestampSec,
    rawBody: captured.rawBody,
    signatureHeader
  })
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Array<Buffer> = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, origin: string) => void | Promise<void>
): Promise<{ readonly origin: string; close(): Promise<void> }> {
  let origin = ''
  const server = createHttpServer((req, res) => {
    void Promise.resolve(handler(req, res, origin)).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: String(error) })
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  origin = `http://127.0.0.1:${port}`
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  onTestFinished(close)
  return { origin, close }
}

// ---------------------------------------------------------------------------
// Shape 1: Local External OIDC Provider (discovery, PKCE, RS256 id_token, JWKS, userinfo)
// ---------------------------------------------------------------------------

export interface OidcTestUser {
  readonly sub: string
  readonly email: string
  readonly name: string
}

export async function startLocalOidcServer() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const publicJwk: JWK = {
    ...(await exportJWK(publicKey)),
    kid: 'oidc-key-1',
    use: 'sig',
    alg: 'RS256'
  }

  let activeUser: OidcTestUser = { sub: 'oidc-alice', email: 'alice@oidc.test', name: 'Alice' }

  const authCodes = new Map<
    string,
    {
      readonly user: OidcTestUser
      readonly clientId: string
      readonly redirectUri: string
      readonly scope: string
      readonly codeChallenge?: string
    }
  >()
  const accessTokens = new Map<string, OidcTestUser>()

  const { origin } = await startLocalHttpServer(async (req, res, baseUrl) => {
    const url = new URL(req.url ?? '/', baseUrl)

    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      sendJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        userinfo_endpoint: `${baseUrl}/userinfo`,
        jwks_uri: `${baseUrl}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'profile', 'email', 'events:read', 'events:write'],
        code_challenge_methods_supported: ['S256']
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/jwks') {
      sendJson(res, 200, { keys: [publicJwk] })
      return
    }

    if (req.method === 'GET' && url.pathname === '/authorize') {
      const clientId = url.searchParams.get('client_id') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const scope = url.searchParams.get('scope') ?? 'openid profile email'
      const codeChallenge = url.searchParams.get('code_challenge') ?? undefined
      if (!clientId || !redirectUri) {
        sendJson(res, 400, { error: 'invalid_request' })
        return
      }
      const code = `code_${randomBytes(12).toString('hex')}`
      authCodes.set(code, {
        user: activeUser,
        clientId,
        redirectUri,
        scope,
        ...(codeChallenge !== undefined && { codeChallenge })
      })
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      if (state) {
        target.searchParams.set('state', state)
      }
      res.writeHead(302, { location: target.href })
      res.end()
      return
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const form = new URLSearchParams(await readBody(req))
      if (form.get('grant_type') !== 'authorization_code') {
        sendJson(res, 400, { error: 'unsupported_grant_type' })
        return
      }
      const code = form.get('code') ?? ''
      const record = authCodes.get(code)
      authCodes.delete(code)
      if (!record) {
        sendJson(res, 400, { error: 'invalid_grant' })
        return
      }
      if (record.codeChallenge) {
        const verifier = form.get('code_verifier') ?? ''
        const expected = createHash('sha256').update(verifier).digest('base64url')
        if (expected !== record.codeChallenge) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE mismatch' })
          return
        }
      }
      const idToken = await new SignJWT({
        email: record.user.email,
        name: record.user.name
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'oidc-key-1', typ: 'JWT' })
        .setIssuer(baseUrl)
        .setSubject(record.user.sub)
        .setAudience(record.clientId)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey)

      const accessToken = `oidc_at_${randomBytes(12).toString('hex')}`
      accessTokens.set(accessToken, record.user)

      sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: record.scope,
        id_token: idToken
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/userinfo') {
      const auth = req.headers.authorization ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const user = accessTokens.get(token)
      if (!user) {
        sendJson(res, 401, { error: 'invalid_token' })
        return
      }
      sendJson(res, 200, user)
      return
    }

    sendJson(res, 404, { error: 'not_found' })
  })

  return {
    issuer: origin,
    jwksUrl: `${origin}/jwks`,
    discoveryUrl: `${origin}/.well-known/openid-configuration`,
    setUser(user: OidcTestUser) {
      activeUser = user
    }
  }
}

// ---------------------------------------------------------------------------
// Shape 2: Local JWKS IdP (Auth0 / Clerk / WorkOS / Stytch style)
// ---------------------------------------------------------------------------

export async function startLocalJwksIdpServer() {
  const key1 = await generateKeyPair('RS256')
  const key2 = await generateKeyPair('RS256')
  const untrustedKey = await generateKeyPair('RS256')
  const jwk1: JWK = {
    ...(await exportJWK(key1.publicKey)),
    kid: 'idp-k1',
    use: 'sig',
    alg: 'RS256'
  }
  const jwk2: JWK = {
    ...(await exportJWK(key2.publicKey)),
    kid: 'idp-k2',
    use: 'sig',
    alg: 'RS256'
  }

  const activeKeys: Array<JWK> = [jwk1]

  const { origin } = await startLocalHttpServer((req, res, baseUrl) => {
    const url = new URL(req.url ?? '/', baseUrl)
    if (req.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
      sendJson(res, 200, { keys: activeKeys })
      return
    }
    sendJson(res, 404, { error: 'not_found' })
  })

  return {
    issuer: origin,
    jwksUrl: `${origin}/.well-known/jwks.json`,
    publishSecondKey() {
      if (!activeKeys.includes(jwk2)) {
        activeKeys.push(jwk2)
      }
    },
    async mintAccessToken(claims: {
      readonly sub: string
      readonly aud: string
      readonly scope?: string
      readonly azp?: string
      readonly orgId?: string
      readonly expiresInSec?: number
      readonly kid?: 'idp-k1' | 'idp-k2'
    }): Promise<string> {
      const kid = claims.kid ?? 'idp-k1'
      const signingKey = kid === 'idp-k2' ? key2.privateKey : key1.privateKey
      const nowSec = Math.floor(Date.now() / 1000)
      const exp = nowSec + (claims.expiresInSec ?? 3600)
      return new SignJWT({
        ...(claims.scope !== undefined && { scope: claims.scope }),
        ...(claims.azp !== undefined && { azp: claims.azp }),
        ...(claims.orgId !== undefined && { org_id: claims.orgId })
      })
        .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' })
        .setIssuer(origin)
        .setSubject(claims.sub)
        .setAudience(claims.aud)
        .setIssuedAt(nowSec)
        .setExpirationTime(exp)
        .sign(signingKey)
    },
    async mintForgedToken(claims: { readonly sub: string; readonly aud: string }): Promise<string> {
      return new SignJWT({ scope: 'events:read events:write' })
        .setProtectedHeader({ alg: 'RS256', kid: 'idp-k1', typ: 'JWT' })
        .setIssuer(origin)
        .setSubject(claims.sub)
        .setAudience(claims.aud)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(untrustedKey.privateKey)
    }
  }
}

// ---------------------------------------------------------------------------
// Shape 3: Local Cloudflare Access certs/JWKS server (/cdn-cgi/access/certs)
// ---------------------------------------------------------------------------

export async function startLocalAccessServer() {
  const key = await generateKeyPair('RS256')
  const untrustedKey = await generateKeyPair('RS256')
  const jwk: JWK = {
    ...(await exportJWK(key.publicKey)),
    kid: 'cf-access-key-1',
    use: 'sig',
    alg: 'RS256'
  }

  const { origin } = await startLocalHttpServer((req, res, baseUrl) => {
    const url = new URL(req.url ?? '/', baseUrl)
    if (req.method === 'GET' && url.pathname === '/cdn-cgi/access/certs') {
      sendJson(res, 200, {
        keys: [jwk],
        public_cert: {
          kid: 'cf-access-key-1',
          cert: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----'
        },
        public_certs: [
          {
            kid: 'cf-access-key-1',
            cert: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----'
          }
        ]
      })
      return
    }
    sendJson(res, 404, { error: 'not_found' })
  })

  return {
    teamDomain: origin,
    certsUrl: `${origin}/cdn-cgi/access/certs`,
    async mintUserAssertion(claims: {
      readonly sub: string
      readonly email: string
      readonly aud: string
      readonly expiresInSec?: number
    }): Promise<string> {
      const nowSec = Math.floor(Date.now() / 1000)
      return new SignJWT({
        email: claims.email,
        type: 'app',
        identity_nonce: randomBytes(8).toString('hex')
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'cf-access-key-1', typ: 'JWT' })
        .setIssuer(origin)
        .setSubject(claims.sub)
        .setAudience([claims.aud])
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + (claims.expiresInSec ?? 3600))
        .sign(key.privateKey)
    },
    async mintServiceTokenAssertion(claims: {
      readonly commonName: string
      readonly aud: string
      readonly expiresInSec?: number
    }): Promise<string> {
      const nowSec = Math.floor(Date.now() / 1000)
      return new SignJWT({
        common_name: claims.commonName,
        type: 'app'
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'cf-access-key-1', typ: 'JWT' })
        .setIssuer(origin)
        .setSubject('')
        .setAudience([claims.aud])
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + (claims.expiresInSec ?? 3600))
        .sign(key.privateKey)
    },
    async mintForgedAssertion(claims: {
      readonly sub: string
      readonly aud: string
    }): Promise<string> {
      return new SignJWT({ email: 'attacker@evil.test', type: 'app' })
        .setProtectedHeader({ alg: 'RS256', kid: 'cf-access-key-1', typ: 'JWT' })
        .setIssuer(origin)
        .setSubject(claims.sub)
        .setAudience([claims.aud])
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(untrustedKey.privateKey)
    }
  }
}

// ---------------------------------------------------------------------------
// Shape 4: Embedded Better Auth instance
// ---------------------------------------------------------------------------

export function createLocalBetterAuth(baseURL = 'https://mcp.example.com') {
  const db: Record<string, Array<Record<string, unknown>>> = {
    user: [],
    session: [],
    account: [],
    verification: []
  }
  const auth = betterAuth({
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    secret: 'test-better-auth-secret-at-least-32-bytes-long',
    baseURL
  })

  return {
    auth,
    async signUp(email: string, password: string, name: string) {
      const res = await auth.handler(
        new Request(`${baseURL}/api/auth/sign-up/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password, name })
        })
      )
      if (res.status !== 200) {
        throw new Error(`Better Auth sign-up failed (${res.status}): ${await res.text()}`)
      }
      const setCookie = res.headers.get('set-cookie')
      if (!setCookie) {
        throw new Error('Better Auth sign-up did not return a Set-Cookie header')
      }
      const cookie = setCookie.split(';')[0] ?? ''
      const body = (await res.json()) as { user: { id: string; email: string } }
      return { userId: body.user.id, email: body.user.email, cookie }
    },
    async signOut(cookie: string) {
      const res = await auth.handler(
        new Request(`${baseURL}/api/auth/sign-out`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie,
            origin: baseURL
          },
          body: JSON.stringify({})
        })
      )
      if (!res.ok) {
        throw new Error(`Better Auth sign-out failed (${res.status}): ${await res.text()}`)
      }
    }
  }
}

export interface SseFrameReader {
  next(timeoutMs?: number): Promise<Record<string, unknown>>
  nextOrEnd(timeoutMs?: number): Promise<Record<string, unknown> | undefined>
  cancel(): Promise<void>
}

export function openSseFrameReader(response: Response): SseFrameReader {
  if (!response.body) {
    throw new Error('Expected SSE response with body')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let ended = false
  const queue: Array<Record<string, unknown>> = []

  function parse(): void {
    let idx = buffer.indexOf('\n\n')
    while (idx !== -1) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const dataLines: Array<string> = []
      for (const line of block.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
      if (dataLines.length > 0) {
        queue.push(JSON.parse(dataLines.join('\n')) as Record<string, unknown>)
      }
      idx = buffer.indexOf('\n\n')
    }
  }

  async function readMore(timeoutMs: number): Promise<boolean> {
    if (ended) {
      return false
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for SSE frame after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    try {
      const chunk = await Promise.race([reader.read(), timeout])
      if (chunk.done) {
        ended = true
        buffer += decoder.decode()
        parse()
        return false
      }
      buffer += decoder.decode(chunk.value, { stream: true })
      parse()
      return true
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  return {
    async next(timeoutMs = 5000): Promise<Record<string, unknown>> {
      while (queue.length === 0) {
        const more = await readMore(timeoutMs)
        if (!more && queue.length === 0) {
          throw new Error('SSE stream ended before next frame arrived')
        }
      }
      const frame = queue.shift()
      if (!frame) {
        throw new Error('SSE stream ended before next frame arrived')
      }
      return frame
    },
    async nextOrEnd(timeoutMs = 5000): Promise<Record<string, unknown> | undefined> {
      while (queue.length === 0) {
        const more = await readMore(timeoutMs)
        if (!more && queue.length === 0) {
          return undefined
        }
      }
      return queue.shift()
    },
    async cancel(): Promise<void> {
      ended = true
      await reader.cancel().catch(() => {})
    }
  }
}
