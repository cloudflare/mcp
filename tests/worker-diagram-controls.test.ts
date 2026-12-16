import { describe, expect, it } from 'vitest'
import { USAGE_CONTROL, USAGE_EVENTS_TAG_NAME } from '../src/mcp-apps/app-shell/usage-event-fields'
import { checkedUsageEvents, knownNames, sparrowEventName } from '../src/mcp-apps/usage-events'
import { appHtml } from '../src/worker-diagram/app-html.generated'
import { expandControl } from '../src/worker-diagram/app/controls'
import { FAILED_RETRY_RESULT, retryDiagram } from '../src/worker-diagram/app/retry'
import type { RetryDeps } from '../src/worker-diagram/app/retry'
import type { CallToolResult } from '@modelcontextprotocol/client'
import { WorkerDiagramSchema } from '../src/worker-diagram/contract'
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

  it('wires the host calls, Try again and the controls into the page', () => {
    const source = String(appSource)
    expect(source).toMatch(/recordHostCalls\(app, \w+\)/)
    expect(source).toMatch(/retryDiagram\(\{/)
    expect(source).toMatch(/<RecordControlContext value=\{\w+\}>/)
  })
})

/** Try again with `call` as the host's answer, and every usage event it records, in order. */
async function retry(call: RetryDeps['call']) {
  const recorded: Array<['retry'] | ['call'] | ['view', CallToolResult, boolean]> = []
  const view = await retryDiagram({
    call: () => {
      recorded.push(['call'])
      return call()
    },
    recordRetry: () => recorded.push(['retry']),
    recordView: (result, ready) => recorded.push(['view', result, ready])
  })
  return { view, recorded }
}

const diagram = WorkerDiagramSchema.parse({
  version: 1,
  source: 'cloudflare-api',
  requestId: '30000000-0000-4000-8000-000000000001',
  fetchedAt: '2026-11-10T00:00:00.000Z',
  accountId: '00000000000000000000000000000001',
  worker: { name: 'synthetic-worker' },
  relationships: [],
  coverage: Object.fromEntries(
    Object.keys(WorkerDiagramSchema.shape.coverage.shape).map((key) => [
      key,
      { state: 'complete', reads: 0 }
    ])
  ),
  reads: { operations: 0 }
})

describe('Try again’s usage events', () => {
  it('records retry before the call, then one ready view of the diagram', async () => {
    const answer: CallToolResult = { content: [], structuredContent: diagram }

    const { view, recorded } = await retry(async () => answer)

    expect(recorded).toEqual([['retry'], ['call'], ['view', answer, true]])
    expect(view).toEqual({ kind: 'ready', diagram })
  })

  it('records one view, not ready, of the error the tool answered with', async () => {
    const answer: CallToolResult = { isError: true, content: [{ type: 'text', text: 'Boom.' }] }

    const { view, recorded } = await retry(async () => answer)

    expect(recorded).toEqual([['retry'], ['call'], ['view', answer, false]])
    expect(view).toMatchObject({ kind: 'error', message: 'Boom.' })
  })

  it('records one view, not ready, for a success the card can’t read', async () => {
    const unreadable: CallToolResult = { content: [], structuredContent: { version: 1 } }

    const { view, recorded } = await retry(async () => unreadable)

    expect(recorded).toEqual([['retry'], ['call'], ['view', unreadable, false]])
    expect(view).toMatchObject({ kind: 'error', errorKind: 'unreadable' })
  })

  it('records one error view when the call fails without an answer', async () => {
    const { view, recorded } = await retry(async () => {
      throw new Error('Host went away.')
    })

    expect(recorded).toEqual([['retry'], ['call'], ['view', FAILED_RETRY_RESULT, false]])
    expect(view).toEqual({ kind: 'error', errorKind: 'failed', message: 'Host went away.' })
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
