import type { App } from '@modelcontextprotocol/ext-apps'
import type { CallToolResult } from '@modelcontextprotocol/client'
import {
  MOST_USAGE_EVENTS_PER_REQUEST,
  USAGE_EVENTS_META_KEY,
  USAGE_EVENTS_SIGNATURE,
  USAGE_VIEW_ID
} from './usage-event-fields'
import type {
  UsageAction,
  UsageEvent,
  UsageEventBatch,
  UsageEventsGrant,
  UsageEventsTag,
  UsageOutcome
} from './usage-event-fields'

/** How long a recorded event waits for others before it is sent, in ms. */
const FLUSH_AFTER_MS = 5000

/** What every event says about where the view is, read when the event is recorded. */
export type UsageContext = Omit<UsageEvent, 'action' | 'outcome' | 'to' | 'tool' | 'control'>

/** An event's own details, past its action. */
export type UsageDetails = Pick<UsageEvent, 'outcome' | 'to' | 'tool' | 'control'>

/**
 * A view's anonymous usage events, queued and sent in batches. Nothing is
 * recorded or sent unless the App's HTML carries the usage events tag (read
 * once, at mount, and sampled once per view) or, for HTML without the tag, a
 * tool result turns them on ({@link UsageEvents.enable}); both carry the
 * signed grant each batch sends back. Recording never throws and never waits;
 * a failed send is dropped.
 */
export interface UsageEvents {
  /**
   * Turn events on, with the URL, App and signed grant a tool result named, for
   * HTML without the tag. The first URL and grant are kept.
   */
  enable(result: CallToolResult): void
  /** Record that the user did `action`. Ignored until events are on. */
  record(action: UsageAction, details?: UsageDetails): void
  /** Send what is queued now, as when the page is hidden. */
  flush(): void
}

export interface UsageEventsOptions {
  /** Where the view is, for each event. */
  readonly context: () => UsageContext
  /** Send one batch. Defaults to a `keepalive` POST that drops any failure. */
  readonly send?: (url: string, batch: UsageEventBatch) => void
  /** Defaults to `setTimeout`. */
  readonly schedule?: (run: () => void, ms: number) => void
  /**
   * The usage events tag's content: the page's `<meta name="cloudflare-app-events">`
   * (`mountMcpApp` reads it). Absent, only a result's `_meta` turns events on.
   */
  readonly tag?: () => string | null | undefined
  /** For sampling. Defaults to `Math.random`. */
  readonly random?: () => number
}

/** The usage events tag's content, read; `undefined` when it is absent or not what the server writes. */
export function usageEventsTag(content: string | null | undefined): UsageEventsTag | undefined {
  if (!content) {
    return undefined
  }
  let tag: unknown
  try {
    tag = JSON.parse(content)
  } catch {
    return undefined
  }
  if (typeof tag !== 'object' || tag === null) {
    return undefined
  }
  const url = 'url' in tag && typeof tag.url === 'string' ? tag.url : undefined
  const app = 'app' in tag && typeof tag.app === 'string' ? tag.app : undefined
  const rate = 'rate' in tag && typeof tag.rate === 'number' ? tag.rate : undefined
  const view = 'view' in tag && typeof tag.view === 'string' ? tag.view : undefined
  const exp = 'exp' in tag && typeof tag.exp === 'number' ? tag.exp : undefined
  const sig = 'sig' in tag && typeof tag.sig === 'string' ? tag.sig : undefined
  return url &&
    app &&
    rate !== undefined &&
    rate >= 0 &&
    rate <= 1 &&
    view &&
    USAGE_VIEW_ID.test(view) &&
    exp !== undefined &&
    Number.isSafeInteger(exp) &&
    exp > 0 &&
    sig &&
    USAGE_EVENTS_SIGNATURE.test(sig)
    ? { url, app, rate, view, exp, sig }
    : undefined
}

/** A tool result's usage events `_meta`, if it has one. */
function usageEventsMetaOf(result: CallToolResult): object | undefined {
  const meta = result._meta?.[USAGE_EVENTS_META_KEY]
  return typeof meta === 'object' && meta !== null ? meta : undefined
}

/** The URL a tool result names for usage events, if it turns them on. */
export function usageEventsUrl(result: CallToolResult): string | undefined {
  const meta = usageEventsMetaOf(result)
  return meta && 'url' in meta && typeof meta.url === 'string' ? meta.url : undefined
}

/**
 * The App's tool name a tool result names for usage events. Preferred over
 * the host's `toolInfo`, which a host may send late or not at all.
 */
export function usageEventsApp(result: CallToolResult): string | undefined {
  const meta = usageEventsMetaOf(result)
  return meta && 'app' in meta && typeof meta.app === 'string' && meta.app ? meta.app : undefined
}

/** The signed grant a tool result carries, if it has one the Worker could have made. */
export function usageEventsGrant(result: CallToolResult): UsageEventsGrant | undefined {
  const meta = usageEventsMetaOf(result)
  if (!meta) {
    return undefined
  }
  const view = 'view' in meta && typeof meta.view === 'string' ? meta.view : undefined
  const exp = 'exp' in meta && typeof meta.exp === 'number' ? meta.exp : undefined
  const sig = 'sig' in meta && typeof meta.sig === 'string' ? meta.sig : undefined
  return view &&
    USAGE_VIEW_ID.test(view) &&
    exp !== undefined &&
    Number.isSafeInteger(exp) &&
    exp > 0 &&
    sig &&
    USAGE_EVENTS_SIGNATURE.test(sig)
    ? { view, exp, sig }
    : undefined
}

/**
 * How a drawn result ended, for its `view` event: a tool error is `error`
 * whether or not the App draws errors itself, never `malformed`, which means
 * a result that fails the output schema.
 */
export function viewOutcome(result: CallToolResult, parsed: boolean): UsageOutcome {
  if (result.isError) {
    return 'error'
  }
  return parsed ? 'result' : 'malformed'
}

/**
 * A text/plain POST, so the browser sends it without a CORS preflight, with
 * `keepalive` so it outlives the page, and no credentials.
 */
function post(url: string, batch: UsageEventBatch): void {
  // A variable, not a literal: the Workers types the server's tests check this file with lack `keepalive`.
  const init = {
    method: 'POST',
    body: JSON.stringify(batch),
    keepalive: true,
    credentials: 'omit' as const
  }
  void fetch(url, init).catch(() => undefined)
}

export function usageEvents(options: UsageEventsOptions): UsageEvents {
  const send = options.send ?? post
  const schedule = options.schedule ?? ((run, ms) => void setTimeout(run, ms))
  let url: string | undefined
  let grant: (UsageEventsGrant & { readonly app: string }) | undefined
  // The tag, when the HTML has one, decides alone, sampled once: a result's `_meta` then changes nothing.
  let decided = false
  try {
    const tag = usageEventsTag(options.tag?.())
    if (tag) {
      decided = true
      if ((options.random ?? Math.random)() < tag.rate) {
        url = tag.url
        grant = { app: tag.app, view: tag.view, exp: tag.exp, sig: tag.sig }
      }
    }
  } catch {
    // Events stay off.
  }
  let queue: Array<UsageEvent> = []
  let scheduled = false

  const flush = () => {
    scheduled = false
    if (!url || !grant || queue.length === 0) {
      return
    }
    const events = queue
    queue = []
    for (let i = 0; i < events.length; i += MOST_USAGE_EVENTS_PER_REQUEST) {
      send(url, {
        app: grant.app,
        view: grant.view,
        exp: grant.exp,
        sig: grant.sig,
        events: events.slice(i, i + MOST_USAGE_EVENTS_PER_REQUEST)
      })
    }
  }

  return {
    enable(result) {
      if (decided) {
        return
      }
      const resultUrl = usageEventsUrl(result)
      const resultApp = usageEventsApp(result)
      const resultGrant = usageEventsGrant(result)
      if (!resultUrl || !resultApp || !resultGrant) {
        return
      }
      url ??= resultUrl
      grant ??= {
        app: resultApp,
        view: resultGrant.view,
        exp: resultGrant.exp,
        sig: resultGrant.sig
      }
    },
    record(action, details) {
      if (!url || !grant) {
        return
      }
      try {
        const context = options.context()
        queue.push({ ...context, app: grant.app, action, ...details })
      } catch {
        return
      }
      if (queue.length >= MOST_USAGE_EVENTS_PER_REQUEST) {
        flush()
      } else if (!scheduled) {
        scheduled = true
        schedule(flush, FLUSH_AFTER_MS)
      }
    },
    flush
  }
}

/**
 * Record the host calls a view makes, by wrapping them on the bridge once:
 * `openLink`, `sendMessage`, `requestDisplayMode` and `callServerTool`. Each
 * call goes through unchanged. Only what the call is, never what it carries,
 * is recorded. Returns the unwrapped `callServerTool`, for calls the shell
 * records itself (Try again).
 */
export function recordHostCalls(app: App, events: UsageEvents): App['callServerTool'] {
  const openLink = app.openLink.bind(app)
  const sendMessage = app.sendMessage.bind(app)
  const requestDisplayMode = app.requestDisplayMode.bind(app)
  const callServerTool = app.callServerTool.bind(app)
  app.openLink = (params, request) => {
    events.record('open_link')
    return openLink(params, request)
  }
  app.sendMessage = (params, request) => {
    events.record('send_message')
    return sendMessage(params, request)
  }
  app.requestDisplayMode = (params, request) => {
    events.record('display_mode', { to: params.mode })
    return requestDisplayMode(params, request)
  }
  app.callServerTool = (params, request) =>
    callServerTool(params, request).then(
      (result) => {
        events.record('call_tool', { tool: params.name, outcome: result.isError ? 'error' : 'ok' })
        return result
      },
      (error: unknown) => {
        events.record('call_tool', { tool: params.name, outcome: 'error' })
        throw error
      }
    )
  return callServerTool
}
