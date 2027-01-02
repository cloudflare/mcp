import { env } from 'cloudflare:workers'
import { z } from 'zod'
import { isolate } from '../lib/isolate'
import type { CallToolResult } from '@modelcontextprotocol/server'
import {
  USAGE_EVENTS_META_KEY,
  USAGE_EVENTS_PATH,
  USAGE_EVENTS_SIGNATURE,
  USAGE_EVENTS_TAG_NAME,
  USAGE_VIEW_ID
} from './app-shell/usage-event-fields'
import type { UsageEventsGrant, UsageEventsTag } from './app-shell/usage-event-fields'

/**
 * Where the MCP Apps' anonymous usage events go, read from the Worker's
 * environment. Absent `SPARROW_SOURCE_KEY` or a usable
 * `MCP_COOKIE_ENCRYPTION_KEY` (secrets), they are off: the HTML carries no
 * tag, no tool result turns them on, and `/apps/events` sends nothing. See
 * "MCP Apps usage events" in `docs/mcp-apps.md`.
 */
const UsageEventsEnv = z.object({
  /** The MCP Apps server source's key in Sparrow. */
  SPARROW_SOURCE_KEY: z.string().min(1),
  /** `https://staging.sparrow.cloudflare.com` or `https://sparrow.cloudflare.com`. */
  SPARROW_API_URL: z.url(),
  /** The share of App results that turn usage events on, 0–1. Unset, every one. */
  APP_EVENTS_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
  /**
   * The Worker's cookie encryption secret holds the signing key. A purpose
   * label separates the grant key from cookie encryption, so the HMAC key is
   * this Worker's and no other service holds it.
   */
  MCP_COOKIE_ENCRYPTION_KEY: z.string().min(32)
})

export interface UsageEventsConfig {
  readonly sourceKey: string
  readonly sparrowUrl: string
  readonly sampleRate: number
  /** The HMAC key that signs and checks usage events grants. */
  readonly signingKey: Promise<CryptoKey>
}

/** The variables as set, so a config is parsed once per distinct value, not per request. */
function rawVariables(from: unknown): string {
  const raw = typeof from === 'object' && from !== null ? from : {}
  return JSON.stringify(
    [
      'SPARROW_SOURCE_KEY',
      'SPARROW_API_URL',
      'APP_EVENTS_SAMPLE_RATE',
      'MCP_COOKIE_ENCRYPTION_KEY'
    ].map((name) =>
      name in raw ? String(Object.getOwnPropertyDescriptor(raw, name)?.value) : null
    )
  )
}

/** How long a usage events grant works after the Worker makes it. */
export const USAGE_EVENTS_GRANT_TTL_MS = 60 * 60 * 1000

function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(`mcp-app-events:v1:${secret}`))
    .then((digest) =>
      crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
        'verify'
      ])
    )
}

export const parsedConfigs = isolate.map<string, UsageEventsConfig | undefined>({ maxEntries: 8 })

export function usageEventsConfig(from: unknown = env): UsageEventsConfig | undefined {
  return parsedConfigs.getOrSet(rawVariables(from), () => {
    const parsed = UsageEventsEnv.safeParse(from)
    if (!parsed.success) {
      return undefined
    }
    return {
      sourceKey: parsed.data.SPARROW_SOURCE_KEY,
      sparrowUrl: parsed.data.SPARROW_API_URL,
      sampleRate: parsed.data.APP_EVENTS_SAMPLE_RATE ?? 1,
      signingKey: signingKey(parsed.data.MCP_COOKIE_ENCRYPTION_KEY)
    }
  })
}

/** This deployment's origin (`https://mcp.cloudflare.com`), from `MCP_RESOURCE`. */
export function workerOrigin(): string {
  return new URL(env.MCP_RESOURCE).origin
}

const encoder = new TextEncoder()

/** What the HMAC covers: the App, the expiry and the view's ID. */
function grantPayload(app: string, grant: Pick<UsageEventsGrant, 'exp' | 'view'>): Uint8Array {
  return encoder.encode(JSON.stringify(['mcp-app-events', 1, app, grant.exp, grant.view]))
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

/**
 * A fresh grant for one view: a random view ID, an expiry and an HMAC over
 * the App, expiry and view ID. Only this Worker can make one.
 */
export async function usageEventsGrant(
  app: string,
  options: {
    readonly now?: number
    readonly view?: string
    readonly config?: UsageEventsConfig
  } = {}
): Promise<UsageEventsGrant | undefined> {
  const config = options.config ?? usageEventsConfig()
  if (!config) {
    return undefined
  }
  const view = options.view ?? crypto.randomUUID()
  if (!USAGE_VIEW_ID.test(view)) {
    return undefined
  }
  const exp = (options.now ?? Date.now()) + USAGE_EVENTS_GRANT_TTL_MS
  const signature = await crypto.subtle.sign(
    'HMAC',
    await config.signingKey,
    grantPayload(app, { exp, view })
  )
  return { view, exp, sig: toHex(new Uint8Array(signature)) }
}

/** A grant whose signature and expiry the Worker checked. */
export interface VerifiedUsageEventsGrant extends UsageEventsGrant {
  readonly app: string
}

/** The grant, if its App, view ID, expiry and signature are genuine and unexpired. */
export async function verifyUsageEventsGrant(
  value: {
    readonly app?: unknown
    readonly view?: unknown
    readonly exp?: unknown
    readonly sig?: unknown
  },
  options: { readonly now?: number; readonly config?: UsageEventsConfig } = {}
): Promise<VerifiedUsageEventsGrant | undefined> {
  const config = options.config ?? usageEventsConfig()
  if (!config) {
    return undefined
  }
  const { app, view, exp, sig } = value
  if (typeof app !== 'string' || !app || app.length > 128) {
    return undefined
  }
  if (typeof view !== 'string' || !USAGE_VIEW_ID.test(view)) {
    return undefined
  }
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= (options.now ?? Date.now())) {
    return undefined
  }
  if (typeof sig !== 'string' || !USAGE_EVENTS_SIGNATURE.test(sig)) {
    return undefined
  }
  const valid = await crypto.subtle.verify(
    'HMAC',
    await config.signingKey,
    fromHex(sig),
    grantPayload(app, { exp, view })
  )
  return valid ? { app, view, exp, sig } : undefined
}

/**
 * The `_meta` that turns usage events on for one App result's view, or
 * `undefined`: when they are off, or the call isn't sampled in. Only a client
 * that renders the view gets it. It names the App's tool too, since a host
 * needn't send the view its `toolInfo`, and without the name the Worker drops
 * every event. It carries a signed grant binding the view's ID to the App and
 * a short expiry.
 */
export async function usageEventsMeta(
  app: string,
  random: () => number = Math.random
): Promise<CallToolResult['_meta'] | undefined> {
  const config = usageEventsConfig()
  if (!config || random() >= config.sampleRate) {
    return undefined
  }
  const grant = await usageEventsGrant(app, { config })
  if (!grant) {
    return undefined
  }
  return {
    [USAGE_EVENTS_META_KEY]: { url: `${workerOrigin()}${USAGE_EVENTS_PATH}`, app, ...grant }
  }
}

/** An HTML attribute value, quoted with `"`. */
function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

/**
 * An App's HTML as `resources/read` serves it: when usage events are on, with
 * the usage events `<meta>` tag first in `<head>`, which turns them on for
 * the share of views `APP_EVENTS_SAMPLE_RATE` says and carries a fresh signed
 * grant for the view. Hosts needn't forward a result's `_meta` to the view,
 * so the tag is what works everywhere. When they are off, the HTML exactly as
 * built.
 */
export async function withUsageEventsTag(html: string, app: string): Promise<string> {
  const config = usageEventsConfig()
  if (!config) {
    return html
  }
  const grant = await usageEventsGrant(app, { config })
  if (!grant) {
    return html
  }
  const tag: UsageEventsTag = {
    url: `${workerOrigin()}${USAGE_EVENTS_PATH}`,
    app,
    rate: config.sampleRate,
    ...grant
  }
  const content = JSON.stringify(tag)
  const meta = `<meta name="${USAGE_EVENTS_TAG_NAME}" content="${attribute(content)}" />`
  const head = html.indexOf('<head>')
  return head === -1
    ? meta + html
    : `${html.slice(0, head + '<head>'.length)}${meta}${html.slice(head + '<head>'.length)}`
}
