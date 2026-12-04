import { env } from 'cloudflare:workers'
import { z } from 'zod'
import { isolate } from '../lib/isolate'
import type { CallToolResult } from '@modelcontextprotocol/server'
import {
  USAGE_EVENTS_META_KEY,
  USAGE_EVENTS_PATH,
  USAGE_EVENTS_TAG_NAME
} from './app-shell/usage-event-fields'
import type { UsageEventsTag } from './app-shell/usage-event-fields'

/**
 * Where the MCP Apps' anonymous usage events go, read from the Worker's
 * environment. Absent `SPARROW_SOURCE_KEY` (a secret), they are off: the HTML
 * carries no tag, no tool result turns them on, and `/apps/events` sends nothing. See "MCP Apps usage
 * events" in `docs/mcp-apps.md`.
 */
const UsageEventsEnv = z.object({
  /** The MCP Apps server source's key in Sparrow (cloudflare/onb/workers). */
  SPARROW_SOURCE_KEY: z.string().min(1),
  /** `https://staging.sparrow.cloudflare.com` or `https://sparrow.cloudflare.com`. */
  SPARROW_API_URL: z.url(),
  /** The share of App results that turn usage events on, 0–1. Unset, every one. */
  APP_EVENTS_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional()
})

export interface UsageEventsConfig {
  readonly sourceKey: string
  readonly sparrowUrl: string
  readonly sampleRate: number
}

/** The three variables as set, so a config is parsed once per distinct value, not per request. */
function rawVariables(from: unknown): string {
  const raw = typeof from === 'object' && from !== null ? from : {}
  return JSON.stringify(
    ['SPARROW_SOURCE_KEY', 'SPARROW_API_URL', 'APP_EVENTS_SAMPLE_RATE'].map((name) =>
      name in raw ? String(Object.getOwnPropertyDescriptor(raw, name)?.value) : null
    )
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
      sampleRate: parsed.data.APP_EVENTS_SAMPLE_RATE ?? 1
    }
  })
}

/** This deployment's origin (`https://mcp.cloudflare.com`), from `MCP_RESOURCE`. */
export function workerOrigin(): string {
  return new URL(env.MCP_RESOURCE).origin
}

/**
 * The `_meta` that turns usage events on for one App result's view, or
 * `undefined`: when they are off, or the call isn't sampled in. Only a client
 * that renders the view gets it. It names the App's tool too, since a host
 * needn't send the view its `toolInfo`, and without the name the Worker drops
 * every event.
 */
export function usageEventsMeta(
  app: string,
  random: () => number = Math.random
): CallToolResult['_meta'] | undefined {
  const config = usageEventsConfig()
  if (!config || random() >= config.sampleRate) {
    return undefined
  }
  return { [USAGE_EVENTS_META_KEY]: { url: `${workerOrigin()}${USAGE_EVENTS_PATH}`, app } }
}

/** Each App's tagged HTML, by its HTML as built. */
export const taggedHtml = isolate.map<string, { readonly content: string; readonly html: string }>({
  maxEntries: 32
})

/** An HTML attribute value, quoted with `"`. */
function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

/**
 * An App's HTML as `resources/read` serves it: when usage events are on, with
 * the usage events `<meta>` tag first in `<head>`, which turns them on for
 * the share of views `APP_EVENTS_SAMPLE_RATE` says. Hosts needn't forward a
 * result's `_meta` to the view, so the tag is what works everywhere. When they
 * are off, the HTML exactly as built.
 */
export function withUsageEventsTag(html: string, app: string): string {
  const config = usageEventsConfig()
  if (!config) {
    return html
  }
  const tag: UsageEventsTag = {
    url: `${workerOrigin()}${USAGE_EVENTS_PATH}`,
    app,
    rate: config.sampleRate
  }
  const content = JSON.stringify(tag)
  // Built once per App and tag per isolate; keyed on the HTML itself, whose hash the runtime keeps.
  const cached = taggedHtml.get(html)
  if (cached?.content === content) {
    return cached.html
  }
  const meta = `<meta name="${USAGE_EVENTS_TAG_NAME}" content="${attribute(content)}" />`
  const head = html.indexOf('<head>')
  const tagged =
    head === -1
      ? meta + html
      : `${html.slice(0, head + '<head>'.length)}${meta}${html.slice(head + '<head>'.length)}`
  taggedHtml.set(html, { content, html: tagged })
  return tagged
}
