import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps'
import type { CallToolResult } from '@modelcontextprotocol/client'
import { pageUsageEvents } from '../../mcp-apps/app-shell/page-usage-events'
import { RecordControlContext } from '../../mcp-apps/app-shell/record-control'
import type { RecordControl } from '../../mcp-apps/app-shell/record-control'
import { recordHostCalls, viewOutcome } from '../../mcp-apps/app-shell/usage-events'
import { isChatGptHost } from '../../mcp-apps/app-shell/host-name'
import { DIAGRAM_TOOL_NAME } from '../contract'
import type { WorkerDiagram } from '../contract'
import { Diagram, ErrorCard, PendingCard } from './Diagram'
import type { HostBridge } from './Diagram'
import { hostAbilities } from './host-abilities'
import type { HostAbilities } from './host-abilities'
import { errorAdvice, resultView } from './result-view'
import type { ErrorKind } from './result-view'
import '../../mcp-apps/app-shell/short-state.css'
import './worker-diagram.css'

/** Tool arguments as the host bridge types them. */
type ToolArguments = Parameters<App['callServerTool']>[0]['arguments']

type ViewState =
  | { kind: 'pending'; scriptName?: string }
  | { kind: 'ready'; diagram: WorkerDiagram }
  | { kind: 'error'; scriptName?: string; errorKind: ErrorKind; message: string }

function applyTheme(mode: string | undefined) {
  if (!mode) {
    return
  }
  document.documentElement.dataset.mode = mode
  document.documentElement.style.colorScheme = mode
}

/**
 * Take the host's colours, fonts, sizes and radii (Claude sends them; ChatGPT sends none, and the
 * CSS falls back to apps-sdk-ui's values), and keep everything interactive inside the safe area:
 * below the nav bar, clear of the notch, above the composer.
 */
function applyHostStyles(ctx: McpUiHostContext | undefined) {
  if (!ctx) {
    return
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables)
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts)
  }
  const insets = ctx.safeAreaInsets
  if (insets) {
    const root = document.documentElement.style
    root.setProperty('--wd-safe-top', `${Math.max(0, insets.top)}px`)
    root.setProperty('--wd-safe-right', `${Math.max(0, insets.right)}px`)
    root.setProperty('--wd-safe-bottom', `${Math.max(0, insets.bottom)}px`)
    root.setProperty('--wd-safe-left', `${Math.max(0, insets.left)}px`)
  }
}

/**
 * `data-host="chatgpt"` for CSS, as mountMcpApp sets it: ChatGPT sizes an inline frame to its
 * content however short, so the error card takes `--mcp-app-min-height` there.
 */
function applyHost(hostName: string | undefined, userAgent: string | undefined) {
  if (isChatGptHost(hostName, userAgent)) {
    document.documentElement.dataset.host = 'chatgpt'
  } else {
    delete document.documentElement.dataset.host
  }
}

function applyDisplay(mode: string | undefined): 'inline' | 'fullscreen' {
  const next = mode === 'fullscreen' ? 'fullscreen' : 'inline'
  document.documentElement.dataset.display = next
  return next
}

const app = new App({ name: 'Worker diagram', version: '1.0.0' }, {})
/**
 * Anonymous usage events, as `mountMcpApp` records them for the other Apps:
 * off unless the HTML's tag or a result turns them on. The host calls the
 * view makes are recorded on the bridge (`recordHostCalls`), each drawn
 * result as `view`, Try again as `retry`, and the diagram's own controls
 * through `useRecordControl` (`./controls.ts`).
 */
const events = pageUsageEvents(app, () => app.getHostContext()?.toolInfo?.tool.name)
/** Unwrapped, for Try again, which is recorded as itself and not as one of the view's own tool calls. */
const callServerTool = recordHostCalls(app, events)
const recordControl: RecordControl<string> = (control) => events.record('control', { control })

/** Record a drawn result, as `mountMcpApp` does. */
function recordView(result: CallToolResult, ready: boolean) {
  events.enable(result)
  events.record('view', { outcome: viewOutcome(result, ready) })
}

function WorkerDiagramApp() {
  const [state, setState] = useState<ViewState>({ kind: 'pending' })
  const [displayMode, setDisplayMode] = useState<'inline' | 'fullscreen'>('inline')
  const [canFullscreen, setCanFullscreen] = useState(false)
  const [abilities, setAbilities] = useState<HostAbilities>(() => hostAbilities(undefined))
  const [lastArgs, setLastArgs] = useState<ToolArguments>(undefined)

  useEffect(() => {
    let settled = false
    let currentScript: string | undefined

    const syncHost = () => {
      const ctx = app.getHostContext()
      applyHost(app.getHostVersion()?.name, ctx?.userAgent)
      applyTheme(ctx?.theme)
      applyHostStyles(ctx)
      setDisplayMode(applyDisplay(ctx?.displayMode))
      setCanFullscreen(Boolean(ctx?.availableDisplayModes?.includes('fullscreen')))
      setAbilities(hostAbilities(app.getHostCapabilities()))
    }

    const handleResult = (result: CallToolResult) => {
      settled = true
      syncHost()
      const view = resultView(result)
      setState(view.kind === 'ready' ? view : { ...view, scriptName: currentScript })
      recordView(result, view.kind === 'ready')
    }

    app.onhostcontextchanged = (ctx) => {
      applyTheme(ctx.theme)
      applyHostStyles(ctx)
      if (ctx.displayMode) {
        setDisplayMode(applyDisplay(ctx.displayMode))
      }
      if (ctx.availableDisplayModes) {
        setCanFullscreen(ctx.availableDisplayModes.includes('fullscreen'))
      }
    }

    app.ontoolinput = (params) => {
      const args = params.arguments
      setLastArgs(args)
      const name = typeof args?.script_name === 'string' ? args.script_name : undefined
      if (name) {
        currentScript = name
      }
      if (!settled) {
        setState({ kind: 'pending', scriptName: currentScript })
      }
    }

    app.ontoolresult = (result) => {
      handleResult(result)
    }

    app.ontoolcancelled = () => {
      if (settled) {
        return
      }
      settled = true
      setState({
        kind: 'error',
        scriptName: currentScript,
        errorKind: 'cancelled',
        message: 'Request cancelled.'
      })
    }

    app
      .connect()
      .then(() => {
        syncHost()
      })
      .catch(() => {
        if (!settled) {
          // No host context, so no theme: the system's, which the host's usually follows, as
          // mountMcpApp does, rather than always light.
          if (!document.documentElement.dataset.mode) {
            applyTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
          }
          setState({
            kind: 'error',
            scriptName: currentScript,
            errorKind: 'disconnected',
            message: 'Could not connect to the host. The text result remains available.'
          })
        }
      })
  }, [])

  const host = useMemo<HostBridge>(
    () => ({
      canFullscreen,
      ...abilities,
      async openLink(url) {
        await app.openLink({ url })
      },
      async sendMessage(text) {
        const res = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text }]
        })
        if (res.isError) {
          throw new Error('Host declined message draft.')
        }
      },
      async updateModelContext(text) {
        if (!app.getHostCapabilities()?.updateModelContext) {
          return
        }
        await app.updateModelContext({ content: [{ type: 'text', text }] })
      },
      async requestDisplayMode(mode) {
        const res = await app.requestDisplayMode({ mode })
        setDisplayMode(applyDisplay(res.mode))
      }
    }),
    [canFullscreen, abilities]
  )

  if (state.kind === 'pending') {
    return <PendingCard scriptName={state.scriptName} />
  }

  if (state.kind === 'error') {
    const advice = errorAdvice(state.errorKind)
    const canRetry = Boolean(
      advice.retry && abilities.canCallTools && lastArgs && typeof lastArgs.script_name === 'string'
    )
    return (
      <ErrorCard
        scriptName={state.scriptName}
        message={state.message}
        onRetry={
          canRetry
            ? () => {
                events.record('retry')
                setState({ kind: 'pending', scriptName: state.scriptName })
                void callServerTool({ name: DIAGRAM_TOOL_NAME, arguments: lastArgs ?? {} })
                  .then((res) => {
                    const view = resultView(res)
                    setState(
                      view.kind === 'ready' ? view : { ...view, scriptName: state.scriptName }
                    )
                    recordView(res, view.kind === 'ready')
                  })
                  .catch((error: unknown) => {
                    recordView({ isError: true, content: [] }, false)
                    setState({
                      kind: 'error',
                      scriptName: state.scriptName,
                      errorKind: 'failed',
                      message: error instanceof Error ? error.message : 'Retry failed.'
                    })
                  })
              }
            : undefined
        }
        kind={state.errorKind}
        onSendList={
          advice.listWorkers && abilities.canSendMessage
            ? (text) => host.sendMessage(text)
            : undefined
        }
      />
    )
  }

  return <Diagram diagram={state.diagram} host={host} displayMode={displayMode} />
}

const rootElement = document.getElementById('root')
if (rootElement) {
  createRoot(rootElement).render(
    <RecordControlContext value={recordControl}>
      <WorkerDiagramApp />
    </RecordControlContext>
  )
}
