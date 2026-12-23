import { insufficientScope } from '@cloudflare/workers-oauth-provider'
import type { OAuthResourceAuth } from '@cloudflare/workers-oauth-provider'
import type { Context } from '../context.js'
import { ToolError } from '../tool.js'
import type { AuthContext } from './auth.js'
import { unionScopes } from './client.js'
import {
  WWW_AUTHENTICATE_META_KEY,
  sanitizeErrorDescription,
  setChallengeBuilder,
  unpackGrantProps,
  withAuth
} from './context.js'
import type { ChallengeBuilder } from './context.js'

/** Context fields passed by `@cloudflare/workers-oauth-provider` handlers. */
export interface ProviderResourceContext {
  readonly props?: unknown
  readonly auth?: OAuthResourceAuth
}

/** Options for {@link oauthContext}. */
export interface OAuthContextOptions {
  /** Explicit application principal attached via `withPrincipal`. */
  readonly principal?: string
  /** Scopes allowed in `stepUp` challenges. Omit to allow any scope. */
  readonly scopes?: ReadonlyArray<string>
  /** Baseline scopes always included in `stepUp` challenges. */
  readonly requiredScopes?: ReadonlyArray<string>
  /** Incoming HTTP request, used to detect clients that read tool-result challenges. */
  readonly request?: Request
  /** Existing context to populate instead of creating a new one. */
  readonly context?: Context
}

const TOOL_CHALLENGE_USER_AGENT = /^(?:codex|codex-mcp-client|openai-mcp)(?:\/|$)/i

function isToolChallengeClientId(clientId: string): boolean {
  if (
    clientId === 'https://chatgpt.com/oauth/codex/client.json' ||
    clientId === 'https://chatgpt.com/oauth/client.json'
  ) {
    return true
  }
  let url: URL
  try {
    url = new URL(clientId)
  } catch {
    return false
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'chatgpt.com' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return false
  }
  const segments = url.pathname.split('/')
  return (
    segments.length === 4 &&
    segments[0] === '' &&
    segments[1] === 'oauth' &&
    segments[2] !== '' &&
    segments[3] === 'client.json'
  )
}

/**
 * Whether the request comes from a client that steps up on tool-result
 * `_meta["mcp/www_authenticate"]` instead of HTTP `403` (Codex, ChatGPT).
 */
function usesToolChallenge(clientId?: string, userAgent?: string | null): boolean {
  if (clientId && isToolChallengeClientId(clientId)) {
    return true
  }
  const firstProduct = userAgent?.trim().split(/\s+/, 1)[0]
  return firstProduct !== undefined && TOOL_CHALLENGE_USER_AGENT.test(firstProduct)
}

/**
 * Builds a {@link Context} from verified token details (`ctx.auth` and `ctx.props`),
 * setting up `authOf`, `accessToken`, `tokenOf`, `stepUp`, `stepUpChallenge`,
 * and (when explicitly supplied) `principalOf`.
 */
export function oauthContext<Props = unknown>(
  ctx: ProviderResourceContext,
  options: OAuthContextOptions = {}
): Context {
  return createProviderContext<Props>(ctx, options).context
}

/** Internal options for {@link createProviderContext}. */
export interface CreateProviderContextOptions extends OAuthContextOptions {
  /** Allow `stepUp` challenges even without `clientId` (used by `createResourceAuth` for RFC 9728 JWKS IdPs). */
  readonly canStepUp?: boolean
}

/** Build the context and resource result from the same verified grant. */
export function createProviderContext<Props>(
  ctx: ProviderResourceContext,
  options: CreateProviderContextOptions
) {
  const verified = ctx.auth
  if (!verified) {
    throw new Error('The OAuth provider served a request without a verified token')
  }
  const { token, props, principal: grantPrincipal } = unpackGrantProps<Props>(ctx.props)
  const principal = options.principal ?? grantPrincipal
  const auth: AuthContext<Props> = {
    scopes: verified.scope,
    ...(verified.clientId !== undefined && { clientId: verified.clientId }),
    ...(verified.userId !== undefined && { userId: verified.userId }),
    ...(verified.expiresAt !== undefined && { expiresAt: verified.expiresAt }),
    ...(props !== undefined && { props })
  }
  const supported = options.scopes ? new Set(options.scopes) : undefined
  const baseline = (options.requiredScopes ?? []).filter((scope) => scope !== 'offline_access')
  const held = verified.scope.filter((scope) => scope !== 'offline_access')
  const toolChallenge = usesToolChallenge(auth.clientId, options.request?.headers.get('user-agent'))
  // Direct API tokens cannot re-authorize; OAuth-issued tokens (with clientId)
  // and RFC 9728 resource-server tokens (canStepUp: true) can.
  const buildChallenge: ChallengeBuilder | undefined =
    (options.canStepUp ?? verified.clientId !== undefined)
      ? (needed, description, message) => {
          if (supported && !needed.every((scope) => supported.has(scope))) {
            return undefined
          }
          const response = insufficientScope(
            verified,
            unionScopes(unionScopes(baseline, held), needed),
            sanitizeErrorDescription(description)
          )
          const header = response.headers.get('www-authenticate')
          if (!header) {
            return undefined
          }
          return {
            header,
            response,
            toToolError: (text) =>
              new ToolError(text ?? message, {
                _meta: { [WWW_AUTHENTICATE_META_KEY]: [header] }
              })
          }
        }
      : undefined
  const init = {
    auth,
    ...(token !== undefined && { token }),
    ...(principal !== undefined && { principal })
  }
  const context = options.context ? withAuth(options.context, init) : withAuth(init)
  if (buildChallenge) {
    setChallengeBuilder(context, buildChallenge, toolChallenge)
  }
  return { context, auth, ...(token !== undefined && { token }) }
}
