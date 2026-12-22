import { createContext, createContextKey } from '../context.js'
import type { Context, HandleContext } from '../context.js'
import { isPrincipal, kPrincipal, withPrincipal } from '../principal.js'
import { ToolError } from '../tool.js'
import { authOf, kAuth } from './auth.js'
import type { AuthContext } from './auth.js'
import type { OAuth2Token } from './client.js'

/** Metadata key read by clients that handle scope step-up in tool results (Codex, ChatGPT). */
export const WWW_AUTHENTICATE_META_KEY = 'mcp/www_authenticate'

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

/** Internal builder attached by provider adapters such as `oauthContext`. */
export type ChallengeBuilder = (
  needed: ReadonlyArray<string>,
  description: string,
  message: string
) => StepUpChallengeResult | undefined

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
  readonly principal?: string
  readonly customScopes?: true
}

/** Unpacked grant payload returned by {@link unpackGrantProps}. */
export interface UnpackedGrantProps<Props = unknown> {
  readonly token?: OAuth2Token
  readonly props?: Props
  readonly principal?: string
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

/** Internal variant of {@link tokenProps} that records custom scope mapping and an optional explicit principal. */
export function packGrantProps<Props = undefined>(
  token: OAuth2Token,
  props?: Props,
  customScopes?: boolean,
  principal?: string
): TokenProps<Props> {
  return {
    [PROPS_MARKER]: 1,
    token: stripRawToken(token),
    ...(props !== undefined && { user: props }),
    ...(isPrincipal(principal) && { principal }),
    ...(customScopes && { customScopes: true })
  }
}

/** Reads an upstream token, application props, and optional principal out of stored grant props. */
export function unpackGrantProps<Props = unknown>(value: unknown): UnpackedGrantProps<Props> {
  if (isPackedGrantProps(value)) {
    return {
      token: value.token,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Props type is supplied by the caller reading its own grant props.
      ...(value.user !== undefined && { props: value.user as Props }),
      ...(isPrincipal(value.principal) && { principal: value.principal }),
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
  readonly principal?: string
}

/**
 * Attaches OAuth state (`auth`, upstream `token`, `onStepUp`, and/or `principal`)
 * to a fresh {@link Context}.
 */
export function withAuth<Props = unknown>(value: AuthInit<Props>): Context
/**
 * Attaches OAuth state (`auth`, upstream `token`, `onStepUp`, and/or `principal`)
 * to an existing {@link Context} and returns it.
 * An app-supplied principal survives the first authentication unless overridden.
 * Replacing an existing OAuth grant or token also replaces its principal.
 */
export function withAuth<Props = unknown>(context: Context, value: AuthInit<Props>): Context
export function withAuth<Props = unknown>(
  ...args: [AuthInit<Props>] | [Context, AuthInit<Props>]
): Context {
  const [context, value] = args.length === 1 ? [createContext(), args[0]] : args
  if (args.length === 2) {
    // Keep an app's principal on first authentication, never a previous caller's.
    if (authOf(context) !== undefined || tokenOf(context) !== undefined) {
      context.delete(kPrincipal)
    }
    context
      .delete(kAuth)
      .delete(kUpstreamToken)
      .delete(kChallengeBuilder)
      .delete(kChallenge)
      .delete(kToolChallenge)
  }
  if (value.auth !== undefined) {
    context.set(kAuth, value.auth)
  }
  if (value.token !== undefined) {
    context.set(kUpstreamToken, value.token)
  }
  if (value.onStepUp !== undefined) {
    context.set(kChallenge, value.onStepUp)
  }
  if (value.principal !== undefined) {
    withPrincipal(context, value.principal)
  }
  return context
}

/** Internal helper used by Workers OAuth adapters to attach a step-up challenge builder. */
export function setChallengeBuilder(
  context: Context,
  builder: ChallengeBuilder,
  toolChallenge: boolean
): void {
  context.set(kChallengeBuilder, builder)
  context.set(kToolChallenge, toolChallenge)
}

/**
 * Returns the upstream provider's access token for the current call.
 *
 * @throws If the request has no upstream access token.
 */
export function accessToken(context: Context): string {
  const token = context.get(kUpstreamToken)
  if (!token?.accessToken.trim()) {
    throw new Error(
      'This call has no upstream access token: attach one with withAuth or OAuth middleware'
    )
  }
  return token.accessToken
}

/** Returns the full upstream {@link OAuth2Token} for the current call, or `undefined`. */
export function tokenOf(context: Context): OAuth2Token | undefined {
  return context.get(kUpstreamToken)
}

function stepUpMessage(scopes: readonly [string, ...Array<string>], description?: string): string {
  const needed = scopes.join(' ')
  return description
    ? `${description}: this call needs the scopes ${needed}`
    : `This call needs the scopes ${needed}`
}

// A custom challenge takes precedence. Only fall back when it declines.
function resolveChallenge(
  context: Context,
  scopes: ReadonlyArray<string>,
  description: string,
  message: string
): Response | ToolError | StepUpChallengeResult | undefined {
  return (
    context.get(kChallenge)?.(scopes, description, message) ??
    context.get(kChallengeBuilder)?.(scopes, description, message)
  )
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
  const auth = authOf(context)
  if (auth && scopes.every((scope) => auth.scopes.includes(scope))) {
    return undefined
  }
  const custom = resolveChallenge(context, scopes, description ?? message, message)
  if (custom instanceof ToolError) {
    const challenges = custom.result._meta?.[WWW_AUTHENTICATE_META_KEY]
    const header: unknown = Array.isArray(challenges) ? challenges[0] : challenges
    if (typeof header !== 'string' || !header) {
      return undefined
    }
    return {
      header,
      response: new Response(null, { status: 403, headers: { 'www-authenticate': header } }),
      toToolError: () => custom
    }
  }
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
  return custom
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
  context: Context,
  scopes: readonly [string, ...Array<string>],
  description?: string
): never {
  const message = stepUpMessage(scopes, description)
  const auth = authOf(context)
  if (auth && scopes.every((scope) => auth.scopes.includes(scope))) {
    throw new Error(
      `${message}, which the access token already has, so authorizing again won't help`
    )
  }
  const challenge = resolveChallenge(context, scopes, description ?? message, message)
  if (!challenge) {
    throw new Error(message)
  }
  if (!('toToolError' in challenge)) {
    // oxlint-disable-next-line typescript/only-throw-error -- Custom challenges are thrown unchanged.
    throw challenge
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
    const raw = accessToken(context)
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
