import OAuthProvider from '@cloudflare/workers-oauth-provider'
import { handleAnsCallback } from './events/callback'
import { env as workerEnv } from 'cloudflare:workers'
import { createAuthHandlers, handleTokenExchangeCallback } from './auth/oauth-handler'
import { REQUIRED_SCOPES } from './auth/scopes'
import {
  getCachedScopeCatalog,
  getCurrentScopeCatalogSync,
  STATIC_SCOPE_CATALOG
} from './auth/scope-catalog'
import type { DynamicScopeCatalog } from './auth/scope-catalog'
import { resolveExternalToken } from './auth/api-token-mode'
import { logRefusedRegistration } from './auth/registration-log'
import {
  MCP_ROUTE,
  handleMcpPreflight,
  oauthMcpHandler,
  rejectInvalidMcpRequest
} from './mcp-handler'
import { syncSkills } from './skills/sync'

const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge'
const OPENAI_APPS_CHALLENGE_TOKEN = 'dQ0VUqjILNASTqFl73Rc8kt2ttMpEMmpqEZWsRhlpfc'
const MUSE_CHALLENGE_PATH =
  '/.well-known/muse-challenge/20ba9ff978f128aafaf42f89e80dea7443a4fdab46ee01e1b9e03b1bbaf3251c'
const MUSE_CHALLENGE_CONTENTS =
  'muse-challenge=20ba9ff978f128aafaf42f89e80dea7443a4fdab46ee01e1b9e03b1bbaf3251c'

// GlobalOutbound lives with the execute tool (its only caller); wrangler
// resolves the GLOBAL_OUTBOUND worker-loader entrypoint from this entry module,
// so it must be re-exported here.
export { GlobalOutbound } from './tools/execute'

const authDefaultHandler = createAuthHandlers()

function buildOAuthProvider(scopesSupported: Array<string>): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiHandlers: {
      [MCP_ROUTE]: oauthMcpHandler
    },
    defaultHandler: authDefaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    clientIdMetadataDocumentEnabled: true,
    resolveExternalToken,
    // An upstream invalid_grant thrown here revokes the grant (workers-oauth-provider 1.x).
    tokenExchangeCallback: (options) =>
      handleTokenExchangeCallback(
        options,
        workerEnv.CLOUDFLARE_CLIENT_ID,
        workerEnv.CLOUDFLARE_CLIENT_SECRET
      ),
    // The authorization server's catalogue: everything /authorize accepts.
    scopesSupported,
    resourceMetadata: {
      resource: workerEnv.MCP_RESOURCE,
      resource_name: 'Cloudflare API MCP Server'
    },
    // The scopes any access needs: published as the resource's scopes_supported and named in the
    // 401, so clients request them (offline_access is dropped: it isn't a resource requirement).
    // The consent page adds the rest; Minimal, the default, adds nothing until step-up asks.
    requiredScopes: [...REQUIRED_SCOPES],
    accessTokenTTL: 3600,
    refreshTokenTTL: 2_592_000 // 30 days
  })
}

interface CachedOAuthProvider {
  readonly version: string
  readonly provider: OAuthProvider<Env>
}

// Built once per isolate and rebuilt only when the cached dynamic scope catalog changes.
let cachedProvider: CachedOAuthProvider = {
  version: STATIC_SCOPE_CATALOG.version,
  provider: buildOAuthProvider([...STATIC_SCOPE_CATALOG.allowedScopes])
}

function getOAuthProvider(catalog: DynamicScopeCatalog, env: Env): OAuthProvider<Env> {
  if (cachedProvider.version !== catalog.version) {
    cachedProvider = {
      version: catalog.version,
      provider: buildOAuthProvider([...catalog.allowedScopes])
    }
    // workers-oauth-provider caches `env.OAUTH_PROVIDER` on first dispatch and reuses it
    // unless absent (`if (!env.OAUTH_PROVIDER)`). Clear the cached helper binding whenever
    // the provider is rebuilt so `approveConsent()` validates against the updated catalog.
    Reflect.deleteProperty(env, 'OAUTH_PROVIDER')
    Reflect.deleteProperty(workerEnv, 'OAUTH_PROVIDER')
  }
  return cachedProvider.provider
}

const SCOPE_CATALOG_REFRESH_PATHS = new Set([
  '/authorize',
  '/.well-known/oauth-authorization-server',
  '/oauth/callback'
])

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/events/ans/')) {
      return handleAnsCallback(request, env)
    }
    if (url.pathname === OPENAI_APPS_CHALLENGE_PATH) {
      return new Response(OPENAI_APPS_CHALLENGE_TOKEN, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      })
    }
    if (url.pathname === MUSE_CHALLENGE_PATH) {
      return new Response(MUSE_CHALLENGE_CONTENTS, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      })
    }

    const isMcpRoute = url.pathname === MCP_ROUTE
    if (url.pathname.startsWith(MCP_ROUTE) && !isMcpRoute) {
      return new Response('Not Found', { status: 404 })
    }
    if (isMcpRoute) {
      // Validate Host and browser Origin before authentication so an invalid
      // request cannot spend a bearer token on Cloudflare API identity probes.
      const rejected = rejectInvalidMcpRequest(request)
      if (rejected) {
        return rejected
      }
      if (request.method === 'OPTIONS') {
        return handleMcpPreflight(request)
      }
    }

    const catalog = SCOPE_CATALOG_REFRESH_PATHS.has(url.pathname)
      ? await getCachedScopeCatalog(env.OAUTH_KV)
      : getCurrentScopeCatalogSync()
    const oauthProvider = getOAuthProvider(catalog, env)

    // Temporary: record which clients workers-oauth-provider 1.2's redirect URI policy refuses.
    if (url.pathname === '/register' && request.method === 'POST') {
      const submitted = request.clone()
      const response = await oauthProvider.fetch(request, env, ctx)
      if (response.status === 400) {
        ctx.waitUntil(logRefusedRegistration(submitted, response.clone()))
      }
      return response
    }

    return oauthProvider.fetch(request, env, ctx)
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    // Every six hours (`0 */6 * * *`), the skills sync from cloudflare/skills.
    // The spec ships with the deploy, in the forge tools service.
    await syncSkills(env.SPEC_BUCKET)
  }
}
