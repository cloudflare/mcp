import { describe, expect, it } from 'vitest'
import { WorkerDiagramSchema } from '../../src/worker-diagram/contract'
import { UNREADABLE_RESULT_MESSAGE, resultView } from '../../src/worker-diagram/app/result-view'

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
  reads: { operations: 0, attempts: 0 }
})
const text = (value: string) => [{ type: 'text', text: value }]

describe('what the Worker diagram card shows for a result', () => {
  it('draws a valid diagram', () => {
    expect(resultView({ structuredContent: diagram, content: text('note') })).toEqual({
      kind: 'ready',
      diagram
    })
  })

  it("shows a tool error's own message", () => {
    expect(resultView({ isError: true, content: text('No Worker named "x".') })).toEqual({
      kind: 'error',
      message: 'No Worker named "x".'
    })
  })

  it('says a success it cannot read is unreadable, never printing its text', () => {
    for (const result of [
      { structuredContent: { version: 2, nope: true }, content: text('{"version":2,"nope":true}') },
      { content: text('only text') }
    ]) {
      expect(resultView(result)).toEqual({ kind: 'error', message: UNREADABLE_RESULT_MESSAGE })
    }
  })
})
