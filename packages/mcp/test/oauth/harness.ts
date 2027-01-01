/// <reference types="node" />
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { onTestFinished } from 'vitest'
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError
} from '@modelcontextprotocol/client'
import type {
  CallToolResult,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens
} from '@modelcontextprotocol/client'
import { createContextKey, createServer, principalOf, tool } from '../../src/index.js'
import type { Server } from '../../src/index.js'
import { accessToken, authOf, authorizedFetch, stepUp } from '../../src/oauth/index.js'
import type { JsonObject, JsonValue } from '../../src/oauth/index.js'
import { createOAuth } from '../../src/oauth/workers.js'
import type { OAuth, OAuthOptions } from '../../src/oauth/workers.js'
import { fromOpenApi } from '../../src/openapi/index.js'
import { MemoryKV } from './kv.js'

/** Parsed JSON payload returned by the example `whoami` tool. */
export interface WhoamiPayload {
  readonly token: string
  readonly principal?: string
  readonly auth: {
    readonly scopes: ReadonlyArray<string>
    readonly clientId?: string
    readonly userId?: string
    readonly props?: JsonValue
  }
  readonly tenant?: string
}

/** Parses a JSON string as a {@link JsonObject}. */
export function parseJsonObject(text: string): JsonObject {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected JSON object, got: ${text}`)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Verified non-null, non-array object from JSON.parse.
  return value as JsonObject
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads a JSON object from `whoami` output with narrowed fields. */
export function parseWhoami(text: string): WhoamiPayload {
  const parsed = parseJsonObject(text)
  if (typeof parsed.token !== 'string') {
    throw new Error(`whoami missing token: ${text}`)
  }
  const authRaw = parsed.auth
  if (!isJsonObject(authRaw)) {
    throw new Error(`whoami missing auth: ${text}`)
  }
  const scopes = Array.isArray(authRaw.scopes)
    ? authRaw.scopes.filter((item): item is string => typeof item === 'string')
    : []
  return {
    token: parsed.token,
    ...(typeof parsed.principal === 'string' && { principal: parsed.principal }),
    auth: {
      scopes,
      ...(typeof authRaw.clientId === 'string' && { clientId: authRaw.clientId }),
      ...(typeof authRaw.userId === 'string' && { userId: authRaw.userId }),
      ...(authRaw.props !== undefined && { props: authRaw.props })
    },
    ...(typeof parsed.tenant === 'string' && { tenant: parsed.tenant })
  }
}

function textResult(value: unknown) {
  return {
    content: [
      { type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }
    ]
  }
}

/** The MCP endpoint's public URL, unless a test serves another. */
export const RESOURCE = 'https://mcp.example.com/mcp'

/** Where the MCP client receives authorization codes. */
export const CLIENT_REDIRECT = 'https://client.example.com/callback'

/** A custom context key used to verify per-request Context composition. */
export const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })

/** Environment bindings for the test Worker. */
export interface TestEnv {
  readonly OAUTH_KV: MemoryKV
}

/**
 * A server with tools that read the call's OAuth context, call the upstream API
 * with `authorizedFetch`, or request additional scopes with `stepUp`.
 */
export function exampleServer(upstream: Upstream): Server {
  const sendAuthorized = authorizedFetch()
  const api = fromOpenApi(
    {
      openapi: '3.2.0',
      info: { title: 'Upstream', version: '1' },
      paths: {
        '/api/repos': {
          get: { operationId: 'listRepos', responses: { '200': { description: 'Repositories' } } }
        }
      }
    },
    {
      baseUrl: upstream.origin,
      async fetch(request, context) {
        const response = await sendAuthorized(request, context)
        if (response.status === 403) {
          stepUp(context, ['repo'], 'Listing repositories needs repo')
        }
        return response
      }
    }
  )
  return createServer({
    name: 'example',
    version: '1.0.0',
    sources: [api],
    tools: [
      tool({
        name: 'whoami',
        handle: (_args, context) =>
          textResult({
            token: accessToken(context),
            ...(principalOf(context) !== undefined && { principal: principalOf(context) }),
            auth: authOf(context),
            ...(context.get(kTenant) !== undefined && { tenant: context.get(kTenant) })
          })
      }),
      tool({
        name: 'me',
        handle: async (_args, context) => {
          const response = await fetch(upstream.apiUrl, {
            headers: { authorization: `Bearer ${accessToken(context)}` }
          })
          return textResult(await response.text())
        }
      }),
      tool({
        name: 'write',
        handle: (_args, context) =>
          authOf(context)?.scopes.includes('repo')
            ? textResult('written')
            : stepUp(context, ['repo'], 'Writing needs repo')
      }),
      tool({
        name: 'admin',
        handle: (_args, context) => stepUp(context, ['admin'], 'Administering needs admin')
      }),
      tool({
        name: 'profile',
        handle: (_args, context) => stepUp(context, ['read:user'], 'The profile needs read:user')
      })
    ]
  })
}

/** The options the example deployment serves with, plus `overrides`. */
export function exampleOptions(
  upstream: Upstream,
  overrides: Partial<OAuthOptions<TestEnv>> = {}
): OAuthOptions<TestEnv> {
  return {
    resource: RESOURCE,
    upstream: {
      authorizationUrl: upstream.authorizationUrl,
      tokenUrl: upstream.tokenUrl,
      clientId: upstream.clientId,
      clientSecret: upstream.clientSecret,
      scopes: ['offline_access']
    },
    scopes: ['read:user', 'repo'],
    requiredScopes: ['read:user'],
    ...overrides
  }
}

/** One request the Worker served, and its answer. */
export interface Exchange {
  readonly method: string
  readonly url: string
  readonly status: number
  readonly headers: Headers
}

/** A Worker serving an MCP server behind OAuth, with its environment and an upstream provider. */
export interface Deployment {
  readonly upstream: Upstream
  readonly env: TestEnv
  readonly oauth: OAuth<TestEnv>
  /** Every request the Worker served, from clients and browsers alike. */
  readonly exchanges: Array<Exchange>
  /** Serves one request, as the Workers runtime calls the Worker's `fetch`. */
  fetch(request: Request): Promise<Response>
}

/**
 * Deploys an MCP server using the non-wrapper `createOAuth` API (`oauth.handle` +
 * `oauth.authenticate` + `server.fetch`) with an in-memory KV namespace and a real
 * upstream provider on a local port.
 */
export async function deploy(
  options: (upstream: Upstream) => OAuthOptions<TestEnv>,
  upstreamBehavior: Partial<UpstreamBehavior> = {},
  extra: { readonly tenant?: string } = {}
): Promise<Deployment> {
  const upstream = await startUpstream(upstreamBehavior)
  const env: TestEnv = { OAUTH_KV: new MemoryKV() }
  const server = exampleServer(upstream)
  const resolvedOptions = options(upstream)
  const oauth = createOAuth<TestEnv>(resolvedOptions)
  const mcpPath = resolvedOptions.resource ? new URL(resolvedOptions.resource).pathname : '/mcp'
  const exchanges: Array<Exchange> = []
  const ctx = { waitUntil() {}, passThroughOnException() {} }

  async function workerFetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/health') {
      return new Response('ok')
    }
    const oauthResponse = await oauth.handle(request, env, ctx)
    if (oauthResponse) {
      return oauthResponse
    }
    if (url.pathname === mcpPath) {
      const auth = await oauth.authenticate(request, env)
      if (!auth.ok) {
        return auth.response
      }
      if (extra.tenant !== undefined) {
        auth.context.set(kTenant, extra.tenant)
      }
      return server.fetch(request, { context: auth.context })
    }
    return new Response('Not found', { status: 404 })
  }

  return {
    upstream,
    env,
    oauth,
    exchanges,
    async fetch(request) {
      const response = await workerFetch(request)
      exchanges.push({
        method: request.method,
        url: request.url,
        status: response.status,
        headers: response.headers
      })
      return response
    }
  }
}

/** The protocol modes a client can speak: stateless 2026-07-28, and the 2025 `initialize` handshake. */
export const ERAS = ['2026-07-28', '2025-initialize'] as const

export type Era = (typeof ERAS)[number]

export interface UserOptions {
  /** Approve or deny the consent page. Defaults to approving. */
  readonly consent?: 'approve' | 'deny'
  /** The client's metadata, which it registers with. */
  readonly metadata?: Partial<OAuthClientMetadata>
  /** The protocol mode the client speaks. Defaults to `2026-07-28`. */
  readonly era?: Era
  /** The URL the client connects to. Defaults to {@link RESOURCE}. */
  readonly url?: string
}

/**
 * A person using an MCP client: the client, its OAuth state, and a browser
 * that signs in when the client sends it to authorize.
 */
export class User implements OAuthClientProvider {
  readonly #deployment: Pick<Deployment, 'fetch' | 'upstream'>
  readonly #options: UserOptions
  readonly browser: Browser
  #client: Client | undefined
  #transport: StreamableHTTPClientTransport | undefined
  #information: StoredOAuthClientInformation | undefined
  #tokens: StoredOAuthTokens | undefined
  #verifier = ''
  #discovery: OAuthDiscoveryState | undefined
  /** How the user answers the next consent page, once, overriding the options. */
  #nextConsent: 'approve' | 'deny' | undefined
  /** The query of the client's redirect URI, the last time a sign-in sent the browser back. */
  #callback: URLSearchParams | undefined
  /** Every consent page the user was shown, as HTML. */
  readonly consentPages: Array<string> = []
  /** Every authorization URL the client sent the browser to. */
  readonly authorizationUrls: Array<URL> = []

  constructor(deployment: Pick<Deployment, 'fetch' | 'upstream'>, options: UserOptions = {}) {
    this.#deployment = deployment
    this.#options = options
    this.browser = new Browser(deployment)
  }

  get redirectUrl(): string {
    return this.clientMetadata.redirect_uris[0] ?? CLIENT_REDIRECT
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Test client',
      redirect_uris: [CLIENT_REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...this.#options.metadata
    }
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.#information
  }

  saveClientInformation(information: StoredOAuthClientInformation): void {
    this.#information = information
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.#tokens
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    this.#tokens = tokens
  }

  saveCodeVerifier(verifier: string): void {
    this.#verifier = verifier
  }

  codeVerifier(): string {
    return this.#verifier
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discovery = state
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#discovery
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'client') {
      this.#information = undefined
    }
    if (scope === 'all' || scope === 'tokens') {
      this.#tokens = undefined
    }
    if (scope === 'all' || scope === 'discovery') {
      this.#discovery = undefined
    }
  }

  /** Signs in with the browser, which ends at the client's redirect URI. */
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.authorizationUrls.push(authorizationUrl)
    const consent = this.#nextConsent ?? this.#options.consent ?? 'approve'
    this.#nextConsent = undefined
    this.#callback = await this.browser.authorize(authorizationUrl, {
      consent,
      redirectUri: this.redirectUrl,
      onConsentPage: (page) => this.consentPages.push(page)
    })
  }

  /** Denies the next consent page the user is shown. */
  denyNext(): void {
    this.#nextConsent = 'deny'
  }

  /** The client, connected and authorized, signing in first if it must. */
  async client(): Promise<Client> {
    if (this.#client) {
      return this.#client
    }
    for (let attempt = 0; ; attempt++) {
      const { client, transport } = this.#newClient()
      try {
        await client.connect(transport)
        onTestFinished(() => client.close())
        this.#client = client
        return client
      } catch (error) {
        if (attempt > 0 || !(error instanceof UnauthorizedError)) {
          throw error
        }
        await this.#finishSignIn()
      }
    }
  }

  /** Calls a tool, signing in again first when the server asks for it. */
  async call(name: string, args: JsonObject = {}): Promise<CallToolResult> {
    const client = await this.client()
    try {
      return await this.#callOnce(client, name, args)
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) {
        throw error
      }
      await this.#finishSignIn()
      return this.#callOnce(client, name, args)
    }
  }

  /** The text of a tool's result. */
  async text(name: string, args: JsonObject = {}): Promise<string> {
    const [block] = (await this.call(name, args)).content
    if (block?.type !== 'text') {
      throw new Error(`${name} returned no text`)
    }
    return block.text
  }

  /** Calls `whoami` and returns its parsed payload. */
  async whoami(): Promise<WhoamiPayload> {
    return parseWhoami(await this.text('whoami'))
  }

  async #callOnce(client: Client, name: string, args: JsonObject): Promise<CallToolResult> {
    // The 2026-07-28 revision adds the server's identity to each result, which says nothing about the tool.
    const { _meta: _identity, ...result } = await client.callTool({
      name,
      arguments: args
    })
    return result
  }

  /** Exchanges the code the browser brought back, which the client was waiting for. */
  async #finishSignIn(): Promise<void> {
    const callback = this.#callback
    this.#callback = undefined
    if (!callback) {
      throw new Error('The client asked to sign in again, but the browser brought nothing back')
    }
    const transport = this.#transport
    if (!transport) {
      throw new Error('The client has no active transport')
    }
    await transport.finishAuth(callback)
  }

  #newClient() {
    const url = new URL(this.#options.url ?? RESOURCE)
    const transport = new StreamableHTTPClientTransport(url, {
      authProvider: this,
      fetch: (input, init) => this.#deployment.fetch(new Request(input, init))
    })
    this.#transport = transport
    const client = new Client(
      { name: 'oauth-test', version: '1.0.0' },
      (this.#options.era ?? '2026-07-28') === '2026-07-28'
        ? { versionNegotiation: { mode: { pin: '2026-07-28' } } }
        : { versionNegotiation: { mode: 'legacy' } }
    )
    return { client, transport }
  }
}

/**
 * A browser, with its cookies, for the consent page and the sign-in at the
 * upstream provider. It follows no redirect itself.
 */
export class Browser {
  readonly #deployment: Pick<Deployment, 'fetch' | 'upstream'>
  readonly #cookies = new Map<string, string>()

  constructor(deployment: Pick<Deployment, 'fetch' | 'upstream'>) {
    this.#deployment = deployment
  }

  /** Opens `url`: the Worker's pages through the Worker, anything else over the network. */
  async fetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
    const target = new URL(url)
    if (target.origin !== this.#deployment.upstream.origin) {
      const headers = new Headers(init.headers)
      if (this.#cookies.size > 0) {
        headers.set(
          'cookie',
          [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; ')
        )
      }
      const response = await this.#deployment.fetch(
        new Request(target, { ...init, headers, redirect: 'manual' })
      )
      for (const cookie of response.headers.getSetCookie()) {
        const [pair = ''] = cookie.split(';')
        const [name = '', ...value] = pair.split('=')
        this.#cookies.set(name, value.join('='))
      }
      return response
    }
    return fetch(target, { ...init, redirect: 'manual' })
  }

  /**
   * Authorizes a client: opens the consent page at `authorizationUrl` (or follows
   * a remembered-consent redirect immediately), answers it, then follows the
   * redirects through the upstream provider until they reach the client's redirect URI.
   */
  async authorize(
    authorizationUrl: URL,
    {
      consent,
      redirectUri,
      onConsentPage
    }: { consent: 'approve' | 'deny'; redirectUri: string; onConsentPage: (page: string) => void }
  ): Promise<URLSearchParams> {
    let response = await this.fetch(authorizationUrl)
    if (response.status === 200) {
      const html = await response.text()
      onConsentPage(html)
      const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1]
      if (!handle) {
        throw new Error(`The authorization page has no consent form: ${html}`)
      }
      const action = /<form[^>]*\baction="([^"]+)"/.exec(html)?.[1] ?? '/authorize'
      response = await this.fetch(new URL(action, authorizationUrl), {
        method: 'POST',
        body: new URLSearchParams({ handle, action: consent })
      })
    } else if (response.status !== 302) {
      throw new Error(
        `The authorization page answered ${response.status}: ${await response.text()}`
      )
    }
    for (let hops = 0; hops < 5; hops++) {
      const location = response.headers.get('location')
      if (response.status !== 302 || !location) {
        throw new Error(`The sign-in stopped at HTTP ${response.status}: ${await response.text()}`)
      }
      const next = new URL(location)
      if (next.origin + next.pathname === redirectUri) {
        return next.searchParams
      }
      response = await this.fetch(next)
    }
    throw new Error('The sign-in redirected too many times')
  }
}

/** How the upstream provider answers. */
export interface UpstreamBehavior {
  /** Whether the user approves the sign-in at the provider. */
  approve: boolean
  /**
   * The token endpoint's answer to a valid request, given the request's
   * parameters and the scopes of its grant: an object as JSON, a string as
   * HTML or form-encoded body.
   */
  token: (
    parameters: URLSearchParams,
    scopes: ReadonlyArray<string>
  ) => { status?: number; headers?: Record<string, string>; body: object | string }
}

/** Recorded token request received by the local upstream server. */
export interface RecordedTokenRequest {
  readonly parameters: URLSearchParams
  readonly authorization: string | undefined
}

/** The upstream provider: a real OAuth server on a local port, and the API it protects. */
export interface Upstream {
  readonly origin: string
  readonly authorizationUrl: string
  readonly tokenUrl: string
  /**
   * An API endpoint answering `{ token }` for an upstream access token it
   * issued, and 401 otherwise. `/api/repos` answers 403 to a token without
   * `repo`.
   */
  readonly apiUrl: string
  readonly clientId: string
  readonly clientSecret: string
  /** How it answers; tests change it as they go. */
  readonly behavior: UpstreamBehavior
  /** Every authorization request a browser brought it. */
  readonly authorizations: Array<URLSearchParams>
  /** Every token request's form parameters it received. */
  readonly tokenRequests: Array<URLSearchParams>
  /** Full token request records including Authorization headers. */
  readonly tokenExchanges: Array<RecordedTokenRequest>
  /** The access tokens its API received. */
  readonly apiCalls: Array<string | undefined>
}

interface ClientCredentials {
  readonly clientId?: string
  readonly clientSecret?: string
}

interface TokenEndpointBody {
  readonly access_token?: JsonValue
  readonly refresh_token?: JsonValue
  readonly scope?: JsonValue
}

function extractClientCredentials(
  authorization: string | undefined,
  parameters: URLSearchParams
): ClientCredentials {
  if (authorization?.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    if (separator >= 0) {
      return {
        clientId: decodeURIComponent(decoded.slice(0, separator).replaceAll('+', ' ')),
        clientSecret: decodeURIComponent(decoded.slice(separator + 1).replaceAll('+', ' '))
      }
    }
  }
  const clientId = parameters.get('client_id')
  const clientSecret = parameters.get('client_secret')
  return {
    ...(clientId !== null && { clientId }),
    ...(clientSecret !== null && { clientSecret })
  }
}

function addressPort(address: string | AddressInfo | null): number {
  if (typeof address !== 'object' || address === null) {
    throw new Error('Local upstream server has no TCP address')
  }
  return address.port
}

let issued = 0

/** Starts an upstream provider on a local port, which stops when the test finishes. */
export async function startUpstream(behavior: Partial<UpstreamBehavior> = {}): Promise<Upstream> {
  const codes = new Map<string, { challenge: string; redirectUri: string; scopes: Array<string> }>()
  /** Each refresh token issued, and the scopes of its grant. */
  const refreshTokens = new Map<string, ReadonlyArray<string>>()
  /** Each access token issued, and the scopes it grants. */
  const accessTokens = new Map<string, ReadonlyArray<string>>()
  const http = createHttpServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  onTestFinished(() => {
    http.close()
  })
  const origin = `http://127.0.0.1:${addressPort(http.address())}`
  const upstream: Upstream = {
    origin,
    authorizationUrl: `${origin}/login/oauth/authorize`,
    tokenUrl: `${origin}/login/oauth/access_token`,
    apiUrl: `${origin}/api/me`,
    clientId: 'upstream-client',
    clientSecret: 'upstream-secret',
    behavior: {
      approve: true,
      token: (_parameters, scopes) => {
        const accessToken = `upstream-access-${++issued}`
        return {
          body: { access_token: accessToken, token_type: 'bearer', scope: scopes.join(' ') }
        }
      },
      ...behavior
    },
    authorizations: [],
    tokenRequests: [],
    tokenExchanges: [],
    apiCalls: []
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', origin)
    if (url.pathname === '/login/oauth/authorize') {
      upstream.authorizations.push(url.searchParams)
      const redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
      redirect.searchParams.set('state', url.searchParams.get('state') ?? '')
      if (upstream.behavior.approve) {
        const code = `upstream-code-${++issued}`
        codes.set(code, {
          challenge: url.searchParams.get('code_challenge') ?? '',
          redirectUri: url.searchParams.get('redirect_uri') ?? '',
          scopes: (url.searchParams.get('scope') ?? '').split(/[\s,]+/).filter(Boolean)
        })
        redirect.searchParams.set('code', code)
      } else {
        redirect.searchParams.set('error', 'access_denied')
      }
      response.writeHead(302, { location: redirect.href }).end()
      return
    }
    if (url.pathname === '/api/me' || url.pathname === '/api/repos') {
      const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1]
      upstream.apiCalls.push(token)
      const scopes = token === undefined ? undefined : accessTokens.get(token)
      const status = !scopes
        ? 401
        : url.pathname === '/api/repos' && !scopes.includes('repo')
          ? 403
          : 200
      const body =
        status === 200
          ? url.pathname === '/api/me'
            ? { token }
            : [{ name: 'mcp' }]
          : { message: status === 401 ? 'Bad credentials' : 'Needs repo' }
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      return
    }
    if (url.pathname !== '/login/oauth/access_token' || request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const parameters = new URLSearchParams(await bodyOf(request))
    upstream.tokenRequests.push(parameters)
    upstream.tokenExchanges.push({ parameters, authorization: request.headers.authorization })
    const refuse = (error: string) =>
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error }))
    const creds = extractClientCredentials(request.headers.authorization, parameters)
    if (creds.clientId !== upstream.clientId || creds.clientSecret !== upstream.clientSecret) {
      refuse('invalid_client')
      return
    }
    let scopes: ReadonlyArray<string>
    if (parameters.get('grant_type') === 'authorization_code') {
      const grant = codes.get(parameters.get('code') ?? '')
      codes.delete(parameters.get('code') ?? '')
      if (
        !grant ||
        grant.redirectUri !== parameters.get('redirect_uri') ||
        (grant.challenge && (await s256(parameters.get('code_verifier') ?? '')) !== grant.challenge)
      ) {
        refuse('invalid_grant')
        return
      }
      scopes = grant.scopes
    } else if (parameters.get('grant_type') === 'refresh_token') {
      const granted = refreshTokens.get(parameters.get('refresh_token') ?? '')
      if (!granted) {
        refuse('invalid_grant')
        return
      }
      scopes = granted
    } else {
      refuse('unsupported_grant_type')
      return
    }
    const { status = 200, headers = {}, body } = upstream.behavior.token(parameters, scopes)
    if (typeof body === 'string') {
      response.writeHead(status, { 'content-type': 'text/html', ...headers }).end(body)
      return
    }
    const answer: TokenEndpointBody = body
    // The token grants the scopes it says, separated by spaces or, as GitHub writes them, commas.
    const parsedScopes =
      typeof answer.scope === 'string' ? answer.scope.split(/[\s,]+/).filter(Boolean) : undefined
    const granted = parsedScopes && parsedScopes.length > 0 ? parsedScopes : scopes
    if (typeof answer.access_token === 'string') {
      accessTokens.set(answer.access_token, granted)
    }
    if (typeof answer.refresh_token === 'string') {
      refreshTokens.set(answer.refresh_token, granted)
    }
    response
      .writeHead(status, { 'content-type': 'application/json', ...headers })
      .end(JSON.stringify(body))
  }

  return upstream
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Array<Buffer> = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString()
}

/** The S256 challenge of a PKCE verifier. */
export async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  )
  let binary = ''
  for (const byte of digest) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
