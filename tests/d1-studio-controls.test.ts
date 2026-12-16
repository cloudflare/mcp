import { describe, expect, it } from 'vitest'
import { submitRuns } from '../src/d1-studio/app/controls'
import { cardReducer, initialCard } from '../src/d1-studio/app/machines'
import type { CardEvent, CardState } from '../src/d1-studio/app/machines'
import type { D1Query } from '../src/d1-studio/contract'
import { D1_STUDIO_CONTROLS } from '../src/d1-studio/usage-controls'
import { USAGE_CONTROL } from '../src/mcp-apps/app-shell/usage-event-fields'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import cardSource from '../src/d1-studio/app/d1-studio-app.tsx?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import consoleSource from '../src/d1-studio/app/console.tsx?raw'

const query: D1Query = {
  purpose: 'query',
  title: 'Top',
  sql: 'SELECT name FROM t LIMIT 10',
  outcome: {
    status: 'rows',
    columns: ['name'],
    rows: [['a']],
    rowCount: 1,
    meta: { durationMs: 1, rowsRead: 1, rowsWritten: 0 }
  }
}

const run = (state: CardState, ...events: Array<CardEvent>) => events.reduce(cardReducer, state)
const editing = (draft: string, can: boolean | { run: boolean; send: boolean } = true) =>
  run(initialCard(query, can), { type: 'pane.toggle' }, { type: 'draft.change', draft })

describe('submitRuns', () => {
  // `run` counts a submit only when cardReducer starts a read from it.
  it.each([
    ['a read', editing('SELECT 1')],
    ['a write, which goes to the chat', editing('DELETE FROM t')],
    ['a typo Run can’t take', editing('SELEC 1')],
    ['an empty draft', editing('')],
    ['a host that can’t run', editing('SELECT 1', { run: false, send: true })],
    ['a read already running', run(editing('SELECT 1'), { type: 'submit' })],
    ['a card that can’t be edited', initialCard(query, false)]
  ])('agrees with cardReducer for %s', (_case, state) => {
    const started = cardReducer(state, { type: 'submit' }).run
    expect(submitRuns(state)).toBe(started !== state.run && started.status === 'running')
  })
})

describe('D1 Studio’s controls', () => {
  it('are each one word the Worker accepts', () => {
    for (const control of D1_STUDIO_CONTROLS) {
      expect(control).toMatch(USAGE_CONTROL)
    }
  })

  it('are each recorded somewhere in the view, and nothing else is', () => {
    const source = `${String(cardSource)}${String(consoleSource)}`
    const named = [...source.matchAll(/record\('([a-z_]+)'\)/g)].map((m) => m[1])
    // The copy formats are recorded as `copy_${f}`, and the copy-all buttons as copy_csv or copy_json.
    const formats = source.includes('record(`copy_${f}`)')
      ? ['copy_markdown', 'copy_csv', 'copy_json']
      : []
    expect(new Set([...named, ...formats])).toEqual(new Set(D1_STUDIO_CONTROLS))
  })
})
