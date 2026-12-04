import type { AuthProps } from './auth/types'

/** Single-token external OAuth scope syntax emitted by Cloudflare API gateways. */
const EXTERNAL_OAUTH_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._-]*$/

const CLOUDFLARE_API_REALM = 'api.cloudflare.com'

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

/** Extract `key=value` / `key="quoted"` parameters from the `Bearer` challenge in a header. */
function parseBearerParams(header: string): Map<string, string> | undefined {
  const match = /(?:^|,\s*)bearer\s+/i.exec(header)
  if (!match) {
    return undefined
  }

  const params = new Map<string, string>()
  let index = match.index + match[0].length
  const length = header.length

  while (index < length) {
    while (
      index < length &&
      (header[index] === ' ' || header[index] === '\t' || header[index] === ',')
    ) {
      index++
    }
    if (index >= length) {
      break
    }

    const keyStart = index
    while (index < length && /[a-z0-9_-]/i.test(header[index])) {
      index++
    }
    const key = header.slice(keyStart, index).toLowerCase()
    if (!key) {
      break
    }

    while (index < length && (header[index] === ' ' || header[index] === '\t')) {
      index++
    }
    // A subsequent auth scheme (e.g. `, Basic realm="..."`) has no `=` after the scheme token.
    if (header[index] !== '=') {
      break
    }
    index++

    while (index < length && (header[index] === ' ' || header[index] === '\t')) {
      index++
    }

    let value = ''
    if (header[index] === '"') {
      index++
      while (index < length && header[index] !== '"') {
        if (header[index] === '\\' && index + 1 < length) {
          index++
        }
        value += header[index]
        index++
      }
      if (header[index] !== '"') {
        return undefined
      }
      index++
    } else {
      const valueStart = index
      while (
        index < length &&
        header[index] !== ',' &&
        header[index] !== ' ' &&
        header[index] !== '\t'
      ) {
        index++
      }
      value = header.slice(valueStart, index)
    }

    params.set(key, value)
  }

  return params.size > 0 ? params : undefined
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
 * Disabled for everyone unless `OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED === "true"`
 * AND either `OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS` includes `"*"` or the
 * target account is explicitly allowlisted.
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
