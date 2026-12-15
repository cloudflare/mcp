import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider'
import type { OAuthHelpers, RememberConsentOptions } from '@cloudflare/workers-oauth-provider'
import type { Context } from '../index.js'
import type { OAuth2Client, OAuth2Config, OAuth2Token } from './client.js'
import { createResourceAuth } from './resource.js'
import type { AuthResult, ResourceAuth } from './resource.js'
import { handleUpstream, refreshUpstream } from './upstream-flow.js'
import type { ConsentRenderer, GrantResolution, RefreshUpstreamOptions } from './upstream-flow.js'

/** Execution context passed to Worker `fetch` handlers. */
export interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
}

/** Custom OAuth endpoint paths for {@link createOAuth}. */
export interface OAuthEndpoints {
  /** Consent and authorization path. Defaults to `'/authorize'`. */
  readonly authorize?: string
  /** Upstream OAuth callback path. Defaults to `'/callback'`. */
  readonly callback?: string
  /** Token endpoint path. Defaults to `'/token'`. */
  readonly token?: string
  /** Dynamic client registration path. Defaults to `'/register'`. */
  readonly register?: string
}

interface SharedOAuthOptions<Env extends { readonly OAUTH_KV: object }> {
  /**
   * Public URL of the MCP endpoint, such as `https://mcp.example.com/mcp`.
   * Defaults to `/mcp` on the incoming request's origin for local development. Set this in production.
   */
  readonly resource?: string
  /**
   * Authorization server issuer URL advertised in protected-resource metadata.
   * Defaults to the `resource` origin. Set this when passing a custom
   * `authorizationServer` with a path-based issuer (such as `https://mcp.example.com/tenant`).
   */
  readonly issuer?: string
  /** Display name published as `resource_name` in protected-resource metadata. */
  readonly resourceName?: string
  /** All scopes clients can be granted. */
  readonly scopes: ReadonlyArray<string>
  /** Minimum scopes requested on first sign-in. Every scope must appear in `scopes`. */
  readonly requiredScopes?: ReadonlyArray<string>
  /** Custom OAuth endpoint paths (defaults: `/authorize`, `/callback`, `/token`, `/register`). */
  readonly endpoints?: OAuthEndpoints
  /**
   * Pre-configured `OAuthAuthorizationServer` for custom TTLs, redirect URI rules,
   * or error hooks. Requires `resource` to be set.
   */
  readonly authorizationServer?: OAuthAuthorizationServer<Env>
}

interface UpstreamOAuthOptions<Env, Props> {
  /** Upstream OAuth 2.0 config, {@link OAuth2Client}, or a function returning one from `env`. */
  readonly upstream: OAuth2Config | OAuth2Client | ((env: Env) => OAuth2Config | OAuth2Client)
  /** Upstream token refresh settings passed to {@link refreshUpstream}. */
  readonly refresh?: RefreshUpstreamOptions
  /**
   * Maps an upstream token (including `token.raw`) to a stable `userId`, granted
   * `scopes`, and encrypted `props`. Return `null` to reject sign-in.
   */
  readonly resolveGrant?: (input: {
    readonly token: OAuth2Token
    readonly requestedScopes: ReadonlyArray<string>
    readonly request: Request
    readonly env: Env
  }) => Promise<GrantResolution<Props> | null> | GrantResolution<Props> | null
  /** Consent page renderer and signed-cookie approval memory. */
  readonly consent?: {
    readonly render?: ConsentRenderer
    readonly remember?: (env: Env) => RememberConsentOptions
  }
  readonly handleSignIn?: never
}

interface CustomSignInOptions<Env> {
  /**
   * Handles the advertised authorization endpoint and any application sign-in callbacks.
   * Receives requests after OAuth metadata, token, and registration routing. Return
   * `null` for requests owned by the Worker router, including the MCP endpoint.
   * Verify the user's identity and obtain their consent for the granted scopes before
   * calling `completeAuthorization()`. Include the helper-provided headers in each
   * response so consent and sign-in transactions stay bound to the browser.
   */
  readonly handleSignIn: (
    request: Request,
    oauth: OAuthHelpers,
    env: Env
  ) => Response | null | Promise<Response | null>
  readonly upstream?: never
  readonly refresh?: never
  readonly resolveGrant?: never
  readonly consent?: never
}

/** Options for {@link createOAuth}, with either upstream OAuth or application-owned sign-in. */
export type OAuthOptions<
  Env extends { readonly OAUTH_KV: object } = { readonly OAUTH_KV: object },
  Props = unknown
> = SharedOAuthOptions<Env> & (UpstreamOAuthOptions<Env, Props> | CustomSignInOptions<Env>)

/**
 * Single-worker OAuth handler returned by {@link createOAuth}. Call `handle()` on
 * incoming requests for OAuth routes and `authenticate()` before serving MCP requests.
 */
export interface OAuth<Env, Props = unknown> {
  /**
   * Serves OAuth metadata, token, and registration routes and runs the configured
   * sign-in flow. Returns `null` for requests the Worker router should handle.
   */
  handle(request: Request, env: Env, ctx: WorkerContext): Promise<Response | null>
  /**
   * Checks the request's Bearer token and returns a populated {@link Context} on
   * success, or a `401`/`403` `Response` on failure.
   */
  authenticate(
    request: Request,
    env: Env,
    options?: { readonly context?: Context }
  ): Promise<AuthResult<Props>>
  /**
   * Underlying `OAuthAuthorizationServer` when `resource` is fixed, or `undefined`
   * when `resource` is derived per request origin.
   */
  readonly authorizationServer?: OAuthAuthorizationServer<Env>
}

const MAX_DYNAMIC_ORIGINS = 32
const DEFAULT_AUTHORIZE_PATH = '/authorize'
const DEFAULT_CALLBACK_PATH = '/callback'
const DEFAULT_TOKEN_PATH = '/token'
const DEFAULT_REGISTER_PATH = '/register'
const AS_METADATA_PATH = '/.well-known/oauth-authorization-server'

interface OriginPair<Env, Props> {
  readonly authServer: OAuthAuthorizationServer<Env>
  readonly resourceAuth: ResourceAuth<Env, Props>
  readonly callbackUrl: string
}

function isAuthorizationServerPath(
  pathname: string,
  tokenPath: string,
  registerPath: string
): boolean {
  return (
    pathname === AS_METADATA_PATH ||
    pathname.startsWith(`${AS_METADATA_PATH}/`) ||
    pathname === tokenPath ||
    pathname === registerPath
  )
}

/**
 * Creates a single-worker OAuth handler backed by `OAuthAuthorizationServer` and
 * {@link createResourceAuth}.
 *
 * Call `oauth.handle(request, env, ctx)` for OAuth routes and
 * `oauth.authenticate(request, env)` on your MCP route. For separate Auth and MCP
 * Workers, use `OAuthAuthorizationServer`, {@link handleUpstream}, and
 * {@link refreshUpstream} in the Auth Worker, and {@link createResourceAuth} in the MCP Worker.
 */
export function createOAuth<
  Env extends { readonly OAUTH_KV: object } = { readonly OAUTH_KV: object },
  Props = unknown
>(options: OAuthOptions<Env, Props>): OAuth<Env, Props> {
  if ((options.upstream === undefined) === (options.handleSignIn === undefined)) {
    throw new TypeError('Set exactly one of upstream and handleSignIn')
  }

  const supported = new Set(options.scopes)
  for (const scope of options.requiredScopes ?? []) {
    if (!supported.has(scope)) {
      throw new Error(`The required scope ${scope} is not in scopes`)
    }
  }
  if (options.authorizationServer && !options.resource) {
    throw new TypeError('resource must be set when passing a custom authorizationServer')
  }

  const authorizePath = options.endpoints?.authorize ?? DEFAULT_AUTHORIZE_PATH
  const callbackPath = options.endpoints?.callback ?? DEFAULT_CALLBACK_PATH
  const tokenPath = options.endpoints?.token ?? DEFAULT_TOKEN_PATH
  const registerPath = options.endpoints?.register ?? DEFAULT_REGISTER_PATH

  const { upstream } = options
  const resolveUpstream =
    typeof upstream === 'function' ? upstream : upstream === undefined ? undefined : () => upstream

  function buildPair(canonicalResource: string): OriginPair<Env, Props> {
    const resourceUrl = new URL(canonicalResource)
    const issuer = options.issuer
      ? new URL(options.issuer).href.replace(/\/+$/, '')
      : resourceUrl.origin
    const authServer =
      options.authorizationServer ??
      new OAuthAuthorizationServer<Env>({
        issuer,
        resources: [resourceUrl.href],
        authorizeEndpoint: authorizePath,
        tokenEndpoint: tokenPath,
        clientRegistrationEndpoint: registerPath,
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: [...options.scopes],
        ...(resolveUpstream && {
          tokenExchangeCallback: (exchangeOptions) =>
            refreshUpstream(resolveUpstream(exchangeOptions.env), exchangeOptions, options.refresh)
        })
      })
    const resourceAuth = createResourceAuth<Env, Props>({
      resource: resourceUrl.href,
      authorizationServers: [issuer],
      scopes: options.scopes,
      ...(options.requiredScopes !== undefined && { requiredScopes: options.requiredScopes }),
      ...(options.resourceName !== undefined && { resourceName: options.resourceName }),
      validateToken: (env) => (resource, token) => authServer.validateToken(resource, token, env)
    })
    return {
      authServer,
      resourceAuth,
      callbackUrl: new URL(callbackPath, resourceUrl.origin).href
    }
  }

  const fixed = options.resource ? buildPair(options.resource) : undefined
  const byOrigin = new Map<string, OriginPair<Env, Props>>()

  function pairFor(request: Request): OriginPair<Env, Props> {
    if (fixed) {
      return fixed
    }
    const resource = new URL('/mcp', request.url).href
    const cached = byOrigin.get(resource)
    if (cached) {
      return cached
    }
    if (byOrigin.size >= MAX_DYNAMIC_ORIGINS) {
      const oldest = byOrigin.keys().next().value
      if (oldest !== undefined) {
        byOrigin.delete(oldest)
      }
    }
    const created = buildPair(resource)
    byOrigin.set(resource, created)
    return created
  }

  return {
    ...(fixed !== undefined && { authorizationServer: fixed.authServer }),

    async handle(request, env, ctx) {
      const pair = pairFor(request)

      const metadata = pair.resourceAuth.handle(request)
      if (metadata) {
        return metadata
      }

      if (resolveUpstream) {
        const remember = options.consent?.remember?.(env)
        const consent =
          options.consent?.render !== undefined || remember !== undefined
            ? {
                ...(options.consent?.render !== undefined && { render: options.consent.render }),
                ...(remember !== undefined && { remember })
              }
            : undefined

        const resolveGrant = options.resolveGrant
        const interactive = await handleUpstream<Props>(
          request,
          pair.authServer.getOAuthApi(env),
          resolveUpstream(env),
          {
            authorizePath,
            callbackPath,
            callbackUrl: pair.callbackUrl,
            ...(resolveGrant !== undefined && {
              resolveGrant: (input) => resolveGrant({ ...input, env })
            }),
            ...(consent !== undefined && { consent })
          }
        )
        if (interactive) {
          return interactive
        }
      }

      const { pathname } = new URL(request.url)
      if (isAuthorizationServerPath(pathname, tokenPath, registerPath)) {
        return pair.authServer.fetch(request, env, ctx)
      }

      return options.handleSignIn?.(request, pair.authServer.getOAuthApi(env), env) ?? null
    },

    authenticate(request, env, authenticateOptions) {
      return pairFor(request).resourceAuth.authenticate(request, env, authenticateOptions)
    }
  }
}
