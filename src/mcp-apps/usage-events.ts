import { z } from 'zod'
import { isolate } from '../lib/isolate'
import { recordMcpAppEvents } from '../metrics'
import {
  MOST_USAGE_EVENTS_PER_REQUEST,
  USAGE_ACTIONS,
  USAGE_DISPLAYS,
  USAGE_HOSTS,
  USAGE_LANGUAGE,
  USAGE_OUTCOMES,
  USAGE_CONTROL,
  USAGE_THEMES,
  USAGE_VIEW_ID,
  USAGE_WIDTHS
} from './app-shell/usage-event-fields'
import { MCP_APP_GENERATED_TOOLS, MCP_APPS } from './registry'
import { usageEventsConfig, verifyUsageEventsGrant } from './usage-events-config'
import type { UsageEventsConfig } from './usage-events-config'

/**
 * `POST /apps/events`: the MCP Apps' anonymous usage events, from their
 * views, forwarded to Sparrow and recorded in Analytics Engine
 * (`mcp_app_event` in `src/metrics.ts`), which the admin dashboard reads.
 *
 * Nothing here identifies anyone. The Worker gives each view a short-lived
 * signed grant when it serves the App's HTML or result: its random view ID,
 * an expiry and an HMAC over the App, expiry and view ID. A view sends that
 * grant back with fixed-vocabulary events (`./app-shell/usage-event-fields.ts`);
 * a batch whose signature is missing, wrong or expired is dropped, and
 * anything else is dropped event by event. Sparrow gets no user or account
 * ID, and since this Worker sends, not the browser, not the user's IP address
 * or user agent either. No credential is needed or read.
 */

/** The most bytes a request body may have. 20 events are about 4 KB. */
const MOST_BODY_BYTES = 16 * 1024

/** The most events in one Sparrow `/api/v1/batch` request. */
const SPARROW_BATCH_SIZE = 5

/** Sent as each event's user agent, so Sparrow doesn't read this Worker's as a browser's. */
const SPARROW_USER_AGENT = 'cloudflare-mcp-apps'

/** The App, tool and control names an event may name: this server's own. */
export interface KnownNames {
  readonly apps: ReadonlySet<string>
  readonly tools: ReadonlySet<string>
  /** Each App's own controls, by the App's tool name (`McpAppDefinition.controls`). */
  readonly controls: ReadonlyMap<string, ReadonlySet<string>>
}

/** Built once per isolate: the names come from the bundle, and the generated tools grow with every App. */
export const knownNames = isolate.lazy((): KnownNames => {
  const apps = new Set(MCP_APPS.map((app) => app.tool.name))
  return {
    apps,
    tools: new Set([...apps, ...MCP_APP_GENERATED_TOOLS.map((tool) => tool.name)]),
    controls: new Map(MCP_APPS.map((app) => [app.tool.name, new Set(app.controls)]))
  }
})

const Batch = z.object({
  view: z.string().regex(USAGE_VIEW_ID),
  events: z.array(z.unknown()).max(MOST_USAGE_EVENTS_PER_REQUEST),
  app: z.string().optional(),
  exp: z.number().optional(),
  sig: z.string().optional()
})

/** A field that, when it isn't one of its values, is dropped alone. */
function field<T extends z.ZodType>(schema: T) {
  return schema.optional().catch(undefined)
}

/**
 * An event, checked: the App, action and host must be known, or the event is
 * dropped; any other field that isn't one of its values is dropped alone, so a
 * host's new display mode doesn't lose the event. Unknown keys are dropped.
 */
function eventSchema(known: KnownNames) {
  return z.object({
    app: z.string().refine((name) => known.apps.has(name)),
    action: z.enum(USAGE_ACTIONS),
    host: z.enum(USAGE_HOSTS),
    display: field(z.enum(USAGE_DISPLAYS)),
    theme: field(z.enum(USAGE_THEMES)),
    width: field(z.enum(USAGE_WIDTHS)),
    language: field(z.string().regex(USAGE_LANGUAGE)),
    outcome: field(z.enum(USAGE_OUTCOMES)),
    to: field(z.enum(USAGE_DISPLAYS)),
    tool: field(z.string().refine((name) => known.tools.has(name))),
    control: field(z.string().regex(USAGE_CONTROL))
  })
}

/**
 * A `control` event names one of its App's own controls, or it is dropped;
 * any other event carries no control.
 */
function withKnownControl(event: CheckedUsageEvent, known: KnownNames): Array<CheckedUsageEvent> {
  if (event.action !== 'control') {
    const { control: _control, ...rest } = event
    return [rest]
  }
  const controls = known.controls.get(event.app)
  return event.control !== undefined && controls?.has(event.control) ? [event] : []
}

/** An event without the fields that were absent or dropped. */
function withoutAbsent<T extends object>(event: T): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only keys whose value is undefined are removed.
  return Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)) as T
}

export type CheckedUsageEvent = z.output<ReturnType<typeof eventSchema>>

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
}

function answer(status: number): Response {
  return new Response(null, { status, headers: CORS_HEADERS })
}

/**
 * The body as text, or `undefined` when it is longer than
 * {@link MOST_BODY_BYTES}. A `Content-Length` over the cap is refused before
 * reading; a body without one (a proxy or HTTP/2 hop may drop it) is read
 * only up to the cap, and refused past it.
 */
async function cappedText(request: Request): Promise<string | undefined> {
  const declared = request.headers.get('Content-Length')
  if (declared !== null && !(Number(declared) <= MOST_BODY_BYTES)) {
    return undefined
  }
  if (!request.body) {
    return ''
  }
  const reader: ReadableStreamDefaultReader<unknown> = request.body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    if (!ArrayBuffer.isView(value)) {
      await reader.cancel()
      return undefined
    }
    size += value.byteLength
    if (size > MOST_BODY_BYTES) {
      await reader.cancel()
      return undefined
    }
    chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

/** The events that pass, each checked alone: one bad event doesn't drop the rest. */
export function checkedUsageEvents(
  events: ReadonlyArray<unknown>,
  known: KnownNames = knownNames()
): Array<CheckedUsageEvent> {
  const schema = eventSchema(known)
  return events.flatMap((event) => {
    const parsed = schema.safeParse(event)
    return parsed.success ? withKnownControl(withoutAbsent(parsed.data), known) : []
  })
}

/**
 * What an event is about, beyond its action: the tool for `call_tool`, the
 * mode asked for with `display_mode` and the App's control for `control`.
 */
export function usageEventDetail(event: CheckedUsageEvent): string | undefined {
  const details: Partial<Record<CheckedUsageEvent['action'], string | undefined>> = {
    call_tool: event.tool,
    display_mode: event.to,
    control: event.control
  }
  return details[event.action]
}

/** The prefix of every MCP App event's name in Sparrow. */
export const SPARROW_EVENT_PREFIX = 'mcp app:'

/**
 * The event's name in Sparrow: `mcp app: <app> <action> <detail> <outcome> <host>`,
 * one word each, `-` when absent. `<detail>` is the tool for `call_tool`, the
 * mode asked for with `display_mode` and the App's control for `control`. For
 * example `mcp app: d1_studio call_tool d1_raw ok chatgpt` or
 * `mcp app: d1_studio control sort - claude`.
 *
 * The warehouse masks the `properties` column for every source (other sources
 * put emails there), so what a reader needs most goes in the name, which it
 * doesn't mask. Every word comes from a fixed list the event was checked
 * against, so the name can't carry anything else; `properties` keeps the rest.
 */
export function sparrowEventName(event: CheckedUsageEvent): string {
  const words = [event.app, event.action, usageEventDetail(event), event.outcome, event.host]
  return `${SPARROW_EVENT_PREFIX} ${words.map((word) => word ?? '-').join(' ')}`
}

/** One event as Sparrow's `/api/v1/batch` takes it. */
export interface SparrowBatchEvent {
  readonly eventType: 'event'
  readonly deviceId: string
  /** {@link sparrowEventName}. */
  readonly event: string
  readonly properties: CheckedUsageEvent
  readonly userAgent: string
}

/** The events as Sparrow's `/api/v1/batch` bodies, five to a request. */
export function sparrowBatches(
  view: string,
  events: ReadonlyArray<CheckedUsageEvent>
): Array<{ readonly events: ReadonlyArray<SparrowBatchEvent> }> {
  const batches: Array<{ readonly events: ReadonlyArray<SparrowBatchEvent> }> = []
  for (let i = 0; i < events.length; i += SPARROW_BATCH_SIZE) {
    batches.push({
      events: events.slice(i, i + SPARROW_BATCH_SIZE).map((properties) => ({
        eventType: 'event' as const,
        deviceId: view,
        event: sparrowEventName(properties),
        properties,
        userAgent: SPARROW_USER_AGENT
      }))
    })
  }
  return batches
}

async function sendToSparrow(
  config: UsageEventsConfig,
  view: string,
  events: ReadonlyArray<CheckedUsageEvent>
): Promise<void> {
  const url = new URL('/api/v1/batch', config.sparrowUrl).href
  await Promise.all(
    sparrowBatches(view, events).map(async (batch) => {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Sparrow-Source-Key': config.sourceKey },
          body: JSON.stringify(batch)
        })
        if (!response.ok) {
          console.warn(`app usage events: Sparrow answered ${response.status}`)
        }
      } catch (error) {
        console.warn(`app usage events: Sparrow unreachable: ${String(error)}`)
      }
    })
  )
}

export async function handleUsageEvents(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  known: KnownNames = knownNames()
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return answer(204)
  }
  if (request.method !== 'POST') {
    return answer(405)
  }
  const config = usageEventsConfig(env)
  if (!config) {
    return answer(204)
  }
  const { success } = await env.APP_EVENTS_LIMITER.limit({
    key: request.headers.get('CF-Connecting-IP') ?? 'unknown'
  })
  if (!success) {
    return answer(429)
  }
  const text = await cappedText(request)
  if (text === undefined) {
    return answer(413)
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return answer(400)
  }
  const batch = Batch.safeParse(body)
  if (!batch.success) {
    return answer(400)
  }
  const grant = await verifyUsageEventsGrant(
    { app: batch.data.app, view: batch.data.view, exp: batch.data.exp, sig: batch.data.sig },
    { config }
  )
  if (!grant) {
    return answer(204)
  }
  const events = checkedUsageEvents(batch.data.events, known).filter(
    (event) => event.app === grant.app
  )
  if (events.length > 0) {
    recordMcpAppEvents(
      env.MCP_METRICS,
      grant.view,
      events.map((event) => ({ event, detail: usageEventDetail(event) })),
      config.sampleRate
    )
    ctx.waitUntil(sendToSparrow(config, grant.view, events))
  }
  return answer(204)
}
