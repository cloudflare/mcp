import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { App, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import type { McpUiDisplayMode } from '@modelcontextprotocol/ext-apps'
import type { CallToolResult } from '@modelcontextprotocol/client'
import type { z } from 'zod'
import { appCapabilities } from './app-capabilities'
import { applyLocale } from './apply-locale'
import { isChatGptHost } from './host-name'
import { ShortState } from './short-state'
import type { ShortStateAction } from './short-state'
import { resolveLocale } from './locale'
import { USAGE_EVENTS_TAG_NAME, usageHost, usageLanguage, usageWidth } from './usage-event-fields'
import { recordHostCalls, usageEvents, viewOutcome } from './usage-events'
import { RecordControlContext } from './record-control'
import type { RecordControl } from './record-control'
import { followTheme } from './theme'

/** How the host's state reaches the App's view. */
export interface MountedApp {
  /** The connected host bridge, for `callServerTool`, `sendMessage` and `updateModelContext`. */
  readonly app: App
}

export interface MountOptions<Output extends z.ZodType> {
  /** Shown to the host in `ui/initialize`. */
  readonly name: string
  readonly version?: string
  /** The tool's output schema; a result that doesn't match is shown as malformed, never guessed at. */
  readonly output: Output
  /** Render a validated result. */
  readonly render: (value: z.output<Output>, mounted: MountedApp) => ReactNode
  /**
   * Render while the tool runs. Defaults to `copy.pending` as text. `toolName`
   * is the host's `toolInfo`, for an App one view serves for several tools;
   * it is absent until the host connects. `input` is the call's arguments once
   * the host sends them (`ui/notifications/tool-input`), so the pending view
   * can show what is running; it is absent before that.
   */
  readonly renderPending?: (
    toolName: string | undefined,
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The tool's arguments as the host sent them.
    input: Record<string, unknown> | undefined
  ) => ReactNode
  /**
   * Render a tool error (`isError`), with its text. `retry` calls the tool
   * again with the same arguments, through the host, and renders what it
   * returns; it is absent when the host can't call server tools. `toolName`
   * and `input` are as for `renderPending`, for an App whose error view
   * depends on which call failed.
   */
  readonly renderError?: (
    text: string,
    retry: (() => void) | undefined,
    toolName: string | undefined,
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The tool's arguments as the host sent them.
    input: Record<string, unknown> | undefined
  ) => ReactNode
  /**
   * Copy for the states no tool result describes ({@link ShortState}): a
   * title, or a title and a sentence under it. Defaults are generic. A
   * cancelled title alone keeps the default sentence, "Nothing in your
   * account changed."
   */
  readonly copy?: Partial<Record<MountState, StateCopy>>
  /**
   * What the call is about, shown under the title of mount's own states (the
   * Worker, the database), from the host's tool name and the call's
   * arguments; absent until the arguments arrive.
   */
  readonly subject?: (
    toolName: string | undefined,
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The tool's arguments as the host sent them.
    input: Record<string, unknown> | undefined
  ) => string | undefined
  /**
   * Whether the cancelled view offers Try again (when the host calls server
   * tools and sent the call's arguments). Defaults to true; an App whose call
   * shouldn't be started again from the card sets it false.
   */
  readonly retryCancelled?: boolean
  /**
   * The languages the App's copy is in, the default first. The host's
   * `locale` picks one (and so `lang` and `dir`); its region picks the number
   * and date formats. Defaults to English only. See `./locale.ts`.
   */
  readonly languages?: readonly [string, ...Array<string>]
  /**
   * The display modes the App supports, sent as `availableDisplayModes` in
   * `ui/initialize` (see `./app-capabilities.ts`). Absent, none are declared.
   */
  readonly displayModes?: ReadonlyArray<McpUiDisplayMode>
  /**
   * Registers the tools the view offers the host's model (`app.registerTool`), before it connects, so
   * `ui/initialize` declares them. Claude calls them to read what the view shows, for a remote connector
   * only; a host that doesn't call view tools ignores them.
   */
  readonly viewTools?: (app: App) => void
  /**
   * The view's height to report to the host, in px. Defaults to the SDK's
   * (the document at `max-content`). An App whose view stretches to fill a
   * frame taller than itself reports its natural height instead, or the
   * frame could never shrink back to it.
   */
  readonly measure?: () => number
}

/**
 * The host's own look, which both hosts' App guidelines ask a view to use:
 * its CSS variables (`--color-background-primary`, `--font-sans`,
 * `--border-radius-md`, …) on the root, its fonts, and its safe area as
 * `--safe-top` / `--safe-right` / `--safe-bottom` / `--safe-left`. A host
 * that sends none (ChatGPT) leaves each App's CSS fallbacks in force.
 */
function applyHostStyles(context: ReturnType<App['getHostContext']>) {
  const variables = context?.styles?.variables
  if (variables) {
    applyHostStyleVariables(variables)
  }
  const fonts = context?.styles?.css?.fonts
  if (fonts) {
    applyHostFonts(fonts)
  }
  const insets = context?.safeAreaInsets
  const root = document.documentElement.style
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    if (insets) {
      root.setProperty(`--safe-${side}`, `${insets[side]}px`)
    } else {
      root.removeProperty(`--safe-${side}`)
    }
  }
}

/**
 * Set `data-host="chatgpt"` for CSS when the host is ChatGPT. ChatGPT sizes an
 * inline frame to its content, however short, so a short view there takes
 * `--mcp-app-min-height` (200 px, see `base.css`) and composes its content in
 * it, rather than leaving a thin strip. Other hosts keep the content's height.
 */
function applyHostName(app: App) {
  if (isChatGptHost(app.getHostVersion()?.name, app.getHostContext()?.userAgent)) {
    document.documentElement.dataset.host = 'chatgpt'
  } else {
    delete document.documentElement.dataset.host
  }
}

/** Set `data-display` (`inline`, `fullscreen`, `pip`) for CSS. True when it changed, so the view redraws. */
function applyDisplayMode(mode: string | undefined): boolean {
  if (!mode || document.documentElement.dataset.display === mode) {
    return false
  }
  document.documentElement.dataset.display = mode
  return true
}

/** The states `mountMcpApp` draws itself, when no tool result describes what to show. */
type MountState = 'pending' | 'cancelled' | 'malformed' | 'disconnected'
/** A state's title, or its title and the sentence under it. */
type StateCopy = string | { readonly title: string; readonly body?: string }

const DEFAULT_COPY: Record<MountState, { readonly title: string; readonly body?: string }> = {
  pending: { title: 'Loading…' },
  cancelled: { title: 'Cancelled', body: 'Nothing in your account changed.' },
  malformed: {
    title: 'This result couldn’t be displayed',
    body: 'The assistant still has the details.'
  },
  disconnected: {
    title: 'Couldn’t connect to the chat app',
    body: 'The assistant still has the result.'
  }
}

/** The App's copy for a state over the default; a cancelled title alone keeps the default sentence. */
function stateCopy(state: MountState, given: StateCopy | undefined) {
  if (given === undefined) {
    return DEFAULT_COPY[state]
  }
  if (typeof given === 'string') {
    return { title: given, body: state === 'cancelled' ? DEFAULT_COPY.cancelled.body : undefined }
  }
  return given
}

/** What `last` draws before anything has been drawn. */
const drawNothing = (): ReactNode => null

/**
 * Mount an MCP App into `#root`: connect to the host, follow its theme and locale, and
 * render each tool result that matches the output schema.
 *
 * Apps hold no credentials, and everything they show comes from the tool
 * result. Their only network requests are anonymous usage events to this
 * Worker, when the Worker turns them on (`./usage-events.ts`): what the user did
 * with the card, never what it shows. A result that fails validation, a cancelled call
 * and a lost host connection each get a plain message pointing at the tool's
 * text result, which every host shows ({@link ShortState}).
 */
export function mountMcpApp<Output extends z.ZodType>(options: MountOptions<Output>): void {
  const container = document.getElementById('root')
  if (!container) {
    throw new Error('MCP App HTML has no #root element')
  }
  // The system's theme until the host sends its own, so the first and disconnected views aren't light in a dark host.
  const theme = followTheme(
    document.documentElement,
    window.matchMedia('(prefers-color-scheme: dark)')
  )
  const root = createRoot(container)
  const app = new App(
    { name: options.name, version: options.version ?? '1.0.0' },
    appCapabilities(options.displayModes),
    { autoResize: !options.measure }
  )
  const mounted: MountedApp = { app }
  options.viewTools?.(app)
  // Anonymous usage events: off unless the HTML's tag or a tool result turns them on. Recorded from the host calls the view makes
  // and from what mount draws; recording never throws, waits or redraws.
  const events = usageEvents({
    tag: () =>
      document.querySelector(`meta[name="${USAGE_EVENTS_TAG_NAME}"]`)?.getAttribute('content'),
    context: () => {
      const context = app.getHostContext()
      return {
        app: toolName() ?? '',
        host: usageHost(app.getHostVersion()?.name, context?.userAgent),
        display: context?.displayMode,
        theme: context?.theme,
        width: usageWidth(window.innerWidth),
        language: usageLanguage(context?.locale)
      }
    }
  })
  const callServerTool = recordHostCalls(app, events)
  // The App's own controls, through `useRecordControl` in whatever is drawn.
  const recordControl: RecordControl<string> = (control) => events.record('control', { control })
  window.addEventListener('pagehide', () => events.flush())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      events.flush()
    }
  })

  // The last thing drawn, so a locale change re-renders it in the new formats and direction.
  let last: () => ReactNode = drawNothing
  const draw = (node: () => ReactNode) => {
    last = () => {
      drawnFor = toolName()
      return <RecordControlContext value={recordControl}>{node()}</RecordControlContext>
    }
    root.render(last())
  }
  const toolName = () => app.getHostContext()?.toolInfo?.tool.name
  // The tool name last drawn with: the pending and error views depend on it, and it can arrive late.
  let drawnFor: string | undefined
  const followHost = () => {
    const context = app.getHostContext()
    theme.host(context?.theme)
    applyHostName(app)
    applyHostStyles(context)
    const relocalised = applyLocale(resolveLocale(context?.locale, options.languages ?? ['en']))
    const redisplayed = applyDisplayMode(context?.displayMode)
    if (relocalised || redisplayed || toolName() !== drawnFor) {
      root.render(last())
    }
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The tool's arguments as the host sent them, replayed unchanged on retry.
  let input: Record<string, unknown> | undefined
  /** One of mount's own views, with the App's copy and the call's subject. */
  const state = (name: MountState, action?: ShortStateAction) => {
    const { title, body } = stateCopy(name, options.copy?.[name])
    return (
      <ShortState
        state={name}
        tone={name === 'malformed' || name === 'disconnected' ? 'danger' : 'neutral'}
        live={name === 'malformed' || name === 'disconnected' ? 'alert' : 'status'}
        title={title}
        subject={options.subject?.(toolName(), input)}
        body={body}
        action={action}
      />
    )
  }
  const pending = () => draw(() => options.renderPending?.(toolName(), input) ?? state('pending'))
  // The pending view is the only one drawn from the input; a result or error already on screen stays.
  let settled = false
  // A result or error has been drawn: a late cancel or a failed connect doesn't take it off the screen.
  let answered = false
  // Try again: call the tool again through the host and draw its answer. Decided at each draw, from the host's
  // current context: `toolInfo` can arrive after the error. Only with the call's own arguments: a retry without
  // them would run the tool on nothing.
  const retryFor = (name: string | undefined) =>
    name && input && app.getHostCapabilities()?.serverTools
      ? () => {
          events.record('retry')
          settled = false
          pending()
          // Unwrapped: Try again is recorded as itself, not as one of the view's own tool calls.
          callServerTool({ name, arguments: input ?? {} })
            .then(show)
            .catch((error: unknown) =>
              show({ isError: true, content: [{ type: 'text', text: String(error) }] })
            )
        }
      : undefined
  const show = (result: CallToolResult) => {
    settled = true
    answered = true
    events.enable(result)
    const { renderError } = options
    if (result.isError && renderError) {
      const text = result.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n')
      draw(() => renderError(text, retryFor(toolName()), toolName(), input))
      events.record('view', { outcome: 'error' })
      return
    }
    const parsed = options.output.safeParse(result.structuredContent)
    draw(() => (parsed.success ? options.render(parsed.data, mounted) : state('malformed')))
    events.record('view', { outcome: viewOutcome(result, parsed.success) })
  }

  pending()
  app.onhostcontextchanged = followHost
  app.ontoolinput = (params) => {
    input = params.arguments
    // Settled, the view on screen stays; redrawn, an error offers Try again now that the arguments are known.
    if (settled) {
      root.render(last())
    } else {
      pending()
    }
  }
  app.ontoolresult = (result) => {
    followHost()
    show(result)
  }
  app.ontoolcancelled = () => {
    if (answered) {
      return
    }
    // Settled: a late tool-input doesn't bring the pending view back.
    settled = true
    draw(() => {
      const retry = options.retryCancelled === false ? undefined : retryFor(toolName())
      return state('cancelled', retry && { label: 'Try again', onClick: retry })
    })
  }
  app.connect().then(
    // With the host's `toolInfo` now known, `followHost` redraws the pending view for its tool.
    () => {
      followHost()
      if (options.measure) {
        reportSize(app, options.measure)
      }
    },
    // Only the connect failing: a throw in the redraw above isn't a lost host.
    () => {
      if (!answered) {
        // No host context, so no theme: still the system's (`followTheme`).
        draw(() => state('disconnected'))
      }
    }
  )
}

/**
 * `--mcp-app-min-height` in px (`base.css`): the least height a view reports
 * to the host, so an App's `measure()`, which reads its natural height, never
 * sizes a ChatGPT frame below it.
 */
function minViewHeight(): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--mcp-app-min-height')
  return Number.parseFloat(value) || 0
}

/**
 * Report `measure()` to the host whenever the document's size may have
 * changed, once a frame, and never less than {@link minViewHeight}.
 */
function reportSize(app: App, measure: () => number) {
  let queued = false
  let width = 0
  let height = 0
  const send = () => {
    if (queued) {
      return
    }
    queued = true
    requestAnimationFrame(() => {
      queued = false
      const h = Math.ceil(Math.max(measure(), minViewHeight()))
      const w = Math.ceil(window.innerWidth)
      if (w === width && h === height) {
        return
      }
      width = w
      height = h
      void app.sendSizeChanged({ width: w, height: h }).catch(() => undefined)
    })
  }
  send()
  const ro = new ResizeObserver(send)
  ro.observe(document.documentElement)
  ro.observe(document.body)
  // Content that changes without resizing the document (a card that fills the frame) still changes what is measured.
  new MutationObserver(send).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true
  })
}
