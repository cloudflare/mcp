import type { EventFields } from '../event.js'
import { CONTROL_CHARS } from '../shared.js'

const utf8Encoder = new TextEncoder()
const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/**
 * Options for {@link validateAndCanonicalizeWebhookUrl}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface ValidateWebhookUrlOptions {
  /**
   * When `true`, allows `localhost` and non-globally-routable IPv4/IPv6 literals
   * (intended only for explicit local-development opt-in). Defaults to `false`.
   */
  readonly allowPrivateHosts?: boolean
}

/**
 * Result of validating and canonicalizing a webhook callback URL.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookUrlValidation =
  | {
      readonly ok: true
      /** Canonical HTTPS URL used for delivery, subscription identity, and verification caching. */
      readonly url: string
      /** Canonical host (`hostname` + optional non-default port). */
      readonly host: string
      /** Canonical origin (`https://<host>`). */
      readonly origin: string
    }
  | { readonly ok: false; readonly message: string }

function parseIpv4Octets(hostname: string): [number, number, number, number] | undefined {
  const match = IPV4_LITERAL.exec(hostname)
  if (!match) {
    return undefined
  }
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return undefined
  }
  return [a, b, c, d]
}

/**
 * Returns `true` when an IPv4 address falls inside a non-globally-routable
 * IANA IPv4 Special-Purpose Address Registry range.
 */
function isNonGlobalIpv4(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) {
    return true
  } // 0.0.0.0/8 (This network)
  if (a === 10) {
    return true
  } // 10.0.0.0/8 (Private-Use)
  if (a === 100 && b >= 64 && b <= 127) {
    return true
  } // 100.64.0.0/10 (Shared Address Space / CGNAT)
  if (a === 127) {
    return true
  } // 127.0.0.0/8 (Loopback)
  if (a === 169 && b === 254) {
    return true
  } // 169.254.0.0/16 (Link-Local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) {
    return true
  } // 172.16.0.0/12 (Private-Use)
  if (a === 192 && b === 0 && c === 0) {
    return true
  } // 192.0.0.0/24 (IETF Protocol Assignments)
  if (a === 192 && b === 0 && c === 2) {
    return true
  } // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) {
    return true
  } // 192.88.99.0/24 (6to4 Relay Anycast)
  if (a === 192 && b === 168) {
    return true
  } // 192.168.0.0/16 (Private-Use)
  if (a === 198 && (b === 18 || b === 19)) {
    return true
  } // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && b === 51 && c === 100) {
    return true
  } // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) {
    return true
  } // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) {
    return true
  } // 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved / Broadcast)
  return false
}

function parseIpv6Groups(raw: string): Uint16Array | undefined {
  const withoutBrackets = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
  const zoneIdx = withoutBrackets.indexOf('%')
  const addr = zoneIdx >= 0 ? withoutBrackets.slice(0, zoneIdx) : withoutBrackets
  if (addr.length === 0) {
    return undefined
  }

  const doubleColonParts = addr.split('::')
  if (doubleColonParts.length > 2) {
    return undefined
  }

  const left = parseSide(doubleColonParts[0] ?? '')
  if (!left) {
    return undefined
  }

  const groups = new Uint16Array(8)
  if (doubleColonParts.length === 1) {
    if (left.length !== 8) {
      return undefined
    }
    groups.set(left)
    return groups
  }

  const right = parseSide(doubleColonParts[1] ?? '')
  if (!right || left.length + right.length > 7) {
    return undefined
  }
  groups.set(left, 0)
  groups.set(right, 8 - right.length)
  return groups
}

/**
 * Returns `true` when an IPv6 address is outside Global Unicast (`2000::/3`)
 * or falls inside a non-globally-routable IANA IPv6 Special-Purpose Address
 * Registry range within `2000::/3`.
 */
function isNonGlobalIpv6(g: Uint16Array): boolean {
  const g0 = g[0] ?? 0
  const g1 = g[1] ?? 0
  const g2 = g[2] ?? 0

  // Fail closed for everything outside Global Unicast 2000::/3
  // (blocks ::/96 IPv4-compatible, ::/128, ::1/128, ::ffff:0:0/96, NAT64, ULA fc00::/7, link-local fe80::/10, multicast ff00::/8, etc.)
  if ((g0 & 0xe0_00) !== 0x20_00) {
    return true
  }
  // 2001::/23 (IETF Protocol Assignments, Teredo 2001::/32, Benchmarking 2001:2::/48, ORCHID)
  // and 2001:db8::/32 (Documentation, RFC 3849)
  if (g0 === 0x20_01) {
    if ((g1 & 0xfe_00) === 0x00_00 || g1 === 0x0d_b8) {
      return true
    }
  }
  // 2002::/16 (6to4 — check embedded IPv4 in g1..g2)
  if (g0 === 0x20_02) {
    if (isNonGlobalIpv4((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff)) {
      return true
    }
  }
  // 3fff::/20 (Documentation, RFC 9637)
  if (g0 === 0x3f_ff && (g1 & 0xf0_00) === 0x00_00) {
    return true
  }
  return false
}

const RESERVED_PRIVATE_DNS_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'] as const

function isDisallowedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '')
  if (normalized.length === 0 || normalized === 'localhost') {
    return true
  }
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    const groups = parseIpv6Groups(normalized)
    return groups === undefined ? true : isNonGlobalIpv6(groups)
  }
  if (!normalized.includes('.')) {
    return true
  }
  if (RESERVED_PRIVATE_DNS_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return true
  }
  const v4 = parseIpv4Octets(normalized)
  if (v4) {
    return isNonGlobalIpv4(v4[0], v4[1], v4[2], v4[3])
  }
  return false
}

/**
 * Validates that `rawUrl` is a well-formed `https://` URL without embedded
 * credentials (and, unless `allowPrivateHosts: true`, not targeting `localhost`
 * or a non-globally-routable IPv4/IPv6 literal), and returns its canonicalized
 * form (lowercase scheme/host, default `:443` stripped, fragment stripped).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function validateAndCanonicalizeWebhookUrl(
  rawUrl: unknown,
  options?: ValidateWebhookUrlOptions
): WebhookUrlValidation {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { ok: false, message: 'delivery.url must be a non-empty string' }
  }
  if (rawUrl.trim() !== rawUrl || CONTROL_CHARS.test(rawUrl)) {
    return {
      ok: false,
      message: 'delivery.url must not contain leading/trailing whitespace or control characters'
    }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, message: 'delivery.url must be a valid URL' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, message: 'delivery.url must use the https: scheme' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, message: 'delivery.url must not contain embedded credentials' }
  }
  if (parsed.hostname.endsWith('.')) {
    parsed.hostname = parsed.hostname.replace(/\.+$/, '')
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, message: 'delivery.url must contain a valid hostname' }
  }
  if (options?.allowPrivateHosts !== true && isDisallowedHostname(parsed.hostname)) {
    return { ok: false, message: 'delivery.url must target a globally routable host' }
  }
  parsed.hash = ''
  let canonicalUrl = parsed.toString()
  if (parsed.search === '' && canonicalUrl.endsWith('?')) {
    canonicalUrl = canonicalUrl.slice(0, -1)
  }
  return {
    ok: true,
    url: canonicalUrl,
    host: parsed.host,
    origin: parsed.origin
  }
}

// oxlint-disable-next-line quality/no-unknown-returns -- The caller owns the schema and validates or ignores this opaque value.
function canonicalizeValue(value: unknown): unknown {
  if (typeof value === 'object' && value !== null) {
    const toJson = (value as { readonly toJSON?: unknown }).toJSON
    if (typeof toJson === 'function') {
      // oxlint-disable-next-line quality/no-unknown-returns, typescript/no-unsafe-type-assertion -- The caller owns the schema and validates or ignores this opaque value.
      const converted = (toJson as (this: unknown) => unknown).call(value)
      if (converted !== value) {
        return canonicalizeValue(converted)
      }
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item))
  }
  if (typeof value === 'object' && value !== null) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Inspect the object fields after the runtime shape check.
    const record = value as EventFields
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Inspect the object fields after the runtime shape check.
    const sorted = Object.create(null) as EventFields
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry)
      }
    }
    return sorted
  }
  return value
}

/**
 * Deterministic JSON serialization with recursively sorted object keys
 * (respecting `toJSON()` such as `Date`, used for canonical-JSON equality of
 * subscription `arguments`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

/**
 * Derives a deterministic, opaque subscription handle (`sub_<32 hex chars>`)
 * over the compound subscription key `(principal, canonicalUrl, event, canonicalArgs)`
 * per `modelcontextprotocol/ext-events` (`c77b84395e`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function deriveSubscriptionId(key: {
  readonly principal: string
  readonly url: string
  readonly event: string
  readonly canonicalArgs: string
}): Promise<string> {
  const input = utf8Encoder.encode(
    JSON.stringify([key.principal, key.url, key.event, key.canonicalArgs])
  )
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  let hex = ''
  for (let i = 0; i < 16; i += 1) {
    hex += (digest[i] ?? 0).toString(16).padStart(2, '0')
  }
  return `sub_${hex}`
}

const parseSide = (part: string): Array<number> | undefined => {
  if (part.length === 0) {
    return []
  }
  const tokens = part.split(':')
  const out: Array<number> = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (token.includes('.')) {
      if (i !== tokens.length - 1) {
        return undefined
      }
      const v4 = parseIpv4Octets(token)
      if (!v4) {
        return undefined
      }
      out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(token)) {
        return undefined
      }
      out.push(Number.parseInt(token, 16))
    }
  }
  return out
}
