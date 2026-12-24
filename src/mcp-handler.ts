import type {
  OAuthHelpers,
  OAuthResourceAuth,
  OAuthResourceContext
} from '@cloudflare/workers-oauth-provider'
import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  readRequestBody
} from '@modelcontextprotocol/server'
import type { McpServer } from '@modelcontextprotocol/server'
import { createServer } from './server'
import type { RequestContext, ServerOptions } from './server'
import { connectionFromAuth } from './api-permissions'
import { ScopeChallenge } from './scope-challenge'
import { identifyClient, SPEC_BEHAVIOR } from './clients'
import type { ClientBehavior } from './clients'
import { AuthProps as AuthPropsSchema } from './auth/types'
import type { AuthProps } from './auth/types'
import { cachedToolListResponse } from './tools/tool-list-response'
import { getForgeToolList } from './isolate-cache'
import { protocolVersionHeader, userAgentProduct } from './metrics'
import { declaresMcpApps, mcpAppsLogLine } from './mcp-apps/capability'
import { MAX_REQUEST_BODY_SIZE } from './constants'

export const MCP_ROUTE = '/mcp'

const ALLOWED_MCP_HOSTNAMES = [
  ...localhostAllowedHostnames(),
  'staging.mcp.cloudflare.com',
  'mcp.cloudflare.com'
]

const ALLOWED_MCP_ORIGIN_HOSTNAMES = [
  ...localhostAllowedOrigins(),
  'staging.mcp.cloudflare.com',
  'mcp.cloudflare.com'
]

/**
 * Read the server options from the MCP URL query string.
 *
 * - `codemode` stays on unless the client passes exactly `false`, e.g.
 *   `/mcp?codemode=false`.
 * - `experimentalOutputSchema` is off unless it is exactly `true`. It applies
 *   only with `codemode=false`, e.g.
 *   `/mcp?codemode=false&experimentalOutputSchema=true`.
 * - Without `truncateToolResult`, `createServer` picks the default for the tool
 *   mode. With it, truncation is on unless the value is exactly `false`.
 */
function serverOptionsFromUrl(url: string): ServerOptions {
  const params = new URL(url).searchParams
  const truncate = params.get('truncateToolResult')
  const options = {
    codemode: params.get('codemode') !== 'false',
    experimentalOutputSchema: params.get('experimentalOutputSchema') === 'true'
  }
  return truncate === null ? options : { ...options, truncateToolResult: truncate !== 'false' }
}

/** `/mcp?scopeChallenge=http|tool` overrides the client's challenge delivery, for testing a client. */
function challengeDeliveryOverride(url: string): ClientBehavior['scopeChallenge'] | undefined {
  const value = new URL(url).searchParams.get('scopeChallenge')
  return value === 'http' || value === 'tool' ? value : undefined
}

/** The share of requests `mcpAppsLogLine` is logged for. */
const MCP_APPS_LOG_SAMPLE_RATE = 0.01

/**
 * The most of an over-limit body read and thrown away before answering `413`,
 * in bytes. Answering before the client has sent its body makes HTTP/2 clients
 * such as Rust's hyper report a reset stream instead of the `413`; reading the
 * rest first lets them see it. Each chunk is dropped as it arrives, so this
 * bounds the time spent, not memory: eight times the limit, ample for an
 * inline file that just missed it. Past it, the body is cancelled and the
 * client may see the reset.
 */
export const MAX_DISCARDED_BODY_SIZE = 32 * 1024 * 1024

/** Read and drop what is left of a request body, up to `MAX_DISCARDED_BODY_SIZE` bytes. */
async function discardBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) {
    return
  }
  const reader = body.getReader()
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        return
      }
      received += value.byteLength
      if (received > MAX_DISCARDED_BODY_SIZE) {
        await reader.cancel()
        return
      }
    }
  } catch {
    // The client stopped sending; there is nothing left to read.
  } finally {
    reader.releaseLock()
  }
}

/**
 * The SDK's `413` for a body over `MAX_REQUEST_BODY_SIZE`, with the same JSON-RPC
 * error and message, sent once the body has been read to its end.
 */
async function requestBodyTooLarge(request: Request): Promise<Response> {
  await discardBody(request.body)
  return withCors(
    Response.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32_000,
          message: `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BODY_SIZE} bytes`
        },
        id: null
      },
      { status: 413 }
    ),
    request
  )
}

/** Whether a request declares a body over `MAX_REQUEST_BODY_SIZE` in its `Content-Length`. */
function declaresTooLargeBody(request: Request): boolean {
  return Number(request.headers.get('Content-Length')) > MAX_REQUEST_BODY_SIZE
}

/** A POST's body, parsed, or `tooLarge` when it is over `MAX_REQUEST_BODY_SIZE`. */
type ParsedBody = { readonly tooLarge: true } | { readonly tooLarge: false; readonly body: unknown }

/**
 * A POST's JSON-RPC body, read from a clone so the request stays readable. The
 * body is `undefined` when it isn't JSON; the SDK answers that.
 */
async function parsedBodyOf(request: Request): Promise<ParsedBody> {
  if (request.method !== 'POST') {
    return { tooLarge: false, body: undefined }
  }
  try {
    // Inside the try: cloning a body that is already used throws, and that
    // falls through to the SDK like any other unreadable body.
    const clone = request.clone()
    const read = await readRequestBody(clone, MAX_REQUEST_BODY_SIZE)
    if (read.tooLarge) {
      // Stop the tee buffering for the clone; the request's own body is drained.
      await clone.body?.cancel()
      return { tooLarge: true }
    }
    return { tooLarge: false, body: read.text.length === 0 ? undefined : JSON.parse(read.text) }
  } catch {
    return { tooLarge: false, body: undefined }
  }
}

function createAuthenticatedHandler(props: AuthProps, context: RequestContext) {
  return createMcpHandler(
    ({ requestInfo }) => {
      if (!requestInfo) {
        throw new Error('The Cloudflare MCP server requires an HTTP request')
      }

      return createServer(props, serverOptionsFromUrl(requestInfo.url), context)
    },
    { maxRequestBodySize: MAX_REQUEST_BODY_SIZE }
  )
}

// Handler options other than maxRequestBodySize are intentionally omitted.
// The SDK defaults to:
// - stateless 2025 compatibility, with a fresh server and no protocol session,
//   though 2025-era POSTs never reach it: serveLegacyAsJson answers them
// - automatic JSON/SSE response shaping for 2026-07-28 requests (JSON unless
//   a notification has to stream before the result)

/**
 * Serve a 2025-era POST as one JSON response, not the SSE stream the SDK's
 * stateless fallback opens before the tool runs.
 *
 * - The status is still open when a tool asks for a step-up, so a `403` can
 *   replace the result.
 * - Cloudflare's edge compresses JSON (the direct `tools/list` goes from
 *   3.7 MB to ~290 KB with brotli) but never `text/event-stream`.
 * - There is no stream to build or frame per request.
 *
 * Nothing here streams: no tool sends progress or asks the client anything
 * mid-call. The cost is the SSE keep-alive comment every 15 s: a long call
 * now sends no bytes until its result. Cloudflare's edge kept a silent
 * response open for 310 s in testing, so the limits are clients':
 *
 * - The TypeScript SDK times a request out after 60 s whatever the transport;
 *   only progress notifications reset it, never SSE comments.
 * - The Python SDK's httpx read timeout is 300 s between bytes. Keep-alives
 *   reset it, so over SSE a call could outlast 300 s; as JSON it cannot.
 * - A proxy with a shorter idle timeout cuts a silent response sooner.
 */
async function serveLegacyAsJson(request: Request, server: McpServer): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE
  })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request)
  } finally {
    await transport.close()
    await server.close()
  }
}

/** Validate the deployment boundary before authentication or MCP dispatch. */
export function rejectInvalidMcpRequest(
  request: Request,
  mcpResource?: string
): Response | undefined {
  const deployedHostname = deployedHostnameOf(mcpResource)
  return (
    hostHeaderValidationResponse(request, [...ALLOWED_MCP_HOSTNAMES, ...deployedHostname]) ??
    originValidationResponse(request, [...ALLOWED_MCP_ORIGIN_HOSTNAMES, ...deployedHostname])
  )
}

function deployedHostnameOf(mcpResource: string | undefined): Array<string> {
  if (!mcpResource || !URL.canParse(mcpResource)) {
    return []
  }
  const url = new URL(mcpResource)
  return url.protocol === 'https:' ? [url.hostname] : []
}

function corsHeaders(request: Request): Headers | undefined {
  const origin = request.headers.get('Origin')
  if (!origin) {
    return undefined
  }

  const requestedHeaders = request.headers.get('Access-Control-Request-Headers')
  const headers = new Headers({
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers':
      requestedHeaders ??
      'Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'WWW-Authenticate',
    Vary: 'Origin'
  })
  return headers
}

function withCors(response: Response, request: Request): Response {
  const cors = corsHeaders(request)
  if (!cors) {
    return response
  }

  const headers = new Headers(response.headers)
  for (const [name, value] of cors) {
    headers.set(name, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

/** Serve an allowed browser preflight without invoking authentication or a server factory. */
export function handleMcpPreflight(request: Request): Response {
  return new Response(null, { status: 204, headers: corsHeaders(request) })
}

/** Reads a registered OAuth client's redirect URIs. */
export type LookupRedirectUris = (clientId: string) => Promise<ReadonlyArray<string>>

async function lookupClientBehavior(
  clientId: string | undefined,
  lookupRedirectUris: LookupRedirectUris
): Promise<ClientBehavior> {
  if (!clientId) {
    return SPEC_BEHAVIOR
  }
  const { behavior } = await identifyClient({
    clientId,
    redirectUris: () => lookupRedirectUris(clientId)
  })
  return behavior
}

/**
 * How this request's client takes a step-up challenge: the URL override, else
 * its behavior in `src/clients.ts`. Called only once a tool has recorded a
 * challenge.
 */
async function challengeDelivery(
  url: string,
  clientId: string,
  lookupRedirectUris: LookupRedirectUris
): Promise<ClientBehavior['scopeChallenge']> {
  return (
    challengeDeliveryOverride(url) ??
    (await lookupClientBehavior(clientId, lookupRedirectUris)).scopeChallenge
  )
}

/** What the MCP route receives besides the request and `ctx.props`. */
export interface AuthenticatedRequest {
  /** The Worker environment. MCP Events are served only when it is present. */
  readonly env?: Env
  /** `ctx.auth` from workers-oauth-provider: the verified token's client and scopes. */
  readonly auth?: OAuthResourceAuth
  /** Reads a registered client's redirect URIs, to identify it (`src/clients.ts`). */
  readonly lookupRedirectUris?: LookupRedirectUris
}

/**
 * Serve one authenticated MCP exchange with a fresh SDK v2 server instance.
 *
 * @param request - The MCP HTTP request.
 * @param rawProps - `ctx.props` from workers-oauth-provider.
 * @param authenticated - The Worker environment, the verified token, and a client lookup.
 */
export async function handleAuthenticatedMcpRequest(
  request: Request,
  rawProps: unknown,
  { env, auth, lookupRedirectUris = async () => [] }: AuthenticatedRequest = {}
): Promise<Response> {
  if (new URL(request.url).pathname !== MCP_ROUTE) {
    return new Response('Not Found', { status: 404 })
  }

  const rejected = rejectInvalidMcpRequest(request, env?.MCP_RESOURCE)
  if (rejected) {
    return rejected
  }

  const props = AuthPropsSchema.parse(rawProps)
  // Before any clone of the body is made.
  if (request.method === 'POST' && declaresTooLargeBody(request)) {
    return requestBodyTooLarge(request)
  }
  const options = serverOptionsFromUrl(request.url)
  if (!options.codemode) {
    // 2025-era listings never carry output schemas.
    const listed = await cachedToolListResponse(request, () => getForgeToolList())
    if (listed) {
      return withCors(listed, request)
    }
  }
  const parsed = await parsedBodyOf(request)
  if (parsed.tooLarge) {
    return requestBodyTooLarge(request)
  }
  const { body } = parsed
  const mcpApps = declaresMcpApps(body)
  // A 1% sample of which clients declare MCP Apps, to check that the hosts
  // that render them (Claude, ChatGPT) do.
  if (Math.random() < MCP_APPS_LOG_SAMPLE_RATE) {
    const line = mcpAppsLogLine(body, mcpApps)
    if (line) {
      console.log(line)
    }
  }
  const connection = connectionFromAuth(auth)
  // Only tokens this server issued can step up; their tools can ask for a scope.
  const issued = connection.kind === 'oauth' ? auth : undefined
  const scopeChallenge = new ScopeChallenge(issued)
  // Both serving paths build their server from this one context, so neither drops MCP Events.
  const context: RequestContext = {
    connection,
    scopeChallenge,
    client: {
      userAgent: userAgentProduct(request.headers.get('User-Agent')),
      protocolVersion: protocolVersionHeader(request.headers.get('MCP-Protocol-Version'))
    },
    mcpApps,
    ...(env && {
      events: {
        env,
        bearer: request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? '',
        lookupErrorCodes: async () =>
          (await lookupClientBehavior(issued?.clientId, lookupRedirectUris)).eventErrorCodes
      }
    })
  }

  const response =
    request.method === 'POST' &&
    (await isLegacyRequest(request, body, { maxRequestBodySize: MAX_REQUEST_BODY_SIZE }))
      ? await serveLegacyAsJson(request, createServer(props, options, context))
      : await createAuthenticatedHandler(props, context).fetch(request)

  const challenge = scopeChallenge.response
  if (
    challenge &&
    issued?.clientId &&
    response.headers.get('Content-Type')?.includes('application/json') &&
    (await challengeDelivery(request.url, issued.clientId, lookupRedirectUris)) === 'http'
  ) {
    await response.body?.cancel()
    return withCors(challenge, request)
  }
  return withCors(response, request)
}

/** workers-oauth-provider API handler: `ctx.props` holds the grant, `ctx.auth` the verified token. */
export const oauthMcpHandler = {
  // The provider's apiHandlers type predates ctx.auth, so it is optional here.
  fetch(
    request: Request,
    env: Env & { OAUTH_PROVIDER?: OAuthHelpers },
    ctx: ExecutionContext & Partial<Pick<OAuthResourceContext<unknown>, 'auth'>>
  ) {
    return handleAuthenticatedMcpRequest(request, ctx.props, {
      env,
      auth: ctx.auth,
      lookupRedirectUris: async (clientId) => {
        const client = await env.OAUTH_PROVIDER?.lookupClient(clientId)
        return client?.redirectUris ?? []
      }
    })
  }
}
