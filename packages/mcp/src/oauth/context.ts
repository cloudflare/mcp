import { insufficientScope } from '@cloudflare/workers-oauth-provider'
import type { OAuthResourceAuth } from '@cloudflare/workers-oauth-provider'
import { ToolError, createContext, createContextKey } from '../index.js'
import type { Context, HandleContext } from '../index.js'
import { unionScopes } from './client.js'
import type { OAuth2Token } from './client.js'

/** Metadata key read by clients that handle scope step-up in tool results (Codex, ChatGPT). */
export const WWW_AUTHENTICATE_META_KEY = 'mcp/www_authenticate'

/** Verified OAuth grant details attached to a request context. */
export interface AuthContext<Props = unknown> {
  /** Scopes granted to the access token. */
  readonly scopes: ReadonlyArray<string>
  /** OAuth client ID the token was issued to, when known. */
  readonly clientId?: string
  /** User ID who approved the grant, when known. */
  readonly userId?: string
  /** Custom grant data returned by `resolveGrant` or a token validator. */
  readonly props?: Props
}

/** Challenge returned by {@link stepUpChallenge}. */
export interface StepUpChallengeResult {
  /** `WWW-Authenticate` header value for HTTP `403`, `_meta["mcp/www_authenticate"]`, or JSON-RPC error `data`. */
  readonly header: string
  /** HTTP `403 insufficient_scope` response. */
  readonly response: Response
  /** Returns a {@link ToolError} with `_meta["mcp/www_authenticate"]` set to this challenge. */
  toToolError(message?: string): ToolError
}

/** Function that builds a step-up challenge (`403` `Response` or `ToolError`), or returns `undefined`. */
export type StepUpChallenge = (
  needed: ReadonlyArray<string>,
  description: string,
  message?: string
) => Response | ToolError | undefined

type ChallengeBuilder = (
  needed: ReadonlyArray<string>,
  description: string,
  message: string
) => StepUpChallengeResult | undefined

const kAuth = createContextKey<AuthContext | undefined>(undefined, { description: 'oauth auth' })
const kUpstreamToken = createContextKey<OAuth2Token | undefined>(undefined, {
  description: 'oauth upstream token'
})
const kChallenge = createContextKey<StepUpChallenge | undefined>(undefined, {
  description: 'oauth challenge'
})
const kChallengeBuilder = createContextKey<ChallengeBuilder | undefined>(undefined, {
  description: 'oauth challenge builder'
})
const kToolChallenge = createContextKey<boolean>(false, { description: 'oauth tool challenge' })

const PROPS_MARKER = '__mcpOAuth'

/** Stored grant payload produced by {@link tokenProps}. */
export interface TokenProps<Props = unknown> {
  readonly [PROPS_MARKER]: 1
  readonly token: OAuth2Token
  readonly user?: Props
  readonly customScopes?: true
}

/** Unpacked grant payload returned by {@link unpackGrantProps}. */
export interface UnpackedGrantProps<Props = unknown> {
  readonly token?: OAuth2Token
  readonly props?: Props
  readonly customScopes?: boolean
}

function isOAuth2Token(value: unknown): value is OAuth2Token {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { accessToken?: unknown }).accessToken === 'string'
  )
}

function isPackedGrantProps(value: unknown): value is TokenProps {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { [PROPS_MARKER]?: unknown })[PROPS_MARKER] === 1 &&
    isOAuth2Token((value as { token?: unknown }).token)
  )
}

/** Removes `raw` from a token before saving it in KV. */
export function stripRawToken(token: OAuth2Token): OAuth2Token {
  const { raw: _raw, ...stored } = token
  return stored
}

/**
 * Wraps an upstream {@link OAuth2Token} and optional user `props` for storage
 * in encrypted grant props. Refreshing updates the token and keeps `props`.
 */
export function tokenProps<Props = undefined>(
  token: OAuth2Token,
  props?: Props
): TokenProps<Props> {
  return packGrantProps(token, props)
}

/** Internal variant of {@link tokenProps} that records whether grant scopes were mapped by `resolveGrant`. */
export function packGrantProps<Props = undefined>(
  token: OAuth2Token,
  props?: Props,
  customScopes?: boolean
): TokenProps<Props> {
  return {
    [PROPS_MARKER]: 1,
    token: stripRawToken(token),
    ...(props !== undefined && { user: props }),
    ...(customScopes && { customScopes: true })
  }
}

/** Reads an upstream token and application props out of stored grant props. */
export function unpackGrantProps<Props = unknown>(value: unknown): UnpackedGrantProps<Props> {
  if (isPackedGrantProps(value)) {
    return {
      token: value.token,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Props type is supplied by the caller reading its own grant props.
      ...(value.user !== undefined && { props: value.user as Props }),
      ...(value.customScopes && { customScopes: true })
    }
  }
  if (isOAuth2Token(value)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Plain token props are exposed as both token and props.
    return { token: value, props: value as Props }
  }
  if (value !== undefined) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Caller-supplied props from a custom validator or first-party grant.
    return { props: value as Props }
  }
  return {}
}

/**
 * Removes characters disallowed in OAuth `error_description` values
 * (RFC 6749 §5.2 `NQSCHAR` and RFC 6750 §3: printable ASCII 0x20-0x7E excluding `"` and `\`).
 *
 * Example: `'Bad "scope"\n\\path'` becomes `'Bad scopepath'`.
 */
export function sanitizeErrorDescription(text: string): string {
  return text.replaceAll(/[^\u0020\u0021\u0023-\u005B\u005D-\u007E]/g, '')
}

/** Values accepted by {@link withAuth}. */
export interface AuthInit<Props = unknown> {
  readonly auth?: AuthContext<Props>
  readonly token?: OAuth2Token
  readonly onStepUp?: StepUpChallenge
}

/**
 * Attaches OAuth state to a {@link Context}. Use this to unit-test tools without
 * an OAuth server or to pass credentials from custom auth middleware.
 */
export function withAuth<Props = unknown>(context: Context, value: AuthInit<Props>): Context {
  if (value.auth !== undefined) {
    context.set(kAuth, value.auth)
  }
  if (value.token !== undefined) {
    context.set(kUpstreamToken, value.token)
  }
  if (value.onStepUp !== undefined) {
    context.set(kChallenge, value.onStepUp)
  }
  return context
}

/** Context fields passed by `@cloudflare/workers-oauth-provider` handlers. */
export interface ProviderResourceContext {
  readonly props?: unknown
  readonly auth?: OAuthResourceAuth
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
 * setting up {@link authOf}, {@link accessToken}, {@link tokenOf}, {@link stepUp},
 * and {@link stepUpChallenge}.
 */
export function oauthContext<Props = unknown>(
  ctx: ProviderResourceContext,
  options: {
    /** Scopes allowed in {@link stepUp} challenges. Omit to allow any scope. */
    readonly scopes?: ReadonlyArray<string>
    /** Baseline scopes always included in {@link stepUp} challenges. */
    readonly requiredScopes?: ReadonlyArray<string>
    /** Incoming HTTP request, used to detect clients that read tool-result challenges. */
    readonly request?: Request
    /** Existing context to populate instead of creating a new one. */
    readonly context?: Context
  } = {}
): Context {
  const verified = ctx.auth
  if (!verified) {
    throw new Error('The OAuth provider served a request without a verified token')
  }
  const { token, props } = unpackGrantProps<Props>(ctx.props)
  const auth: AuthContext<Props> = {
    scopes: verified.scope,
    ...(verified.clientId !== undefined && { clientId: verified.clientId }),
    ...(verified.userId !== undefined && { userId: verified.userId }),
    ...(props !== undefined && { props })
  }
  const supported = options.scopes ? new Set(options.scopes) : undefined
  const baseline = (options.requiredScopes ?? []).filter((scope) => scope !== 'offline_access')
  const held = auth.scopes.filter((scope) => scope !== 'offline_access')
  const toolChallenge = usesToolChallenge(auth.clientId, options.request?.headers.get('user-agent'))
  // Only OAuth-issued tokens (carrying a clientId) can step up; direct API tokens cannot re-authorize.
  const buildChallenge: ChallengeBuilder | undefined =
    verified.clientId !== undefined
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
  const context = withAuth(options.context ?? createContext(), {
    auth,
    ...(token !== undefined && { token })
  })
  if (buildChallenge) {
    context.set(kChallengeBuilder, buildChallenge)
    context.set(kToolChallenge, toolChallenge)
  }
  return context
}

/**
 * Returns the upstream provider's access token for the current call.
 *
 * @throws If the request has no upstream access token.
 */
export function accessToken(context: HandleContext): string {
  const token = context.get(kUpstreamToken)
  if (!token) {
    throw new Error(
      'This call has no upstream access token: authenticate the request with createOAuth or createResourceAuth'
    )
  }
  return token.accessToken
}

/** Returns the full upstream {@link OAuth2Token} for the current call, or `undefined`. */
export function tokenOf(context: HandleContext): OAuth2Token | undefined {
  return context.get(kUpstreamToken)
}

/** Returns the verified OAuth grant for the current call, or `undefined` if unauthenticated. */
export function authOf<Props = unknown>(context: HandleContext): AuthContext<Props> | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Callers specify the Props type stored by their grant resolver or validator.
  return context.get(kAuth) as AuthContext<Props> | undefined
}

function stepUpMessage(scopes: readonly [string, ...Array<string>], description?: string): string {
  const needed = scopes.join(' ')
  return description
    ? `${description}: this call needs the scopes ${needed}`
    : `This call needs the scopes ${needed}`
}

/**
 * Builds an `insufficient_scope` challenge without throwing. Use this when you need
 * custom error text, custom delivery rules, or a challenge header for non-tool methods.
 *
 * Returns `undefined` if the token already has every requested scope, any scope is
 * outside the server's supported scopes, or the credential cannot step up.
 */
export function stepUpChallenge(
  context: Context,
  scopes: readonly [string, ...Array<string>],
  description?: string
): StepUpChallengeResult | undefined {
  const message = stepUpMessage(scopes, description)
  const auth = context.get(kAuth)
  if (auth && scopes.every((scope) => auth.scopes.includes(scope))) {
    return undefined
  }
  const builder = context.get(kChallengeBuilder)
  if (builder) {
    return builder(scopes, description ?? message, message)
  }
  const custom = context.get(kChallenge)?.(scopes, description ?? message, message)
  // oxlint-disable-next-line @nkzw/no-instanceof -- Narrowing a Response returned by a custom onStepUp callback.
  if (custom instanceof Response) {
    const header = custom.headers.get('www-authenticate')
    if (!header) {
      return undefined
    }
    return {
      header,
      response: custom,
      toToolError: (text) =>
        new ToolError(text ?? message, {
          _meta: { [WWW_AUTHENTICATE_META_KEY]: [header] }
        })
    }
  }
  return undefined
}

/**
 * Stops a tool call (or `fromOpenApi` `fetch`) that needs scopes the current token
 * does not have.
 *
 * Throws an HTTP `403 insufficient_scope` response (or a {@link ToolError} with
 * `_meta["mcp/www_authenticate"]` for Codex and ChatGPT) listing the current scopes
 * plus the missing ones so the client can re-authorize and retry. Throws a plain
 * `Error` if the token already has the scopes, the server does not grant them, or
 * the request has no OAuth grant.
 */
export function stepUp(
  context: HandleContext,
  scopes: readonly [string, ...Array<string>],
  description?: string
): never {
  const message = stepUpMessage(scopes, description)
  const auth = context.get(kAuth)
  if (auth && scopes.every((scope) => auth.scopes.includes(scope))) {
    throw new Error(
      `${message}, which the access token already has, so authorizing again won't help`
    )
  }
  const custom = context.get(kChallenge)?.(scopes, description ?? message, message)
  if (custom) {
    // oxlint-disable-next-line typescript/only-throw-error -- A thrown Response or ToolError answers the request with the challenge.
    throw custom
  }
  const challenge = stepUpChallenge(context, scopes, description)
  if (!challenge) {
    throw new Error(message)
  }
  // oxlint-disable-next-line typescript/only-throw-error -- A thrown Response or ToolError answers the request with the challenge.
  throw context.get(kToolChallenge) ? challenge.toToolError(message) : challenge.response
}

/** Options for {@link authorizedFetch}. */
export interface AuthorizedFetchOptions {
  /** Base `fetch` function. Defaults to global `fetch`. */
  readonly fetch?: typeof fetch
  /** Authorization header scheme. Defaults to the token's `tokenType` or `'Bearer'`. */
  readonly scheme?: string
}

/**
 * Returns a `fetch` wrapper for `fromOpenApi` that adds the call's upstream token
 * as `Authorization: <scheme> <accessToken>` on every outbound request.
 */
export function authorizedFetch(
  options: AuthorizedFetchOptions = {}
): (request: Request, context: HandleContext) => Promise<Response> {
  const send = options.fetch ?? fetch
  return (request, context) => {
    const token = tokenOf(context)
    const raw = token ? token.accessToken : accessToken(context)
    const scheme = options.scheme ?? token?.tokenType ?? 'Bearer'
    const header = `${scheme} ${raw}`
    let outbound = request
    try {
      outbound.headers.set('authorization', header)
    } catch {
      const headers = new Headers(request.headers)
      headers.set('authorization', header)
      outbound = new Request(request, { headers })
    }
    return send(outbound)
  }
}
