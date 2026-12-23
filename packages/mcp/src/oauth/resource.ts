import { OAuthError, insufficientScope } from '@cloudflare/workers-oauth-provider'
import type {
  OAuthResourceAuth,
  OAuthResourceTokenValidation
} from '@cloudflare/workers-oauth-provider'
import type { Context } from '../index.js'
import { unionScopes } from './client.js'
import type { OAuth2Token } from './client.js'
import type { AuthContext } from './auth.js'
import { createProviderContext } from './provider-context.js'

const PROTECTED_RESOURCE_PREFIX = '/.well-known/oauth-protected-resource'
const NO_CACHE_HEADERS = {
  'cache-control': 'no-store',
  pragma: 'no-cache'
}

/**
 * Verified token details returned by {@link TokenValidator}. Extends the Workers
 * OAuth Provider shape so external JWKS/OIDC resource servers can return
 * `principal` directly and omit `props` when unused.
 */
export type ResourceTokenValidation<Props = unknown> = Omit<
  OAuthResourceTokenValidation<Props>,
  'props'
> & {
  readonly props?: Props
  readonly principal?: string
}

/** Validates a bearer token for an MCP endpoint URL. */
export type TokenValidator<Env = unknown, Props = unknown> = (
  env: Env,
  request: Request
) => (resource: string, token: string) => Promise<ResourceTokenValidation<Props> | null>

/** Options for {@link createResourceAuth}. */
export interface ResourceAuthOptions<Env = unknown, Props = unknown> {
  /** Public URL of the MCP endpoint, such as `https://mcp.example.com/mcp`. */
  readonly resource: string
  /** Issuer URLs of the authorization servers trusted for this endpoint. */
  readonly authorizationServers: ReadonlyArray<string>
  /** Scopes allowed in {@link stepUp} challenges. Must include every scope in `requiredScopes`. */
  readonly scopes?: ReadonlyArray<string>
  /** Minimum scopes advertised in protected-resource metadata and `401` challenges. */
  readonly requiredScopes?: ReadonlyArray<string>
  /** Display name published as `resource_name` in protected-resource metadata. */
  readonly resourceName?: string
  /**
   * Validates a bearer token for this endpoint. Pass a Service Binding call to a separate
   * Auth Worker (`(env) => (resource, token) => env.AUTH_SERVER.validateToken(resource, token)`)
   * or a local `OAuthAuthorizationServer` (`(env) => (resource, token) => authServer.validateToken(resource, token, env)`).
   */
  readonly validateToken: TokenValidator<Env, Props>
}

/** Result of {@link ResourceAuth.authenticate}. */
export type AuthResult<Props = unknown> =
  | {
      readonly ok: true
      readonly context: Context
      readonly auth: AuthContext<Props>
      readonly token?: OAuth2Token
    }
  | { readonly ok: false; readonly response: Response }

/** Protected-resource metadata handler and Bearer token authenticator for an MCP Worker. */
export interface ResourceAuth<Env = unknown, Props = unknown> {
  /** Public URL of the MCP endpoint. */
  readonly resource: string
  /** URL of the protected-resource metadata document. */
  readonly metadataUrl: string
  /**
   * Serves `/.well-known/oauth-protected-resource/*`. Returns `null` for all other
   * requests so your router can handle them.
   */
  handle(request: Request): Response | null
  /**
   * Checks the request's Bearer token. Returns `{ ok: true, context, auth, token }` on
   * success, or `{ ok: false, response }` with a `401`/`403` response on failure.
   */
  authenticate(
    request: Request,
    env: Env,
    options?: { readonly context?: Context }
  ): Promise<AuthResult<Props>>
}

function parseCanonicalUrl(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new TypeError(`Invalid canonical resource URL: ${value}`)
  }
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new TypeError(`Resource URL must use https (or http on loopback): ${value}`)
  }
  if (parsed.hash) {
    throw new TypeError(`Resource URL must not contain a fragment: ${value}`)
  }
  return parsed
}

function resourceMetadataUrlOf(resourceUrl: URL): URL {
  const suffix = resourceUrl.pathname === '/' ? '' : resourceUrl.pathname
  return new URL(`${resourceUrl.origin}${PROTECTED_RESOURCE_PREFIX}${suffix}${resourceUrl.search}`)
}

function normalizeOriginAndPath(value: string): string | undefined {
  try {
    const parsed = new URL(value)
    return `${parsed.origin}${parsed.pathname}${parsed.search}`
  } catch {
    return undefined
  }
}

function resourceMatches(actual: string, expected: string): boolean {
  const normalizedActual = normalizeOriginAndPath(actual)
  const normalizedExpected = normalizeOriginAndPath(expected)
  return normalizedActual !== undefined && normalizedActual === normalizedExpected
}

function parseBearerToken(authorization: string | null): string | undefined {
  if (!authorization) {
    return undefined
  }
  const match = /^Bearer[\t ]+([^\s,]+)$/i.exec(authorization)
  return match?.[1]
}

function isValidTokenValidation(
  validation: ResourceTokenValidation<unknown> | null,
  canonicalResource: string
): validation is ResourceTokenValidation<unknown> {
  if (!validation || typeof validation !== 'object') {
    return false
  }
  if (
    typeof validation.audience !== 'string' ||
    !resourceMatches(validation.audience, canonicalResource)
  ) {
    return false
  }
  if (validation.expiresAt !== undefined) {
    if (typeof validation.expiresAt !== 'number' || !Number.isFinite(validation.expiresAt)) {
      return false
    }
    if (validation.expiresAt <= Date.now() / 1000) {
      return false
    }
  }
  if (validation.scope !== undefined && !Array.isArray(validation.scope)) {
    return false
  }
  return true
}

/**
 * Creates a protected-resource metadata handler and Bearer token authenticator.
 *
 * Works in split-worker setups (validating tokens over a Service Binding to a separate
 * Auth Worker, with no `OAUTH_KV` or upstream secrets in the MCP Worker) and in
 * single-worker setups (calling `OAuthAuthorizationServer.validateToken` directly).
 */
export function createResourceAuth<Env = unknown, Props = unknown>(
  options: ResourceAuthOptions<Env, Props>
): ResourceAuth<Env, Props> {
  const resourceUrl = parseCanonicalUrl(options.resource)
  if (options.authorizationServers.length === 0) {
    throw new TypeError('authorizationServers must contain at least one issuer URL')
  }
  for (const issuer of options.authorizationServers) {
    parseCanonicalUrl(issuer)
  }
  if (options.scopes && options.requiredScopes) {
    const supported = new Set(options.scopes)
    for (const scope of options.requiredScopes) {
      if (!supported.has(scope)) {
        throw new Error(`The required scope ${scope} is not in scopes`)
      }
    }
  }

  const canonicalResource = resourceUrl.href
  const metadataUrl = resourceMetadataUrlOf(resourceUrl)
  const baselineScopes = (options.requiredScopes ?? []).filter(
    (scope) => scope !== 'offline_access'
  )
  const metadata = {
    resource: canonicalResource,
    authorization_servers: [...options.authorizationServers],
    ...(baselineScopes.length > 0 && { scopes_supported: baselineScopes }),
    bearer_methods_supported: ['header'],
    ...(options.resourceName !== undefined && { resource_name: options.resourceName })
  }

  function bearerChallenge(invalidToken: boolean): Response {
    let challenge = `Bearer realm="OAuth", resource_metadata="${metadataUrl.href}"`
    if (invalidToken) {
      challenge += ', error="invalid_token"'
    }
    if (baselineScopes.length > 0) {
      challenge += `, scope="${baselineScopes.join(' ')}"`
    }
    return new Response(null, {
      status: 401,
      headers: { ...NO_CACHE_HEADERS, 'www-authenticate': challenge }
    })
  }

  function oauthErrorResponse(error: OAuthError): Response {
    const headers = new Headers({
      ...NO_CACHE_HEADERS,
      'content-type': 'application/json',
      ...error.headers
    })
    let status = error.statusCode
    if (error.code === 'invalid_token') {
      status = 401
      if (!headers.has('www-authenticate')) {
        const challenge = bearerChallenge(true).headers.get('www-authenticate')
        if (challenge) {
          headers.set('www-authenticate', challenge)
        }
      }
    } else if (error.code === 'insufficient_scope') {
      status = 403
      if (!headers.has('www-authenticate')) {
        const scopes = [...new Set(error.requiredScopes ?? baselineScopes)]
        const scopePart = scopes.length > 0 ? `, scope="${scopes.join(' ')}"` : ''
        headers.set(
          'www-authenticate',
          `Bearer realm="OAuth", error="insufficient_scope"${scopePart}, resource_metadata="${metadataUrl.href}"`
        )
      }
    }
    return new Response(
      JSON.stringify({
        error: error.code,
        ...(error.description && { error_description: error.description })
      }),
      { status, headers }
    )
  }

  return {
    resource: canonicalResource,
    metadataUrl: metadataUrl.href,

    handle(request) {
      const url = new URL(request.url)
      if (url.origin !== metadataUrl.origin || url.pathname !== metadataUrl.pathname) {
        return null
      }
      if (metadataUrl.search && url.search !== metadataUrl.search) {
        return null
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      const headers = new Headers({
        ...NO_CACHE_HEADERS,
        'content-type': 'application/json'
      })
      const body = request.method === 'HEAD' ? null : JSON.stringify(metadata)
      return new Response(body, { status: 200, headers })
    },

    async authenticate(request, env, authenticateOptions) {
      const bearer = parseBearerToken(request.headers.get('authorization'))
      if (!bearer) {
        return { ok: false, response: bearerChallenge(false) }
      }
      let validation: ResourceTokenValidation<Props> | null
      try {
        validation = await options.validateToken(env, request)(canonicalResource, bearer)
      } catch (error) {
        if (error instanceof OAuthError) {
          return { ok: false, response: oauthErrorResponse(error) }
        }
        return {
          ok: false,
          response: new Response(
            JSON.stringify({
              error: 'temporarily_unavailable',
              error_description: 'Token validation failed'
            }),
            {
              status: 503,
              headers: { ...NO_CACHE_HEADERS, 'content-type': 'application/json' }
            }
          )
        }
      }
      if (!isValidTokenValidation(validation, canonicalResource)) {
        return { ok: false, response: bearerChallenge(true) }
      }
      const verified: OAuthResourceAuth = {
        token: bearer,
        audience: canonicalResource,
        ...(validation.expiresAt !== undefined && { expiresAt: validation.expiresAt }),
        scope: [...(validation.scope ?? [])],
        ...(validation.userId !== undefined && { userId: validation.userId }),
        ...(validation.clientId !== undefined && { clientId: validation.clientId })
      }
      if (
        baselineScopes.length > 0 &&
        !baselineScopes.every((scope) => verified.scope.includes(scope))
      ) {
        const held = verified.scope.filter((scope) => scope !== 'offline_access')
        return {
          ok: false,
          response: insufficientScope(verified, unionScopes(held, baselineScopes))
        }
      }
      const result = createProviderContext<Props>(
        { auth: verified, props: validation.props },
        {
          ...(validation.principal !== undefined && { principal: validation.principal }),
          // External JWKS IdP JWTs often omit azp/client_id; RFC 9728 clients
          // still step up via resource_metadata, so allow stepUp() here.
          canStepUp: true,
          ...(options.scopes !== undefined && { scopes: options.scopes }),
          ...(baselineScopes.length > 0 && { requiredScopes: baselineScopes }),
          request,
          ...(authenticateOptions?.context !== undefined && {
            context: authenticateOptions.context
          })
        }
      )
      return { ok: true, ...result }
    }
  }
}
