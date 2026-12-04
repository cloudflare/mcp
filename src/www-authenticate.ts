import { knownAccounts } from './auth/account-access'
import type { AuthProps } from './auth/types'

/** Allowed character set and boundaries for external OAuth scopes emitted by Cloudflare API gateways. */
const EXTERNAL_OAUTH_SCOPE_CHARS = /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/

const CLOUDFLARE_API_REALM = 'api.cloudflare.com'

/** RFC 9110 §5.6.2 `tchar` (token character). */
const TOKEN_CHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/

/** RFC 9110 §11.2 `token68` non-padding character. */
const TOKEN68_CHAR = /^[0-9A-Za-z\-._~+/]$/

/**
 * Parsed RFC 6750 Bearer challenge emitted by the Cloudflare API.
 *
 * `error_description` is intentionally omitted so upstream free-text is never
 * reflected into agent-facing refusal hints (prompt-injection defense).
 */
export type BearerChallenge =
  | {
      readonly kind: 'insufficient_scope'
      readonly scope: string
      readonly scopes: ReadonlyArray<string>
    }
  | { readonly kind: 'invalid_token' }

/** Environment variables controlling fail-closed adoption of Cloudflare `WWW-Authenticate` challenges. */
export interface WwwAuthenticateGateEnv {
  readonly OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED?: string
  readonly OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS?: string
}

/**
 * Validate single-token external Cloudflare OAuth scope syntax: lowercase ASCII
 * `[a-z0-9._-]` starting and ending with `[a-z0-9]`, containing at least one `.`
 * and no `..` (for example `dns.read` or `workers-scripts.write`).
 */
export function isValidExternalOAuthScope(scope: string): boolean {
  return EXTERNAL_OAUTH_SCOPE_CHARS.test(scope) && scope.includes('.') && !scope.includes('..')
}

function challengeFromParams(params: ReadonlyMap<string, string>): BearerChallenge | undefined {
  // Intentionally ignore `error_description` so upstream free-text is never
  // reflected into agent-facing refusal hints (prompt-injection defense).
  const error = params.get('error')?.toLowerCase()

  if (error === 'invalid_token') {
    return { kind: 'invalid_token' }
  }

  if (error === 'insufficient_scope') {
    const rawScope = params.get('scope')?.trim()
    if (!rawScope) {
      return undefined
    }
    const tokens = rawScope.split(/\s+/)
    const unique: Array<string> = []
    const seen = new Set<string>()
    for (const token of tokens) {
      if (!isValidExternalOAuthScope(token)) {
        return undefined
      }
      if (!seen.has(token)) {
        seen.add(token)
        unique.push(token)
      }
    }
    if (unique.length === 0) {
      return undefined
    }
    return { kind: 'insufficient_scope', scope: unique.join(' '), scopes: unique }
  }

  return undefined
}

function sameBearerChallenge(a: BearerChallenge, b: BearerChallenge): boolean {
  if (a.kind === 'invalid_token' && b.kind === 'invalid_token') {
    return true
  }
  if (a.kind === 'insufficient_scope' && b.kind === 'insufficient_scope') {
    return a.scope === b.scope
  }
  return false
}

/**
 * Parse a Cloudflare RFC 6750 `WWW-Authenticate: Bearer ...` header.
 *
 * Inspects all top-level `Bearer` challenges and requires an explicit
 * `realm="api.cloudflare.com"` parameter. Accepts one or more space-delimited
 * external scopes where every token matches {@link isValidExternalOAuthScope}.
 * Fails closed (`undefined`) when no challenge matches `api.cloudflare.com`,
 * when multiple `api.cloudflare.com` challenges conflict or fail to parse, or
 * when the header is malformed.
 */
export function parseBearerChallenge(
  header: string | null | undefined
): BearerChallenge | undefined {
  if (!header) {
    return undefined
  }
  const allBearerParams = parseAllBearerParams(header)
  if (!allBearerParams) {
    return undefined
  }

  const cloudflareParams = allBearerParams.filter(
    (params) => params.get('realm')?.toLowerCase() === CLOUDFLARE_API_REALM
  )
  if (cloudflareParams.length === 0) {
    return undefined
  }

  let parsed: BearerChallenge | undefined
  for (const params of cloudflareParams) {
    const challenge = challengeFromParams(params)
    if (!challenge) {
      return undefined
    }
    if (parsed && !sameBearerChallenge(parsed, challenge)) {
      return undefined
    }
    parsed = challenge
  }

  return parsed
}

function isOws(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t'
}

function skipOws(header: string, start: number): number {
  let index = start
  while (index < header.length && isOws(header[index])) {
    index++
  }
  return index
}

function skipOwsAndCommas(header: string, start: number): number {
  let index = start
  while (index < header.length && (isOws(header[index]) || header[index] === ',')) {
    index++
  }
  return index
}

function readToken(header: string, start: number): { value: string; next: number } | undefined {
  let index = start
  while (index < header.length && TOKEN_CHAR.test(header[index])) {
    index++
  }
  return index > start ? { value: header.slice(start, index), next: index } : undefined
}

/** Read an RFC 9110 §5.6.4 quoted string starting at `"`, unescaping `\"` and `\\` quoted-pairs. */
function readQuotedString(
  header: string,
  start: number
): { value: string; next: number } | undefined {
  if (header[start] !== '"') {
    return undefined
  }
  let index = start + 1
  let value = ''
  while (index < header.length) {
    const ch = header[index]
    if (ch === '"') {
      return { value, next: index + 1 }
    }
    if (ch === '\\') {
      if (index + 1 >= header.length) {
        return undefined
      }
      value += header[index + 1]
      index += 2
      continue
    }
    value += ch
    index++
  }
  return undefined
}

/**
 * Consume an RFC 9110 §11.2 `token68` payload if one occupies the entire challenge body
 * (ending at OWS followed by `,` or end-of-header). Disjoint from `auth-param`.
 */
function tryReadToken68(header: string, start: number): number | undefined {
  let index = start
  while (index < header.length && TOKEN68_CHAR.test(header[index])) {
    index++
  }
  if (index === start) {
    return undefined
  }
  while (index < header.length && header[index] === '=') {
    index++
  }
  const after = skipOws(header, index)
  if (after === header.length || header[after] === ',') {
    return after
  }
  return undefined
}

type AuthParamResult =
  | { readonly kind: 'param'; readonly key: string; readonly value: string; readonly next: number }
  | { readonly kind: 'not_param' }
  | { readonly kind: 'malformed' }

/** Try to parse an RFC 9110 §11.2 `auth-param` (`token BWS "=" BWS ( token / quoted-string )`). */
function tryReadAuthParam(header: string, start: number): AuthParamResult {
  const keyToken = readToken(header, start)
  if (!keyToken) {
    return { kind: 'malformed' }
  }
  const eqIndex = skipOws(header, keyToken.next)
  if (header[eqIndex] !== '=') {
    return { kind: 'not_param' }
  }
  const valueStart = skipOws(header, eqIndex + 1)
  if (valueStart >= header.length) {
    return { kind: 'malformed' }
  }

  const parsedValue =
    header[valueStart] === '"'
      ? readQuotedString(header, valueStart)
      : readToken(header, valueStart)
  if (!parsedValue) {
    return { kind: 'malformed' }
  }

  return {
    kind: 'param',
    key: keyToken.value.toLowerCase(),
    value: parsedValue.value,
    next: parsedValue.next
  }
}

/**
 * Extract `key=value` / `key="quoted"` parameter maps for every top-level `Bearer`
 * challenge in an RFC 9110 §11.6.1 `WWW-Authenticate` header.
 *
 * Scans top-level auth schemes, `token68` payloads, and `auth-param` lists while
 * skipping `"..."` quoted strings (handling `\"` / `\\` escapes), so `Bearer`
 * inside another scheme's quoted parameter is never mistaken for a challenge.
 */
function parseAllBearerParams(header: string): Array<Map<string, string>> | undefined {
  const length = header.length
  let index = 0
  const bearerChallenges: Array<Map<string, string>> = []

  while (index < length) {
    index = skipOwsAndCommas(header, index)
    if (index >= length) {
      break
    }

    const schemeToken = readToken(header, index)
    if (!schemeToken) {
      return undefined
    }
    const scheme = schemeToken.value.toLowerCase()
    index = schemeToken.next

    const afterScheme = skipOws(header, index)
    // Bare scheme with no token68 or auth-params (e.g. `Negotiate` or `Negotiate, Bearer ...`).
    if (afterScheme >= length || header[afterScheme] === ',') {
      index = afterScheme < length ? afterScheme + 1 : afterScheme
      continue
    }
    // RFC 9110 §11.2 requires whitespace between auth-scheme and its token68 or auth-params.
    if (afterScheme === index) {
      return undefined
    }
    index = afterScheme

    const afterToken68 = tryReadToken68(header, index)
    if (afterToken68 !== undefined) {
      index =
        afterToken68 < length && header[afterToken68] === ',' ? afterToken68 + 1 : afterToken68
      continue
    }

    const params = scheme === 'bearer' ? new Map<string, string>() : undefined
    let paramCount = 0

    while (index < length) {
      const param = tryReadAuthParam(header, index)
      if (param.kind === 'malformed') {
        return undefined
      }
      if (param.kind === 'not_param') {
        if (paramCount === 0) {
          return undefined
        }
        break
      }

      paramCount++
      if (params) {
        if (params.has(param.key)) {
          return undefined
        }
        params.set(param.key, param.value)
      }
      index = skipOws(header, param.next)
      if (index >= length) {
        break
      }
      if (header[index] !== ',') {
        return undefined
      }
      index = skipOwsAndCommas(header, index)
    }

    if (params && params.size > 0) {
      bearerChallenges.push(params)
    }
  }

  return bearerChallenges
}

/** Extract `<account_id>` from `/accounts/<account_id>(/...)`. */
export function extractPathAccountId(path: string): string | undefined {
  const match = /^\/accounts\/([^/?#]+)/.exec(path)
  return match?.[1] || undefined
}

/**
 * Determine the authorized account IDs for the current MCP session, used solely
 * to evaluate the fail-closed test-account feature flag on zone/user endpoints
 * whose path does not include `/accounts/<id>`.
 *
 * Uses {@link knownAccounts} so omitted lists and pre-versioning 20-account
 * grants fail closed (`[]`), and never trusts caller-supplied tool arguments.
 */
export function sessionAccountIdsForProps(props: AuthProps): ReadonlyArray<string> {
  const accounts = knownAccounts(props)
  if (!accounts) {
    return []
  }
  if (
    props.type === 'user_token' &&
    props.accountCount !== undefined &&
    props.accountCount !== accounts.length
  ) {
    return []
  }
  return accounts.map((account) => account.id)
}

/**
 * Fail-closed rollout gate for consuming Cloudflare's RFC 6750 `WWW-Authenticate`
 * challenge headers.
 *
 * Disabled unless `OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED === "true"` AND
 * either `OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS` includes `"*"` or the
 * target account is explicitly allowlisted.
 *
 * Non-`/accounts/<id>` paths (such as `/zones/...` or `/user/...`) do not identify
 * which account owns the target resource, so they require `every` account in
 * `sessionAccountIds` to be allowlisted. This fails closed for multi-account
 * sessions so requests for a non-canary account's zone do not opt in; use a
 * single-account canary session or `"*"` when testing zone or user endpoints.
 */
export function isServerWwwAuthenticateEnabled(
  env: WwwAuthenticateGateEnv,
  path: string,
  sessionAccountIds: ReadonlyArray<string>
): boolean {
  if (env.OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED?.trim().toLowerCase() !== 'true') {
    return false
  }
  const rawTags = env.OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS ?? ''
  const allowed = new Set<string>()
  for (const part of rawTags.split(',')) {
    const tag = part.trim()
    if (!tag) {
      continue
    }
    if (tag === '*') {
      return true
    }
    allowed.add(tag)
  }
  if (allowed.size === 0) {
    return false
  }

  const pathAccountId = extractPathAccountId(path)
  if (pathAccountId) {
    return allowed.has(pathAccountId)
  }
  return sessionAccountIds.length > 0 && sessionAccountIds.every((id) => allowed.has(id))
}
