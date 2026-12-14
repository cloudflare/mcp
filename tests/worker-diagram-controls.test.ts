import { describe, expect, it } from 'vitest'
import { USAGE_CONTROL, USAGE_EVENTS_TAG_NAME } from '../src/mcp-apps/app-shell/usage-event-fields'
import { checkedUsageEvents, knownNames, sparrowEventName } from '../src/mcp-apps/usage-events'
import { appHtml } from '../src/worker-diagram/app-html.generated'
import { expandControl } from '../src/worker-diagram/app/controls'
import { WORKER_DIAGRAM_CONTROLS } from '../src/worker-diagram/usage-controls'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import diagramSource from '../src/worker-diagram/app/Diagram.tsx?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import inlineSource from '../src/worker-diagram/app/InlineFlow.tsx?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import appSource from '../src/worker-diagram/app/worker-diagram-app.tsx?raw'

describe('the Worker diagram’s usage events', () => {
  it('ships the usage events tag reader, which it now sets up itself', () => {
    expect(appHtml).toContain(USAGE_EVENTS_TAG_NAME)
  })

  it('records each drawn result and Try again, as mountMcpApp does', () => {
    const source = String(appSource)
    expect(source).toContain('recordHostCalls(app, events)')
    expect(source).toContain("events.record('retry')")
    expect(source.match(/recordView\(/g)?.length).toBeGreaterThanOrEqual(3)
    expect(source).toContain('<RecordControlContext value={recordControl}>')
  })
})

describe('the Worker diagram’s controls', () => {
  it('are each one word the Worker accepts', () => {
    for (const control of WORKER_DIAGRAM_CONTROLS) {
      expect(control).toMatch(USAGE_CONTROL)
    }
  })

  it('are each recorded somewhere in the view, and nothing else is', () => {
    const diagram = String(diagramSource)
    const source = diagram + String(inlineSource)
    const named = [...source.matchAll(/record\('([a-z_]+)'\)/g)].map((m) => m[1])
    // Each selection kind is recorded as `inspect_<kind>`.
    const selection = diagram.slice(diagram.indexOf('type FullscreenSelection'))
    const kinds = [...selection.slice(0, selection.indexOf('\n\n')).matchAll(/kind: '([a-z]+)'/g)]
    expect(source).toContain('record(`inspect_${next.kind}`)')
    const inspected = kinds.map((m) => `inspect_${m[1]}`)
    // Each disclosure records its expand_ control, through expandControl.
    const ids = [...source.matchAll(/id="([a-z]+)"/g)].map((m) => m[1] ?? '')
    const expanded = ids.flatMap((id) => expandControl(id) ?? [])
    expect(new Set([...named, ...inspected, ...expanded])).toEqual(new Set(WORKER_DIAGRAM_CONTROLS))
  })

  it('are the Worker diagram’s, which the Worker accepts and names in the event', () => {
    expect([...(knownNames().controls.get('workers_diagram') ?? [])]).toEqual([
      ...WORKER_DIAGRAM_CONTROLS
    ])
    const [event] = checkedUsageEvents([
      { app: 'workers_diagram', action: 'control', control: 'inspect_bindings', host: 'claude' }
    ])
    expect(sparrowEventName(event!)).toBe(
      'mcp app: workers_diagram control inspect_bindings - claude'
    )
  })
})
