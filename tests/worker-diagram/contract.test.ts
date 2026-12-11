import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { DiagramInputSchema, WorkerDiagramSchema } from '../../src/worker-diagram/contract'

describe('Worker diagram contract', () => {
  it('parses only the explicit account and Worker selection', () => {
    expect(
      DiagramInputSchema.parse({
        account_id: '00000000000000000000000000000001',
        script_name: 'diagram-target'
      })
    ).toEqual({
      account_id: '00000000000000000000000000000001',
      script_name: 'diagram-target'
    })
  })

  it('rejects `.` and `..` as the Worker name and accepts other dotted names', () => {
    for (const script_name of ['.', '..']) {
      expect(DiagramInputSchema.safeParse({ script_name }).success).toBe(false)
    }
    for (const script_name of ['a', '.a', 'a.', '...', '..a', '.\n', 'my.worker']) {
      expect(DiagramInputSchema.safeParse({ script_name }).success).toBe(true)
    }
  })

  it('lists script_name patterns without lookaround, which RE2 clients cannot compile (#497)', () => {
    const patterns = JSON.stringify(z.toJSONSchema(DiagramInputSchema)).match(/"pattern":"[^"]*"/g)
    expect(patterns).not.toBeNull()
    for (const pattern of patterns ?? []) {
      expect(pattern).not.toMatch(/\(\?<?[=!]/)
    }
  })

  it('rejects mismatched relationship endpoints and unprojected fields', () => {
    const relationships = WorkerDiagramSchema.shape.relationships
    expect(
      relationships.safeParse([
        {
          kind: 'serviceBinding',
          direction: 'outgoing',
          endpoint: { kind: 'worker', name: 'target' },
          bindingName: 'SERVICE'
        }
      ])
    ).toEqual({
      success: true,
      data: [
        {
          kind: 'serviceBinding',
          direction: 'outgoing',
          endpoint: { kind: 'worker', name: 'target' },
          bindingName: 'SERVICE'
        }
      ]
    })
    for (const endpoint of [
      { kind: 'queue', id: 'queue-id' },
      { kind: 'worker', name: 'target', settings: { secret: 'not-public' } }
    ]) {
      expect(
        relationships.safeParse([
          { kind: 'serviceBinding', direction: 'outgoing', endpoint, bindingName: 'SERVICE' }
        ]).success
      ).toBe(false)
    }
  })

  it('requires explicit reasons for partial and unattempted coverage', () => {
    const coverage = WorkerDiagramSchema.shape.coverage.shape.routes
    expect(coverage.parse({ state: 'partial', reads: 2, reasons: ['pageLimit'] })).toEqual({
      state: 'partial',
      reads: 2,
      reasons: ['pageLimit']
    })
    for (const invalid of [
      { state: 'partial', reads: 2, reasons: [] },
      { state: 'partial', reads: 49, reasons: ['budget'] },
      { state: 'unsupported', reads: 1 },
      { state: 'notAttempted', reads: 0 },
      { state: 'complete', reads: 1, body: { secret: 'not-public' } }
    ]) {
      expect(coverage.safeParse(invalid).success).toBe(false)
    }
  })
})
