import { describe, expect, it } from 'vitest'
import { DIAGRAM_ERRORS, WorkerDiagramSchema } from '../../src/worker-diagram/contract'
import { WWW_AUTHENTICATE_META_KEY } from '../../src/scope-challenge'
import {
  UNREADABLE_RESULT_MESSAGE,
  STEP_UP_META_KEY,
  errorAdvice,
  resultView,
  shortStateCopy
} from '../../src/worker-diagram/app/result-view'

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
      errorKind: 'notFound',
      message: 'No Worker named "x".'
    })
  })

  it('says a success it cannot read is unreadable, never printing its text', () => {
    for (const result of [
      { structuredContent: { version: 2, nope: true }, content: text('{"version":2,"nope":true}') },
      { content: text('only text') }
    ]) {
      expect(resultView(result)).toEqual({
        kind: 'error',
        errorKind: 'unreadable',
        message: UNREADABLE_RESULT_MESSAGE
      })
    }
  })
})

describe('what an error card offers', () => {
  const kindOf = (text: string) => {
    const view = resultView({ isError: true, content: [{ type: 'text', text }] })
    return view.kind === 'error' ? view.errorKind : 'ready'
  }

  it('reads each collector error as its kind', () => {
    expect(kindOf(DIAGRAM_ERRORS.cancelled)).toBe('cancelled')
    expect(kindOf(DIAGRAM_ERRORS.notFoundIn(3))).toBe('notFound')
    expect(kindOf(DIAGRAM_ERRORS.notFoundInAccount('x', 'a'))).toBe('notFound')
    expect(kindOf(DIAGRAM_ERRORS.ambiguous('A (1), B (2)'))).toBe('needsAccount')
    expect(kindOf(DIAGRAM_ERRORS.tooManyAccounts)).toBe('needsAccount')
    expect(kindOf(DIAGRAM_ERRORS.accountNotConnected('a'.repeat(32)))).toBe('needsAccount')
    expect(kindOf(DIAGRAM_ERRORS.noVersions('my-worker', 'a'.repeat(32)))).toBe('noVersions')
    // No account to choose from: listing Workers can't help, signing in with one can.
    expect(kindOf(DIAGRAM_ERRORS.noAccounts)).toBe('refused')
    expect(kindOf(DIAGRAM_ERRORS.rootDenied)).toBe('refused')
    expect(kindOf(DIAGRAM_ERRORS.rootFailed)).toBe('failed')
    expect(kindOf('Something else')).toBe('other')
  })

  it('reads a step-up for a missing scope as a refusal, whatever its text', () => {
    expect(STEP_UP_META_KEY).toBe(WWW_AUTHENTICATE_META_KEY)
    const view = resultView({
      isError: true,
      content: [{ type: 'text', text: 'GET /accounts/a/workers/scripts/x/settings was refused.' }],
      _meta: { [WWW_AUTHENTICATE_META_KEY]: ['Bearer error="insufficient_scope"'] }
    })
    expect(view).toMatchObject({ kind: 'error', errorKind: 'refused' })
  })

  it('offers Try again only where asking again can change the answer', () => {
    expect(errorAdvice('failed').retry).toBe(true)
    expect(errorAdvice('cancelled').retry).toBe(true)
    // A deploy changes the answer, and the card can't list what isn't deployed.
    expect(errorAdvice('noVersions')).toEqual({ hint: null, retry: true, listWorkers: false })
    for (const kind of ['notFound', 'needsAccount', 'refused', 'disconnected'] as const) {
      expect(errorAdvice(kind).retry).toBe(false)
    }
  })

  it('gives no hint that repeats the message or blames the Worker name for a host problem', () => {
    for (const kind of ['cancelled', 'disconnected', 'unreadable', 'notFound'] as const) {
      expect(errorAdvice(kind).hint).toBeNull()
    }
    expect(errorAdvice('refused').hint).toMatch(/admin/)
    expect(errorAdvice('notFound').listWorkers).toBe(true)
    expect(errorAdvice('disconnected').listWorkers).toBe(false)
  })
})

describe('what an error card says', () => {
  it('says a cancel was the user’s stop, without the danger tone', () => {
    expect(shortStateCopy('cancelled', DIAGRAM_ERRORS.cancelled)).toEqual({
      title: 'Diagram stopped',
      tone: 'neutral',
      body: 'Reading it was cancelled before it finished. Nothing in your account changed.'
    })
  })

  it('says a Worker with no versions has nothing deployed, without the danger tone', () => {
    const message = DIAGRAM_ERRORS.noVersions('my-worker', 'a'.repeat(32))

    expect(shortStateCopy('noVersions', message)).toEqual({
      title: 'Nothing deployed yet',
      tone: 'neutral',
      body: message
    })
  })

  it('puts the catch-all failure in the user’s words, not the collector’s', () => {
    const copy = shortStateCopy('failed', DIAGRAM_ERRORS.failedSafely)

    expect(copy).toEqual({
      title: 'Couldn’t map this Worker',
      tone: 'danger',
      body: 'Something went wrong reading it. Nothing in your account changed.'
    })
    expect(DIAGRAM_ERRORS.failedSafely).not.toMatch(/collection|safely/)
  })

  it('keeps a failure’s own message, with its hint', () => {
    expect(shortStateCopy('failed', DIAGRAM_ERRORS.rootFailed).body).toBe(
      `${DIAGRAM_ERRORS.rootFailed} This is often temporary.`
    )
    expect(shortStateCopy('refused', DIAGRAM_ERRORS.rootDenied)).toMatchObject({
      tone: 'danger',
      body: `${DIAGRAM_ERRORS.rootDenied} Ask an account admin for it, or sign in with an account that has it.`
    })
  })

  it('draws a lost host connection as a failure that points at the text result', () => {
    expect(shortStateCopy('disconnected', 'ignored')).toMatchObject({
      tone: 'danger',
      body: 'The assistant still has the result.'
    })
  })
})
