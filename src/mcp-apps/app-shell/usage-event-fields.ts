/**
 * What an MCP App's anonymous usage event may say, shared by the view that
 * records it (`./usage-events.ts`) and the Worker that checks and forwards it
 * (`src/mcp-apps/usage-events.ts`). Every field is one of a fixed set of
 * values, so an event can carry nothing about the account, the user or the
 * conversation. See "MCP Apps usage events" in `docs/mcp-apps.md`.
 */

/** The `_meta` key of an App tool result that turns usage events on: `{ url, app }`, where to send them and the App's tool name. */
export const USAGE_EVENTS_META_KEY = 'cloudflare/appEvents'

/**
 * The `name` of the `<meta>` tag the App's HTML carries when usage events are
 * on: its `content` is JSON, {@link UsageEventsTag}. Hosts needn't forward a
 * result's `_meta` to the view, but every view has its HTML.
 */
export const USAGE_EVENTS_TAG_NAME = 'cloudflare-app-events'

/** The signed parts of a usage events grant: the App, an expiry and the view's ID. */
export interface UsageEventsGrant {
  /** The view's ID the Worker made with the grant, a random UUID. */
  readonly view: string
  /** When the grant stops working, in Unix milliseconds. */
  readonly exp: number
  /** Hex HMAC-SHA256 over the App, expiry and view ID, with a key only the Worker holds. */
  readonly sig: string
}

/** What the usage events `<meta>` tag says: where to send, the App's tool name, the share of views that send, and the signed grant. */
export interface UsageEventsTag extends UsageEventsGrant {
  readonly url: string
  readonly app: string
  /** 0–1. */
  readonly rate: number
}

/** The `_meta` of an App tool result that turns usage events on, with the signed grant. */
export interface UsageEventsResultMeta extends UsageEventsGrant {
  readonly url: string
  readonly app: string
}

/** A hex HMAC-SHA256 signature. */
export const USAGE_EVENTS_SIGNATURE = /^[0-9a-f]{64}$/

/** The path the Worker receives usage events on. */
export const USAGE_EVENTS_PATH = '/apps/events'

/** The most events one request carries. */
export const MOST_USAGE_EVENTS_PER_REQUEST = 20

/**
 * What the user did. Every App records these through `mountMcpApp`:
 * - `view`: a result was drawn (`outcome`: `result`, `error` or `malformed`); a result the host
 *   sends again is drawn, and counted, again, from the same view ID
 * - `retry`: Try again was pressed
 * - `open_link`: the view opened a link (never which)
 * - `send_message`: the view sent a message to the chat (never its text)
 * - `display_mode`: the view asked for another display mode (`to`)
 * - `call_tool`: the view called a server tool (`tool`, and `outcome` `ok` or `error`; never its arguments)
 *
 * And one each App records itself, through `useRecordControl` (`./record-control.ts`):
 * - `control`: the user used one of the App's own controls (`control`, a name from the App's
 *   fixed list, `McpAppDefinition.controls`; never what the control showed or what was typed)
 */
export const USAGE_ACTIONS = [
  'view',
  'retry',
  'open_link',
  'send_message',
  'display_mode',
  'call_tool',
  'control'
] as const
export type UsageAction = (typeof USAGE_ACTIONS)[number]

/** The host, by family: from its `hostInfo.name` and user agent, never as sent. */
export const USAGE_HOSTS = ['chatgpt', 'claude', 'vscode', 'cursor', 'other'] as const
export type UsageHost = (typeof USAGE_HOSTS)[number]

export const USAGE_DISPLAYS = ['inline', 'fullscreen', 'pip'] as const
export type UsageDisplay = (typeof USAGE_DISPLAYS)[number]

export const USAGE_THEMES = ['light', 'dark'] as const
export type UsageTheme = (typeof USAGE_THEMES)[number]

/** The view's width in CSS px, in four bands. */
export const USAGE_WIDTHS = ['<400', '400-599', '600-899', '900+'] as const
export type UsageWidth = (typeof USAGE_WIDTHS)[number]

/** How a drawn result (`view`) or a server tool call (`call_tool`) ended. */
export const USAGE_OUTCOMES = ['result', 'malformed', 'ok', 'error'] as const
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number]

/**
 * What an App's control may be called (`run`, `copy_csv`): one word, since
 * it is a word of the event's name in the warehouse (`sparrowEventName`).
 */
export const USAGE_CONTROL = /^[a-z][a-z0-9_]{0,31}$/

/** A host locale's language subtag (`en`, `ja`), never its region. */
export const USAGE_LANGUAGE = /^[a-z]{2,3}$/

/** A view's ID: a random UUID made when the card mounts, never stored. */
export const USAGE_VIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** One usage event as the view sends it. */
export interface UsageEvent {
  /** The App's tool name, such as `workers_diagram`. */
  readonly app: string
  readonly action: UsageAction
  readonly host: UsageHost
  readonly display?: UsageDisplay
  readonly theme?: UsageTheme
  readonly width?: UsageWidth
  readonly language?: string
  readonly outcome?: UsageOutcome
  /** `display_mode`: the mode asked for. */
  readonly to?: UsageDisplay
  /** `call_tool`: the tool's name, which the Worker checks is one of this server's. */
  readonly tool?: string
  /** `control`: the control's name, which the Worker checks is one of this App's. */
  readonly control?: string
}

/** The body of a request to {@link USAGE_EVENTS_PATH}: the signed grant the view was served, and the events. */
export interface UsageEventBatch extends UsageEventsGrant {
  readonly app: string
  readonly events: ReadonlyArray<UsageEvent>
}

/** The host's family, from its `hostInfo.name` and user agent. */
export function usageHost(hostName: string | undefined, userAgent: string | undefined): UsageHost {
  const names = [hostName, userAgent].filter((name): name is string => name !== undefined)
  const is = (family: RegExp) => names.some((name) => family.test(name))
  if (is(/chatgpt|openai/i)) {
    return 'chatgpt'
  }
  if (is(/claude/i)) {
    return 'claude'
  }
  if (is(/cursor/i)) {
    return 'cursor'
  }
  if (is(/vs ?code|visual studio code|copilot/i)) {
    return 'vscode'
  }
  return 'other'
}

/** The band a width in CSS px falls in. */
export function usageWidth(width: number): UsageWidth {
  if (width < 400) {
    return '<400'
  }
  if (width < 600) {
    return '400-599'
  }
  if (width < 900) {
    return '600-899'
  }
  return '900+'
}

/** A locale's language subtag, if it has a plain one. */
export function usageLanguage(locale: string | undefined): string | undefined {
  const language = locale?.split(/[-_]/)[0]?.toLowerCase()
  return language && USAGE_LANGUAGE.test(language) ? language : undefined
}
