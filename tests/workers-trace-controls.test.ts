import { describe, expect, it } from 'vitest'
import { USAGE_CONTROL } from '../src/mcp-apps/app-shell/usage-event-fields'
import { WORKERS_TRACE_CONTROLS } from '../src/workers-trace/usage-controls'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import waterfallSource from '../src/workers-trace/app/workers-trace.tsx?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import inspectorSource from '../src/workers-trace/app/inspector.tsx?raw'

describe('the Workers trace App’s controls', () => {
  it('are each one word the Worker accepts', () => {
    for (const control of WORKERS_TRACE_CONTROLS) {
      expect(control).toMatch(USAGE_CONTROL)
    }
  })

  it('are each recorded somewhere in the view, and nothing else is', () => {
    const source = `${String(waterfallSource)}${String(inspectorSource)}`
    const named = [...source.matchAll(/recordControl\('([a-z_]+)'\)|control="([a-z_]+)"/g)].map(
      (m) => m[1] ?? m[2]
    )
    expect(new Set(named)).toEqual(new Set(WORKERS_TRACE_CONTROLS))
  })
})
