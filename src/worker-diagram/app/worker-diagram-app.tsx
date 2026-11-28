import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps'
import { DIAGRAM_TOOL_NAME, WorkerDiagramSchema } from '../contract'
import type { WorkerDiagram } from '../contract'
import { Diagram, ErrorCard, PendingCard } from './Diagram'
import type { HostBridge } from './Diagram'
import './worker-diagram.css'

/** Tool arguments as the host bridge types them. */
type ToolArguments = Parameters<App['callServerTool']>[0]['arguments']

type ViewState =
  | { kind: 'pending'; scriptName?: string }
  | { kind: 'ready'; stack: ReadonlyArray<WorkerDiagram> }
  | { kind: 'error'; scriptName?: string; message: string }

function applyTheme(mode: string | undefined) {
  if (!mode) {
    return
  }
  document.documentElement.dataset.mode = mode
  document.documentElement.style.colorScheme = mode
}

/**
 * Take the host's colours, fonts, sizes and radii (Claude sends them; ChatGPT sends none, and the
 * CSS falls back to apps-sdk-ui's values), and keep the last row above its safe area.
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
  if (ctx.safeAreaInsets) {
    document.documentElement.style.setProperty(
      '--wd-safe-bottom',
      `${Math.max(0, ctx.safeAreaInsets.bottom)}px`
    )
  }
}

function applyDisplay(mode: string | undefined): 'inline' | 'fullscreen' {
  const next = mode === 'fullscreen' ? 'fullscreen' : 'inline'
  document.documentElement.dataset.display = next
  return next
}

function extractText(content: ReadonlyArray<{ type: string; text?: string }> | undefined): string {
  if (!content) {
    return ''
  }
  return content
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n')
    .trim()
}

function WorkerDiagramApp() {
  const app = useMemo(() => new App({ name: 'Worker diagram', version: '1.0.0' }, {}), [])
  const [state, setState] = useState<ViewState>({ kind: 'pending' })
  const [displayMode, setDisplayMode] = useState<'inline' | 'fullscreen'>('inline')
  const [canFullscreen, setCanFullscreen] = useState(false)
  const [canCallTools, setCanCallTools] = useState(false)
  const [lastArgs, setLastArgs] = useState<ToolArguments>(undefined)

  useEffect(() => {
    let settled = false
    let currentScript: string | undefined

    const syncHost = () => {
      const ctx = app.getHostContext()
      applyTheme(ctx?.theme)
      applyHostStyles(ctx)
      setDisplayMode(applyDisplay(ctx?.displayMode))
      setCanFullscreen(Boolean(ctx?.availableDisplayModes?.includes('fullscreen')))
      setCanCallTools(Boolean(app.getHostCapabilities()?.serverTools))
    }

    const handleResult = (result: {
      isError?: boolean
      structuredContent?: unknown
      content?: Array<{ type: string; text?: string }>
    }) => {
      settled = true
      syncHost()
      if (result.isError) {
        const msg = extractText(result.content) || 'Could not load Worker architecture.'
        setState({ kind: 'error', scriptName: currentScript, message: msg })
        return
      }
      const parsed = WorkerDiagramSchema.safeParse(result.structuredContent)
      if (!parsed.success) {
        setState({
          kind: 'error',
          scriptName: currentScript,
          message: 'This result could not be displayed. Check the tool’s text result.'
        })
        return
      }
      setState({ kind: 'ready', stack: [parsed.data] })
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
      setState({ kind: 'error', scriptName: currentScript, message: 'Request cancelled.' })
    }

    app
      .connect()
      .then(() => {
        syncHost()
      })
      .catch(() => {
        if (!settled) {
          setState({
            kind: 'error',
            scriptName: currentScript,
            message: 'Could not connect to the host. The text result remains available.'
          })
        }
      })
  }, [app])

  const host = useMemo<HostBridge>(
    () => ({
      canFullscreen,
      canCallTools,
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
      async callWorkerDiagram(accountId, scriptName) {
        try {
          const res = await app.callServerTool({
            name: DIAGRAM_TOOL_NAME,
            arguments: { account_id: accountId, script_name: scriptName }
          })
          if (res.isError) {
            return {
              ok: false,
              text: extractText(res.content) || `Could not map Worker "${scriptName}".`
            }
          }
          const parsed = WorkerDiagramSchema.safeParse(res.structuredContent)
          if (parsed.success) {
            return { ok: true, text: `Loaded ${parsed.data.worker.name}.`, diagram: parsed.data }
          }
          return { ok: false, text: `Unexpected diagram response for "${scriptName}".` }
        } catch (error) {
          return {
            ok: false,
            text: error instanceof Error ? error.message : `Could not map Worker "${scriptName}".`
          }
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
    [app, canFullscreen, canCallTools]
  )

  if (state.kind === 'pending') {
    return <PendingCard scriptName={state.scriptName} />
  }

  if (state.kind === 'error') {
    const canRetry = Boolean(canCallTools && lastArgs && typeof lastArgs.script_name === 'string')
    return (
      <ErrorCard
        scriptName={state.scriptName}
        message={state.message}
        onRetry={
          canRetry
            ? () => {
                setState({ kind: 'pending', scriptName: state.scriptName })
                void app
                  .callServerTool({ name: DIAGRAM_TOOL_NAME, arguments: lastArgs ?? {} })
                  .then((res) => {
                    if (!res.isError) {
                      const parsed = WorkerDiagramSchema.safeParse(res.structuredContent)
                      if (parsed.success) {
                        setState({ kind: 'ready', stack: [parsed.data] })
                        return
                      }
                    }
                    setState({
                      kind: 'error',
                      scriptName: state.scriptName,
                      message: extractText(res.content) || 'Could not load Worker architecture.'
                    })
                  })
                  .catch((error: unknown) => {
                    setState({
                      kind: 'error',
                      scriptName: state.scriptName,
                      message: error instanceof Error ? error.message : 'Retry failed.'
                    })
                  })
              }
            : undefined
        }
        onSendList={(text) => host.sendMessage(text)}
      />
    )
  }

  const current = state.stack.at(-1)
  // A ready state always holds at least one diagram.
  if (!current) {
    return null
  }
  const prev = state.stack.at(-2) ?? null

  return (
    <Diagram
      diagram={current}
      host={host}
      displayMode={displayMode}
      backWorkerName={prev?.worker.name ?? null}
      onNavigateDiagram={(next) =>
        setState((curr) =>
          curr.kind === 'ready' ? { kind: 'ready', stack: [...curr.stack, next] } : curr
        )
      }
      onNavigateBack={() =>
        setState((curr) =>
          curr.kind === 'ready' && curr.stack.length > 1
            ? { kind: 'ready', stack: curr.stack.slice(0, -1) }
            : curr
        )
      }
    />
  )
}

const rootElement = document.getElementById('root')
if (rootElement) {
  createRoot(rootElement).render(<WorkerDiagramApp />)
}
