import type { AuthProps } from './auth/types'

/** Single-token external OAuth scope syntax emitted by Cloudflare API gateways. */
const EXTERNAL_OAUTH_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._-]*$/

const CLOUDFLARE_API_REALM = 'api.cloudflare.com'

/** RFC 9110 §5.6.2 `tchar` (token character). */
const TOKEN_CHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/

/** RFC 9110 §11.2 `token68` non-padding character. */
const TOKEN68_CHAR = /^[0-9A-Za-z\-._~+/]$/

/** Parsed RFC 6750 Bearer challenge emitted by the Cloudflare API. */
export type BearerChallenge =
  | {
      readonly kind: 'insufficient_scope'
      readonly scope: string
      readonly errorDescription: string | undefined
    }
  | {
      readonly kind: 'invalid_token'
      readonly errorDescription: string | undefined
    }

/** Environment variables controlling fail-closed adoption of Cloudflare `WWW-Authenticate` challenges. */
export interface WwwAuthenticateGateEnv {
  readonly OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED?: string
  readonly OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS?: string
}

/**
 * Parse a Cloudflare RFC 6750 `WWW-Authenticate: Bearer ...` header.
 *
 * Accepts only `realm="api.cloudflare.com"` (or omitted realm) and single-token
 * scopes matching external Cloudflare OAuth scope syntax. Returns `undefined`
 * for unrelated auth schemes, foreign realms, malformed headers, or multi-scope
 * challenges.
 */
export function parseBearerChallenge(
  header: string | null | undefined
): BearerChallenge | undefined {
  if (!header) {
    return undefined
  }
  const params = parseBearerParams(header)
  if (!params) {
    return undefined
  }

  const realm = params.get('realm')
  if (realm !== undefined && realm.toLowerCase() !== CLOUDFLARE_API_REALM) {
    return undefined
  }

  const error = params.get('error')?.toLowerCase()
  const errorDescription = params.get('error_description')

  if (error === 'invalid_token') {
    return { kind: 'invalid_token', errorDescription }
  }

  if (error === 'insufficient_scope') {
    const scope = params.get('scope')?.trim()
    if (!scope || !EXTERNAL_OAUTH_SCOPE_PATTERN.test(scope)) {
      return undefined
    }
    return { kind: 'insufficient_scope', scope, errorDescription }
  }

  return undefined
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
 * Extract `key=value` / `key="quoted"` parameters from the `Bearer` challenge in an
 * RFC 9110 §11.6.1 `WWW-Authenticate` header.
 *
 * Scans top-level auth schemes, `token68` payloads, and `auth-param` lists while
 * skipping `"..."` quoted strings (handling `\"` / `\\` escapes), so `Bearer`
 * inside another scheme's quoted parameter is never mistaken for a challenge.
 */
function parseBearerParams(header: string): Map<string, string> | undefined {
  const length = header.length
  let index = 0
  let bearerParams: Map<string, string> | undefined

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

    const params = scheme === 'bearer' && !bearerParams ? new Map<string, string>() : undefined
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
      bearerParams = params
    }
  }

  return bearerParams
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
 */
export function sessionAccountIdsForProps(
  props: AuthProps,
  explicitAccountId?: string
): ReadonlyArray<string> {
  if (props.type === 'account_token') {
    return [props.account.id]
  }
  if (explicitAccountId) {
    return [explicitAccountId]
  }
  if (
    props.accounts.length > 0 &&
    (props.accountCount === undefined || props.accountCount === props.accounts.length)
  ) {
    return props.accounts.map((account) => account.id)
  }
  return []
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
