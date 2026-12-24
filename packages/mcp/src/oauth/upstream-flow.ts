import {
  AuthorizationError,
  OAuthError,
  authorizationErrorRedirect
} from '@cloudflare/workers-oauth-provider'
import type {
  AuthRequest,
  ConsentDescription,
  OAuthHelpers,
  RememberConsentOptions,
  TokenExchangeCallbackOptions,
  TokenExchangeCallbackResult
} from '@cloudflare/workers-oauth-provider'
import { OAuth2Error, pkce, toOAuth2Client } from './client.js'
import type { JsonObject, OAuth2Client, OAuth2Config, OAuth2Token } from './client.js'
import { packGrantProps, sanitizeErrorDescription, unpackGrantProps } from './context.js'
import { consentPage, errorPage } from './pages.js'

/** Default lead time before upstream expiry when a refresh renews the upstream token, in seconds. */
const REFRESH_MARGIN = 300

/** Default maximum lifetime for issued MCP access tokens, in seconds. */
const ACCESS_TOKEN_TTL = 3600

/** User identity and grant data returned by `resolveGrant`. */
export interface GrantResolution<Props = unknown> {
  /**
   * Stable ID for the signed-in user. Must be non-empty and must not contain `:`.
   */
  readonly userId: string
  /**
   * Explicit application principal surfaced via `principalOf(context)`.
   * Omitted unless set; never derived from `userId` or `clientId`.
   */
  readonly principal?: string
  /** Scopes to grant the MCP client. Defaults to the intersection of requested and upstream scopes. */
  readonly scopes?: ReadonlyArray<string>
  /** Custom data encrypted into the grant and kept across token refreshes. */
  readonly props?: Props
  /** Plain metadata stored on the grant for listing and auditing. */
  readonly metadata?: JsonObject
}

/** Custom consent page renderer for {@link handleUpstream}. */
export type ConsentRenderer = (
  consent: ConsentDescription,
  handle: string,
  info: { readonly serverHost: string; readonly upstreamHost: string }
) => string | Response | Promise<string | Response>

/** Consent page options for {@link handleUpstream}. */
export interface ConsentOptions {
  /** Returns consent page HTML or a custom `Response`. */
  readonly render?: ConsentRenderer
  /** Stores approved consents in a signed cookie so returning users skip the consent page. */
  readonly remember?: RememberConsentOptions
}

/** Options for {@link handleUpstream}. */
export interface UpstreamFlowOptions<Props = unknown> {
  /** Path for the consent page and form post. Defaults to `'/authorize'`. */
  readonly authorizePath?: string
  /** Path for the upstream provider's callback. Defaults to `'/callback'`. */
  readonly callbackPath?: string
  /**
   * Public callback URL sent as `redirect_uri` to the upstream provider.
   * Defaults to `callbackPath` on the incoming request's origin.
   */
  readonly callbackUrl?: string
  /**
   * Maps an upstream token (including `token.raw`) to a stable `userId`, granted
   * `scopes`, and encrypted `props`. Return `null` to reject sign-in with `access_denied`.
   */
  readonly resolveGrant?: (input: {
    readonly token: OAuth2Token
    readonly requestedScopes: ReadonlyArray<string>
    readonly request: Request
  }) => Promise<GrantResolution<Props> | null> | GrantResolution<Props> | null
  /** Consent page rendering and approval memory options. */
  readonly consent?: ConsentOptions
}

/** Refresh timing and lifetime options for {@link refreshUpstream}. */
export interface RefreshUpstreamOptions {
  /**
   * Upstream refresh rule during a downstream `refresh_token` request:
   * - `'expiring'` (default): refresh only when `expiresAt` is within `marginSeconds`.
   * - `'always'`: refresh on every downstream refresh, including grants without `expiresAt`.
   */
  readonly strategy?: 'expiring' | 'always'
  /** Seconds before upstream expiry to refresh in `'expiring'` mode. Defaults to `300`. */
  readonly marginSeconds?: number
  /** Maximum lifetime of issued MCP access tokens, in seconds. Defaults to `3600`. */
  readonly maxAccessTokenTTL?: number
}

function seconds(): number {
  return Math.floor(Date.now() / 1000)
}

function html(body: string, status: number, headers = new Headers()): Response {
  headers.set('content-type', 'text/html; charset=utf-8')
  return new Response(body, { status, headers })
}

function redirect(location: string, headers = new Headers()): Response {
  headers.set('location', location)
  return new Response(null, { status: 302, headers })
}

function withSecurityHeaders(response: Response, headers: Headers): Response {
  const merged = new Headers(response.headers)
  headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') {
      merged.append(key, value)
    } else if (!merged.has(key)) {
      merged.set(key, value)
    }
  })
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged
  })
}

function upstreamHostOf(client: OAuth2Client, callbackUrl: string): string {
  try {
    return client.authorizeUrl({ redirectUri: callbackUrl, state: 'preview', scopes: [] }).host
  } catch {
    return 'the upstream provider'
  }
}

/**
 * Starts the upstream sign-in redirect: creates PKCE parameters (unless disabled on
 * `upstream`), saves state with `oauth.beginUpstream`, and returns the `302` redirect.
 *
 * Call this from a custom `GET`/`POST /authorize` handler while letting
 * {@link handleUpstream} handle `GET /callback`.
 */
export async function redirectToUpstream(
  oauth: OAuthHelpers,
  authRequest: AuthRequest,
  upstream: OAuth2Config | OAuth2Client,
  callbackUrl: string,
  existingHeaders?: Headers
): Promise<Response> {
  const client = toOAuth2Client(upstream)
  const usePkce = client.pkce ?? true
  const challengePair = usePkce ? await pkce() : undefined
  const { state, headers } = await oauth.beginUpstream(authRequest, {
    data: challengePair ? { verifier: challengePair.verifier } : {},
    ...(existingHeaders !== undefined && { headers: existingHeaders })
  })
  const location = client.authorizeUrl({
    redirectUri: callbackUrl,
    state,
    scopes: authRequest.scope,
    ...(challengePair !== undefined && { codeChallenge: challengePair.challenge })
  })
  return redirect(location.href, headers)
}

/**
 * Serves the interactive OAuth routes (`GET /authorize`, `POST /authorize`, and
 * `GET /callback`) using `OAuthHelpers` and an {@link OAuth2Client}.
 *
 * Returns `null` for all other routes so your router can handle them.
 */
export async function handleUpstream<Props = unknown>(
  request: Request,
  oauth: OAuthHelpers,
  upstream: OAuth2Config | OAuth2Client,
  options: UpstreamFlowOptions<Props> = {}
): Promise<Response | null> {
  const url = new URL(request.url)
  const authorizePath = options.authorizePath ?? '/authorize'
  const callbackPath = options.callbackPath ?? '/callback'
  const isAuthorizeGet = url.pathname === authorizePath && request.method === 'GET'
  const isAuthorizePost = url.pathname === authorizePath && request.method === 'POST'
  const isCallbackGet = url.pathname === callbackPath && request.method === 'GET'

  if (!isAuthorizeGet && !isAuthorizePost && !isCallbackGet) {
    return null
  }

  const client = toOAuth2Client(upstream)
  const callbackUrl = options.callbackUrl ?? new URL(callbackPath, url.origin).href
  const upstreamHost = upstreamHostOf(client, callbackUrl)

  try {
    if (isAuthorizeGet) {
      const authRequest = await oauth.parseAuthRequest(request)
      const remember = options.consent?.remember
      if (remember && (await oauth.isConsentRemembered(request, authRequest, remember))) {
        return await redirectToUpstream(oauth, authRequest, client, callbackUrl)
      }
      const consent = await oauth.describeConsent(authRequest)
      const { handle, headers } = await oauth.beginConsent(authRequest)
      const info = { serverHost: url.host, upstreamHost }
      const rendered = options.consent?.render
        ? await options.consent.render(consent, handle, info)
        : consentPage(consent, handle, { ...info, authorizePath })
      if (typeof rendered === 'string') {
        return html(rendered, 200, headers)
      }
      return withSecurityHeaders(rendered, headers)
    }

    if (isAuthorizePost) {
      const form = await request.formData()
      const field = form.get('handle')
      const handle = typeof field === 'string' ? field : ''
      if (form.get('action') !== 'approve') {
        const { headers } = await oauth.denyConsent(request, handle)
        return new Response(null, { status: 302, headers })
      }
      const remember = options.consent?.remember
      const approved = await oauth.approveConsent(
        request,
        handle,
        remember ? { remember } : undefined
      )
      return await redirectToUpstream(
        oauth,
        approved.request,
        client,
        callbackUrl,
        approved.headers
      )
    }

    // GET callbackPath
    const {
      request: original,
      data,
      headers
    } = await oauth.finishUpstream<{ readonly verifier?: string }>(request)
    const code = url.searchParams.get('code')
    if (url.searchParams.has('error') || !code) {
      return redirect(
        authorizationErrorRedirect(
          original,
          'access_denied',
          `${upstreamHost} did not authorize the request`
        ),
        headers
      )
    }
    let token: OAuth2Token
    try {
      token = await client.exchange({
        code,
        redirectUri: callbackUrl,
        ...(data.verifier !== undefined && { codeVerifier: data.verifier })
      })
    } catch (error) {
      const detail =
        error instanceof OAuth2Error
          ? error.code
          : error instanceof Error
            ? error.message
            : String(error)
      const description = sanitizeErrorDescription(
        `${upstreamHost} refused the authorization: ${detail}`
      )
      return redirect(authorizationErrorRedirect(original, 'server_error', description), headers)
    }

    let resolved: GrantResolution<Props> | undefined
    if (options.resolveGrant) {
      const grant = await options.resolveGrant({
        token,
        requestedScopes: original.scope,
        request
      })
      if (grant === null) {
        return redirect(
          authorizationErrorRedirect(original, 'access_denied', 'Authorization was denied'),
          headers
        )
      }
      resolved = grant
    }

    const granted = token.scopes
    const scope =
      resolved?.scopes !== undefined
        ? [...resolved.scopes]
        : granted !== undefined
          ? original.scope.filter((requested) => granted.includes(requested))
          : original.scope

    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: resolved?.userId ?? crypto.randomUUID(),
      metadata: resolved?.metadata ?? {},
      scope,
      props: packGrantProps(
        token,
        resolved?.props,
        resolved?.scopes !== undefined,
        resolved?.principal
      )
    })
    return redirect(redirectTo, headers)
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return error.redirectTo ? redirect(error.redirectTo) : html(errorPage(error.description), 400)
    }
    if (error instanceof Error && error.name === 'CimdFetchError') {
      return html(
        errorPage(`The client's metadata document could not be read: ${error.message}`),
        400
      )
    }
    throw error
  }
}

/** Computes the MCP access token lifetime, capping to `maxTTL` and enforcing the 60s KV minimum. */
function lifetime(
  token: OAuth2Token,
  maxTTL: number,
  hasExplicitMaxTTL: boolean
): TokenExchangeCallbackResult | undefined {
  if (token.expiresAt === undefined) {
    return hasExplicitMaxTTL ? { accessTokenTTL: Math.max(60, maxTTL) } : undefined
  }
  return { accessTokenTTL: Math.max(60, Math.min(maxTTL, token.expiresAt - seconds())) }
}

/**
 * Computes the effective `accessTokenScope` for a token issuance.
 *
 * When grant scopes were not custom-mapped by `resolveGrant`, intersects the
 * downstream `requestedScope` with the current upstream token's scopes so
 * narrowed upstream scopes stay enforced across consecutive refreshes and
 * cached-token reuses.
 */
function effectiveScopes(
  requestedScope: ReadonlyArray<string>,
  token: OAuth2Token,
  customScopes: boolean | undefined
): Array<string> | undefined {
  if (customScopes || token.scopes === undefined) {
    return undefined
  }
  return requestedScope.filter((requested) => token.scopes?.includes(requested))
}

/**
 * `tokenExchangeCallback` handler for `OAuthAuthorizationServer`.
 *
 * Caps MCP access token lifetimes to the upstream token's expiry, refreshes upstream
 * tokens while keeping custom grant `props`, narrows scopes when the upstream provider
 * narrows them, revokes grants on terminal failures, and forwards `429` + `Retry-After`.
 */
export async function refreshUpstream<Env>(
  upstream: OAuth2Config | OAuth2Client,
  options: TokenExchangeCallbackOptions<Env>,
  refreshOptions: RefreshUpstreamOptions = {}
): Promise<TokenExchangeCallbackResult | undefined> {
  const { token, props: user, principal, customScopes } = unpackGrantProps(options.props)
  if (!token) {
    return undefined
  }
  const strategy = refreshOptions.strategy ?? 'expiring'
  const marginSeconds = refreshOptions.marginSeconds ?? REFRESH_MARGIN
  const hasExplicitMaxTTL = refreshOptions.maxAccessTokenTTL !== undefined
  const maxAccessTokenTTL = refreshOptions.maxAccessTokenTTL ?? ACCESS_TOKEN_TTL

  const reuseResult = (): TokenExchangeCallbackResult | undefined => {
    const ttl = lifetime(token, maxAccessTokenTTL, hasExplicitMaxTTL)
    const accessTokenScope = effectiveScopes(options.requestedScope, token, customScopes)
    if (!ttl && accessTokenScope === undefined) {
      return undefined
    }
    return {
      ...ttl,
      ...(accessTokenScope !== undefined && { accessTokenScope })
    }
  }

  if (options.grantType !== 'refresh_token') {
    return reuseResult()
  }
  if (
    strategy === 'expiring' &&
    (token.expiresAt === undefined || token.expiresAt - seconds() > marginSeconds)
  ) {
    return reuseResult()
  }
  const client = toOAuth2Client(upstream)
  const upstreamHost = upstreamHostOf(client, 'https://callback.invalid/callback')
  if (token.refreshToken === undefined || !client.refresh) {
    if (token.expiresAt !== undefined && token.expiresAt <= seconds()) {
      throw new OAuthError('invalid_grant', {
        description: `The ${upstreamHost} access token expired, and can't be refreshed`
      })
    }
    return reuseResult()
  }
  let refreshed: OAuth2Token
  try {
    refreshed = await client.refresh(token)
  } catch (error) {
    if (error instanceof OAuth2Error) {
      if (error.terminal) {
        throw new OAuthError('invalid_grant', {
          description: sanitizeErrorDescription(
            `${upstreamHost} refused to refresh the grant: ${error.code}`
          )
        })
      }
      if (error.status === 429) {
        throw new OAuthError('temporarily_unavailable', {
          description: sanitizeErrorDescription(
            `${upstreamHost} rate-limited refreshing the grant: ${error.code}`
          ),
          statusCode: 429,
          ...(error.retryAfter !== undefined && { headers: { 'Retry-After': error.retryAfter } })
        })
      }
      if (
        error.status >= 500 ||
        error.code === 'temporarily_unavailable' ||
        error.code === 'slow_down'
      ) {
        throw new OAuthError('temporarily_unavailable', {
          description: sanitizeErrorDescription(
            `${upstreamHost} could not refresh the grant: ${error.code}`
          ),
          statusCode: 503
        })
      }
      throw new OAuthError('server_error', {
        description: sanitizeErrorDescription(
          `${upstreamHost} rejected refreshing the grant: ${error.code}`
        ),
        statusCode: 502
      })
    }
    throw new OAuthError('temporarily_unavailable', {
      description: sanitizeErrorDescription(
        `${upstreamHost} could not refresh the grant: ${error instanceof Error ? error.message : String(error)}`
      ),
      statusCode: 503
    })
  }
  const next: OAuth2Token = {
    ...(token.refreshToken !== undefined && { refreshToken: token.refreshToken }),
    ...(token.scopes !== undefined && { scopes: token.scopes }),
    ...refreshed
  }
  const accessTokenScope = effectiveScopes(options.requestedScope, next, customScopes)
  return {
    newProps: packGrantProps(next, user, customScopes, principal),
    ...(accessTokenScope !== undefined && { accessTokenScope }),
    ...lifetime(next, maxAccessTokenTTL, hasExplicitMaxTTL)
  }
}
