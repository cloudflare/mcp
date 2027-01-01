import { describe, expect, it } from 'vitest'
import { HOST_FAILED } from '../src/d1-studio/app/error-text'
import type { D1Outcome, D1Query } from '../src/d1-studio/contract'
import {
  arrivalRows,
  fitColumns,
  flexColumn,
  foldsToPeek,
  nextPeek,
  noRowsLine,
  serializeRows
} from '../src/d1-studio/app/format'
import {
  CONSOLE_PAGE_ROWS,
  PAGE_ROWS,
  ageWords,
  canRevert,
  cardKind,
  cardReducer,
  compareOutcomes,
  copyReducer,
  foldedRunLine,
  foundWords,
  heldRows,
  initialCard,
  isStale,
  isEdited,
  keptOutcome,
  heldIsContiguous,
  nextSort,
  pageCount,
  pageRows,
  shownOutcome,
  shownSql,
  sortRows,
  type CardEvent,
  type CardState
} from '../src/d1-studio/app/machines'
import { foldSql, wrapOnlyAtClauses } from '../src/d1-studio/app/sql-fold'
import {
  canReadMore,
  runRead,
  runViewRead,
  sliceSql,
  unwrappedColumns
} from '../src/d1-studio/app/run'
import { rawOutcome } from '../src/d1-studio/raw'
import {
  classifyStatement,
  cleanD1Error,
  closest,
  errorToken,
  hasIdentifier,
  replaceIdentifier,
  WRITE_KEYWORDS
} from '../src/d1-studio/statement'
import { tablesIn } from '../src/d1-studio/read'
import { fixOf, markOf, reasonOf, verdictOf } from '../src/d1-studio/app/verdict'

const rows = (r: (string | number | null)[][]): D1Outcome => ({
  status: 'rows',
  columns: ['name', 'n'],
  rows: r,
  rowCount: r.length,
  meta: { durationMs: 1.5, rowsRead: 10, rowsWritten: 0 }
})
const query = (outcome: D1Outcome, purpose: D1Query['purpose'] = 'query'): D1Query => ({
  purpose,
  title: 'Top',
  sql: 'SELECT name, n FROM t LIMIT 10',
  outcome
})
const run = (state: CardState, ...events: CardEvent[]) => events.reduce(cardReducer, state)

describe('classifyStatement', () => {
  it.each([
    'SELECT 1',
    'select * from t;',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'EXPLAIN QUERY PLAN SELECT * FROM t',
    'explain select 1',
    'EXPLAIN PRAGMA table_info(t)',
    'VALUES (1), (2)',
    'PRAGMA table_info(appointments)',
    "SELECT replace(name, 'a', 'b') FROM t",
    "SELECT 'DELETE FROM t; DROP TABLE x' AS s",
    'SELECT "update" FROM t -- delete everything\n',
    'SELECT 1 /* ; DROP TABLE t */',
    "SELECT SUM(CASE WHEN status = 'no_show' THEN price END) AS lost FROM t",
    'SELECT a$b FROM t',
    'SELECT ?1, :a, @b, $c, $d(e) FROM t'
  ])('reads: %s', (sql) => {
    expect(classifyStatement(sql)).toEqual({ kind: 'read' })
  })

  it.each([
    ['DELETE FROM t', 'DELETE'],
    ['WITH x AS (SELECT 1) DELETE FROM t', 'DELETE'],
    ['INSERT INTO t VALUES (1)', 'INSERT'],
    ['REPLACE INTO t VALUES (1)', 'REPLACE'],
    // A replace() function earlier in the text doesn't vouch for a later REPLACE INTO.
    [
      "WITH x AS (SELECT replace(name,'a','b') AS n FROM t) REPLACE INTO t2(n) SELECT n FROM x",
      'REPLACE'
    ],
    ['CREATE INDEX i ON t(a)', 'CREATE'],
    ['PRAGMA foreign_keys = OFF', 'PRAGMA'],
    ['PRAGMA journal_mode', 'PRAGMA'],
    // SQLite applies a pragma while it compiles the EXPLAIN, so EXPLAIN doesn't make it a read.
    ['EXPLAIN PRAGMA foreign_keys = 0', 'PRAGMA'],
    ['EXPLAIN QUERY PLAN PRAGMA defer_foreign_keys = 1', 'PRAGMA'],
    ['EXPLAIN', 'EXPLAIN'],
    ['BEGIN', 'BEGIN'],
    ['END TRANSACTION', 'END'],
    ['ATTACH DATABASE x AS y', 'ATTACH'],
    // A TCL-style parameter's (…) runs to the first ) or space, so its /*, -- or quote starts nothing (#444).
    ['WITH x AS (SELECT $a(/*)) DELETE FROM t --*/', 'DELETE'],
    ['WITH x AS (SELECT :a(--)) DELETE FROM t', 'DELETE'],
    ["WITH x AS (SELECT @a(')) DELETE FROM t --'", 'DELETE'],
    ['WITH x AS (SELECT $a::b(/*)) UPDATE t SET a = 1 --*/', 'UPDATE'],
    // ?NNN reads only digits, so the $ after it starts a TCL parameter, not part of a name.
    ['WITH x AS (SELECT ?1$a(/*)) DELETE FROM t --*/', 'DELETE'],
    ['WITH x AS (SELECT ?$a(/*)) DELETE FROM t --*/', 'DELETE'],
    // After a no-break space SQLite reads another pragma's name.
    ['PRAGMA \u00a0table_info(t)', 'PRAGMA']
  ])('writes: %s', (sql, keyword) => {
    expect(classifyStatement(sql)).toEqual({ kind: 'write', keyword })
  })

  it('refuses more than one statement, and an empty text', () => {
    expect(classifyStatement('SELECT 1; SELECT 2')).toEqual({ kind: 'multiple' })
    expect(classifyStatement('SELECT $a(/*); DELETE FROM t; --*/')).toEqual({ kind: 'multiple' })
    expect(classifyStatement('  ;  -- nothing')).toEqual({ kind: 'empty' })
  })
})

describe('replaceIdentifier', () => {
  it('replaces whole identifiers only, never inside a longer name, a string or a comment', () => {
    const sql = "SELECT nam, surname FROM users WHERE note = 'nam' -- nam\n AND u.nam > 1"
    expect(replaceIdentifier(sql, 'nam', 'name')).toBe(
      "SELECT name, surname FROM users WHERE note = 'nam' -- nam\n AND u.name > 1"
    )
    expect(replaceIdentifier('SELECT a.start_at FROM a', 'a.start_at', 'a.starts_at')).toBe(
      'SELECT a.starts_at FROM a'
    )
    expect(hasIdentifier("SELECT surname FROM t WHERE x = 'nam'", 'nam')).toBe(false)
  })
})

describe('D1 errors', () => {
  it('cleans the wrapper and finds the identifier', () => {
    const error = cleanD1Error('D1_ERROR: no such column: a.start_at: SQLITE_ERROR')
    expect(error).toBe('no such column: a.start_at')
    expect(errorToken(error)).toBe('a.start_at')
  })

  it('reads a raw body into an outcome, capping rows and counting them', () => {
    const body = {
      success: true,
      result: [
        {
          results: { columns: ['a', 'o'], rows: [...Array(250)].map((_, i) => [i, { x: 1 }]) },
          meta: { duration: 2, rows_read: 250, timings: { sql_duration_ms: 1.25 } }
        }
      ]
    }
    const outcome = rawOutcome(200, body)
    expect(outcome).toMatchObject({ status: 'rows', columns: ['a', 'o'], rowCount: 250 })
    if (outcome.status !== 'rows') throw new Error('expected rows')
    expect(outcome.rows).toHaveLength(200)
    expect(outcome.rows[0]).toEqual([0, '{"x":1}'])
    expect(outcome.meta).toEqual({ durationMs: 1.25, rowsRead: 250, rowsWritten: null })
  })

  it('reads a failed raw body', () => {
    expect(
      rawOutcome(400, {
        success: false,
        errors: [{ code: 7500, message: 'no such table: nope: SQLITE_ERROR' }]
      })
    ).toEqual({ status: 'failed', error: 'no such table: nope', token: 'nope' })
  })
})

describe('noRowsLine', () => {
  it('says how many rows D1 read only when it read some', () => {
    expect(noRowsLine(1204)).toBe('No rows matched (1,204 read).')
    expect(noRowsLine(0)).toBe('No rows matched.')
    expect(noRowsLine(null)).toBe('No rows matched.')
  })
})

describe('foldsToPeek (C-01: folding in ChatGPT leaves no blank band)', () => {
  it('shows the first rows when the folded card would be under ChatGPT’s 200 px frame', () => {
    expect(foldsToPeek(130, 200, 4)).toBe(true)
  })

  it('folds to the SQL where the host has no least frame (Claude, fullscreen)', () => {
    expect(foldsToPeek(130, 0, 4)).toBe(false)
  })

  it('folds to the SQL when the folded card already clears 200 px', () => {
    expect(foldsToPeek(212, 200, 4)).toBe(false)
  })

  it('folds as before for one or two rows, which leave nothing behind "Show … more rows"', () => {
    expect(foldsToPeek(130, 200, 2)).toBe(false)
  })
})

describe('foldedRunLine (C-03: the line under a folded query)', () => {
  it('keeps a failed Run’s error after Cancel, in the danger tone', () => {
    expect(foldedRunLine({ status: 'failed', error: 'no such column: nope' })).toEqual({
      tone: 'danger',
      text: 'no such column: nope'
    })
  })

  it('says a write went to the chat', () => {
    expect(foldedRunLine({ status: 'sent', sql: 'DELETE FROM t' })?.tone).toBe('note')
  })

  it('says nothing when there was no Run', () => {
    expect(foldedRunLine({ status: 'idle' })).toBeUndefined()
  })
})

describe('flexColumn (C-05: a numbers-only table keeps its widths)', () => {
  it('gives way on the first text column', () => {
    expect(flexColumn(3, [[1, 'runs', 'x']])).toBe(1)
  })

  it('has none for a one-column count, so the spacer takes the rest and the number stays under its name', () => {
    expect(flexColumn(1, [[8]])).toBe(-1)
  })
})

describe('arrivalRows', () => {
  it('opens every row of a result of up to ten, however long its SQL', () => {
    expect(arrivalRows(4, 320)).toBe('all')
    expect(arrivalRows(10, 120)).toBe('all')
  })

  it('peeks a longer result only when its folded card is under 200 px', () => {
    expect(arrivalRows(23, 131)).toBe('peek')
    expect(arrivalRows(23, 240)).toBe('folded')
  })

  it('leaves a result with no rows folded', () => {
    expect(arrivalRows(0, 120)).toBe('folded')
  })
})

describe('nextPeek', () => {
  const peek = { shown: 'read', rows: 1, settled: false }

  it('adds a row while the open card is under 200 px, and settles once it clears it', () => {
    expect(nextPeek(peek, 10, 170)).toEqual({ ...peek, rows: 2 })
    expect(nextPeek({ ...peek, rows: 2 }, 10, 206)).toEqual({ ...peek, rows: 2, settled: true })
  })

  it('shows the whole first page rather than hide one row behind the button', () => {
    expect(nextPeek(peek, 2, 209)).toBeUndefined()
    expect(nextPeek({ ...peek, rows: 8 }, 9, 180)).toBeUndefined()
  })

  it('leaves a settled peek alone', () => {
    const settled = { ...peek, rows: 3, settled: true }
    expect(nextPeek(settled, 10, 120)).toBe(settled)
  })
})

describe('cardKind', () => {
  it('derives every kind from the outcome and purpose', () => {
    expect(cardKind('query', null)).toBe('running')
    expect(cardKind('query', rows([['a', 1]]))).toBe('rows')
    expect(cardKind('query', rows([]))).toBe('none')
    expect(cardKind('tables', rows([]))).toBe('empty-db')
    expect(cardKind('query', { status: 'failed', error: 'x' })).toBe('error')
  })
})

describe('card machine', () => {
  const start = () =>
    initialCard(
      query(
        rows([
          ['b', 2],
          ['a', 1]
        ])
      ),
      true
    )

  it('opens rows only when there are rows', () => {
    expect(run(start(), { type: 'rows.toggle' }).rows).toBe('open')
    const empty = initialCard(query(rows([])), true)
    expect(run(empty, { type: 'rows.toggle' }).rows).toBe('closed')
  })

  it('back from fullscreen folds the SQL and keeps the rows as they were (V-02)', () => {
    const draft = 'SELECT name FROM t'
    const open = run(
      start(),
      { type: 'rows.toggle' },
      { type: 'pane.toggle' },
      { type: 'draft.change', draft }
    )

    const back = run(open, { type: 'fold' })

    expect(back.rows).toBe('open')
    expect(back.pane).toBe('short')
    expect(back.draft).toBe(draft)
    expect(run(start(), { type: 'fold' }).rows).toBe('closed')
  })

  it('pane.open opens the editor once: a second open never folds it again', () => {
    const once = run(start(), { type: 'pane.open' })
    const twice = run(once, { type: 'pane.open' })

    expect(once.pane).toBe('full')
    expect(twice).toBe(once)
  })

  it('folds the editor when the chevron closes the rows, keeping the draft', () => {
    const draft = 'SELECT name FROM t'
    const open = run(
      start(),
      { type: 'rows.toggle' },
      { type: 'pane.toggle' },
      { type: 'draft.change', draft }
    )
    expect(open.pane).toBe('full')

    const closed = run(open, { type: 'rows.toggle' })

    expect(closed.rows).toBe('closed')
    expect(closed.pane).toBe('short')
    expect(closed.draft).toBe(draft)
  })

  it('leaves the editor open when the chevron opens the rows', () => {
    const s = run(start(), { type: 'pane.toggle' }, { type: 'rows.toggle' })

    expect(s.rows).toBe('open')
    expect(s.pane).toBe('full')
  })

  it('edits only in the open pane of an editable card', () => {
    expect(run(start(), { type: 'draft.change', draft: 'x' }).draft).toBe(start().draft)
    const readOnly = initialCard(query(rows([])), false)
    expect(run(readOnly, { type: 'pane.toggle' }, { type: 'draft.change', draft: 'x' }).draft).toBe(
      readOnly.draft
    )
    expect(
      run(start(), { type: 'pane.toggle' }, { type: 'draft.change', draft: 'SELECT 2' }).draft
    ).toBe('SELECT 2')
  })

  it('runs a read, lays the result over the agent’s, and opens the rows', () => {
    let s = run(start(), { type: 'pane.toggle' }, { type: 'draft.change', draft: 'SELECT 9 AS n' })
    s = run(s, { type: 'sort', column: 0 }, { type: 'submit' })
    expect(s.run).toEqual({ status: 'running', id: 1, sql: 'SELECT 9 AS n' })
    // A second submit while running does nothing.
    expect(run(s, { type: 'submit' })).toBe(s)
    s = run(s, { type: 'run.done', id: 1, outcome: rows([['z', 9]]), at: 0, sentAt: 0 })
    expect(s.run).toEqual({ status: 'idle' })
    expect(s.rows).toBe('open')
    expect(s.sort).toBeNull()
    expect(shownSql(s)).toBe('SELECT 9 AS n')
    expect(shownOutcome(s)).toEqual(rows([['z', 9]]))
    expect(isEdited(s)).toBe(true)
    // The agent's query is never changed.
    expect(s.query.sql).toBe('SELECT name, n FROM t LIMIT 10')
  })

  it('ignores a reply to a run the user reverted', () => {
    let s = run(
      start(),
      { type: 'pane.toggle' },
      { type: 'draft.change', draft: 'SELECT 1' },
      { type: 'submit' }
    )
    s = run(s, { type: 'revert' })
    expect(s.run).toEqual({ status: 'idle' })
    expect(isEdited(s)).toBe(false)
    expect(run(s, { type: 'run.done', id: 1, outcome: rows([]), at: 0, sentAt: 0 })).toBe(s)
    expect(run(s, { type: 'run.error', id: 1, error: 'late' })).toBe(s)
  })

  it('ignores a reply to an older run', () => {
    let s = run(start(), { type: 'pane.toggle' }, { type: 'submit' })
    s = run(s, { type: 'run.error', id: 1, error: 'host down' })
    expect(s.run).toEqual({ status: 'failed', error: 'host down' })
    s = run(s, { type: 'submit' })
    expect(s.run).toMatchObject({ status: 'running', id: 2 })
    expect(run(s, { type: 'run.done', id: 1, outcome: rows([]), at: 0, sentAt: 0 })).toBe(s)
  })

  it('hands a write to the chat instead of running it', () => {
    let s = run(
      start(),
      { type: 'pane.toggle' },
      { type: 'draft.change', draft: 'DELETE FROM t' },
      { type: 'submit' }
    )
    expect(s.run).toEqual({ status: 'sending', id: 1, sql: 'DELETE FROM t' })
    expect(run(s, { type: 'run.done', id: 1, outcome: rows([]), at: 0, sentAt: 0 })).toBe(s)
    s = run(s, { type: 'send.done', id: 1 })
    expect(s.run).toEqual({ status: 'sent', sql: 'DELETE FROM t' })
    expect(shownOutcome(s)).toBe(s.query.outcome)
    // Editing again clears the hand-off.
    expect(run(s, { type: 'draft.change', draft: 'SELECT 1' }).run).toEqual({ status: 'idle' })
  })

  it('does nothing for an empty draft', () => {
    const s = run(start(), { type: 'pane.toggle' }, { type: 'draft.change', draft: '  ' })
    expect(run(s, { type: 'submit' })).toBe(s)
  })

  it('sorts ascending, descending, then back', () => {
    expect(nextSort(null, 1)).toEqual({ column: 1, dir: 'asc' })
    expect(nextSort({ column: 1, dir: 'asc' }, 1)).toEqual({ column: 1, dir: 'desc' })
    expect(nextSort({ column: 1, dir: 'desc' }, 1)).toBeNull()
    expect(nextSort({ column: 1, dir: 'desc' }, 0)).toEqual({ column: 0, dir: 'asc' })
    const r = [
      ['b', 2],
      ['a', null],
      ['c', 10]
    ]
    expect(sortRows(r, { column: 1, dir: 'asc' }).map((x) => x[0])).toEqual(['b', 'c', 'a'])
    expect(sortRows(r, { column: 1, dir: 'desc' }).map((x) => x[0])).toEqual(['c', 'b', 'a'])
    expect(sortRows(r, null)).toBe(r)
  })
})

describe('refresh, paging and D1 sort', () => {
  const sql = 'SELECT name, n FROM t'
  const many = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => [`r${from + i}`, from + i] as (string | number)[])
  const capped = (held: number, total: number): D1Outcome => ({
    status: 'rows',
    columns: ['name', 'n'],
    rows: many(held),
    rowCount: total,
    meta: { durationMs: 1.5, rowsRead: 10, rowsWritten: 0 }
  })
  const card = (outcome: D1Outcome) => initialCard({ ...query(outcome), sql }, true, 1_000)

  it('re-reads the agent’s SQL as a refresh: editor folds, rows open, changes found', () => {
    let s = run(
      card(
        rows([
          ['a', 1],
          ['b', 2]
        ])
      ),
      { type: 'pane.toggle' },
      { type: 'submit' }
    )
    s = run(s, {
      type: 'run.done',
      id: 1,
      outcome: rows([
        ['a', 1],
        ['b', 3]
      ]),
      at: 5_000,
      sentAt: 4_200
    })
    expect(s.pane).toBe('short')
    expect(s.rows).toBe('open')
    expect(foundWords(s.found)).toBe('1 value changed')
    const after = shownOutcome(s)
    expect(
      after.status === 'rows' &&
        s.found.kind === 'changed' &&
        s.found.was.get(after.rows[1]!)?.get(1)
    ).toBe(2)
    // Nothing to revert: the SQL is the agent's.
    expect(canRevert(s)).toBe(false)
    expect(s.shown.readAt).toBe(5_000)
    // When it was sent, which the console's history orders reads of the same entry by (#444 thread 4802790914).
    expect(s.shown.source === 'rerun' && s.shown.sentAt).toBe(4_200)
  })

  it('says no change when nothing moved, and keeps the editor open on the user’s SQL', () => {
    let s = run(card(rows([['a', 1]])), { type: 'pane.toggle' }, { type: 'submit' })
    s = run(s, { type: 'run.done', id: 1, outcome: rows([['a', 1]]), at: 2, sentAt: 2 })
    expect(foundWords(s.found)).toBe('no change')
    s = run(
      s,
      { type: 'pane.toggle' },
      { type: 'draft.change', draft: 'SELECT 1' },
      { type: 'submit' }
    )
    s = run(s, { type: 'run.done', id: 2, outcome: rows([['x', 1]]), at: 3, sentAt: 3 })
    expect(s.pane).toBe('full')
    expect(s.found).toEqual({ kind: 'edited' })
    expect(canRevert(s)).toBe(true)
    s = run(s, { type: 'revert' })
    expect(s.found).toEqual({ kind: 'agent' })
    expect(s.shown.readAt).toBe(1_000)
  })

  it('counts rows when a re-read changes how many there are', () => {
    expect(
      compareOutcomes(
        rows([['a', 1]]),
        rows([
          ['a', 1],
          ['b', 2]
        ])
      )
    ).toEqual({
      kind: 'count',
      before: 1,
      after: 2
    })
  })

  it('is stale after ten minutes, and words the age', () => {
    const s = card(rows([['a', 1]]))
    expect(isStale(s, 1_000 + 9 * 60_000)).toBe(false)
    expect(isStale(s, 1_000 + 10 * 60_000)).toBe(true)
    expect(ageWords(3 * 3_600_000, Date.now())).toBe('3h ago')
    expect(ageWords(30 * 3_600_000, Date.now())).toBe('yesterday')
  })

  it('pages the rows held, then reads the next ones past them', () => {
    let s = run(card(capped(200, 1_284)), { type: 'rows.toggle' })
    s = run(s, { type: 'page', page: 1 })
    expect(s.page).toBe(1)
    expect(run(s, { type: 'page', page: -1 })).toBe(s)
    s = run(s, { type: 'page', page: 19 }, { type: 'page', page: 20 })
    expect(s.page).toBe(19)
    expect(s.fetch).toMatchObject({ status: 'paging', page: 20, offset: 200 })
    // Back while it reads: the read is dropped.
    expect(run(s, { type: 'page', page: 18 })).toMatchObject({
      page: 18,
      fetch: { status: 'idle' }
    })
    const id = (s.fetch as { id: number }).id
    s = run(s, { type: 'fetch.done', id, rows: many(200, 200) })
    expect(s.page).toBe(20)
    expect(heldRows(s)).toHaveLength(400)
    expect(heldRows(s)[200]![0]).toBe('r200')
    expect(PAGE_ROWS).toBe(10)
  })

  it('sorts a whole result in the view, and a partial one in D1, keeping the page', () => {
    // As in the dashboard's Studio: sorting keeps your place, the same page in the new order.
    let whole = run(card(rows(many(47))), { type: 'page', page: 3 }, { type: 'sort', column: 1 })
    expect(whole.page).toBe(3)
    whole = run(whole, { type: 'sort', column: 1 }, { type: 'page', page: 0 })
    expect(heldRows(whole)[0]![1]).toBe(46)

    let part = run(card(capped(200, 1_284)), { type: 'page', page: 2 }, { type: 'sort', column: 1 })
    expect(part.fetch).toMatchObject({
      status: 'sorting',
      sort: { column: 1, dir: 'asc' },
      page: 2,
      offset: 0
    })
    // A page asked while D1 sorts is the page the sort lands on: same block, same read.
    part = run(part, { type: 'page', page: 3 })
    expect(part.fetch).toMatchObject({ status: 'sorting', page: 3, offset: 0 })
    const id = (part.fetch as { id: number }).id
    part = run(part, { type: 'fetch.done', id, rows: many(200, 5) })
    expect(part).toMatchObject({
      page: 3,
      sort: { column: 1, dir: 'asc' },
      fetch: { status: 'idle' }
    })
    expect(heldRows(part)[0]![0]).toBe('r5')
  })

  it('reads the block a page asked during a D1 sort is in, in the new order; the old reply is ignored', () => {
    let s = run(card(capped(200, 1_284)), { type: 'sort', column: 1 })
    const first = (s.fetch as { id: number }).id
    // Row 501 is in the third block of 200.
    s = run(s, { type: 'page', page: 50 })
    expect(s.fetch).toMatchObject({ status: 'sorting', page: 50, offset: 400 })
    expect(run(s, { type: 'fetch.done', id: first, rows: many(200, 0) })).toBe(s)
    const id = (s.fetch as { id: number }).id
    s = run(s, { type: 'fetch.done', id, rows: many(200, 400) })
    expect(s).toMatchObject({
      page: 50,
      sort: { column: 1, dir: 'asc' },
      fetch: { status: 'idle' }
    })
    expect(pageRows(s, 50)[0]![0]).toBe('r500')
    expect(heldIsContiguous(s)).toBe(false)
  })

  it('a second header click while D1 sorts goes on from the order on its way', () => {
    let s = run(card(capped(200, 1_284)), { type: 'sort', column: 1 }, { type: 'sort', column: 1 })
    expect(s.fetch).toMatchObject({ status: 'sorting', sort: { column: 1, dir: 'desc' } })
  })

  it('wraps a read to slice and sort it in D1, and refuses what it can’t wrap', () => {
    expect(
      sliceSql('SELECT * FROM t;', { sort: { column: 1, dir: 'desc' }, limit: 200, offset: 400 })
    ).toBe('SELECT * FROM (\nSELECT * FROM t\n) ORDER BY 2 DESC NULLS LAST LIMIT 200 OFFSET 400')
    expect(sliceSql('PRAGMA table_list', { sort: null, limit: 200, offset: 0 })).toBeUndefined()
    // Copy all reads past the held rows only for what it can wrap; a PRAGMA or EXPLAIN copies the rows held (#444).
    expect(canReadMore('SELECT * FROM t')).toBe(true)
    expect(canReadMore('PRAGMA table_list')).toBe(false)
    expect(canReadMore('EXPLAIN SELECT * FROM t')).toBe(false)
    // A comment after the final `;` doesn't stop the query being wrapped.
    expect(sliceSql('SELECT * FROM events; -- recent', { sort: null, limit: 200, offset: 0 })).toBe(
      'SELECT * FROM (\nSELECT * FROM events\n) LIMIT 200 OFFSET 0'
    )
  })
})

describe('copy machine', () => {
  it('clears only the feedback its timer was set for', () => {
    let s = copyReducer({ status: 'idle' }, { type: 'copied', format: 'csv', at: 1 })
    s = copyReducer(s, { type: 'copied', format: 'json', at: 2 })
    expect(copyReducer(s, { type: 'reset', at: 1 })).toBe(s)
    expect(copyReducer(s, { type: 'reset', at: 2 })).toEqual({ status: 'idle' })
  })
})

describe('copy formats', () => {
  const cols = ['name', 'n']
  const r = [
    ['a|b', 1],
    ['say "hi"', null]
  ]
  it('writes Markdown with numeric columns right-aligned', () => {
    expect(serializeRows('markdown', cols, r)).toBe(
      '| name | n |\n| --- | ---: |\n| a\\|b | 1 |\n| say "hi" | NULL |'
    )
  })
  it('writes CSV and JSON', () => {
    expect(serializeRows('csv', cols, r)).toBe('name,n\na|b,1\n"say ""hi""",')
    expect(JSON.parse(serializeRows('json', cols, r))).toEqual([
      { name: 'a|b', n: 1 },
      { name: 'say "hi"', n: null }
    ])
  })
})

describe('foldSql', () => {
  it('keeps a short query on one line and folds a long one a clause per line', () => {
    expect(foldSql('SELECT 1', 70)).toEqual({ lines: [[{ text: 'SELECT 1' }]], flow: false })
    const long = `SELECT a, b, c, d, e FROM t JOIN u ON u.id = t.u WHERE t.x > 1 GROUP BY a ORDER BY b DESC LIMIT 10`
    const folded = foldSql(long, 40)
    expect(folded.lines.length).toBeGreaterThan(2)
    expect(folded.lines.flat().some((tok) => 'fold' in tok)).toBe(true)
  })
  it('keeps room on the last line for the tray action, folding the last clause at its AND', () => {
    const sql = "SELECT a FROM t WHERE x >= '2026-10-01' AND x < '2026-11-01' AND status = 'open'"
    const folded = foldSql(sql, 50, 9, 'any')
    const last = folded.lines.at(-1)!
    expect(last).toEqual([{ text: "AND status = 'open'" }])
    expect(folded.cont).toEqual([folded.lines.length - 1])
    expect(folded.over).toBeUndefined()
  })
  it('says when nothing can make room, so the action takes its own line', () => {
    expect(foldSql('SELECT a FROM t ORDER BY a_long_column_name DESC', 30, 12, 'any').over).toBe(
      true
    )
  })
})

describe('wrapOnlyAtClauses', () => {
  it('lets a line wrap at clauses and commas, never inside a predicate or a function call', () => {
    const [tok] = wrapOnlyAtClauses([
      { text: "SELECT ROUND(AVG(x), 3) AS r, y WHERE a.status = 'no show' AND b > 1" }
    ])
    // Only ordinary spaces may wrap; every other space is a no-break space.
    const lines = (tok as { text: string }).text.split(' ')
    expect(lines).toEqual([
      'SELECT\u00a0ROUND(AVG(x),\u00a03)\u00a0AS\u00a0r,',
      'y',
      "WHERE\u00a0a.status\u00a0=\u00a0'no\u00a0show'",
      'AND\u00a0b\u00a0>\u00a01'
    ])
  })
})

describe('draft verdicts', () => {
  it('reads, empty', () => {
    expect(verdictOf('SELECT 1')).toEqual({ kind: 'read' })
    expect(verdictOf('  ')).toEqual({ kind: 'empty' })
  })

  it('marks text after the ; and offers to remove it', () => {
    const sql = 'SELECT * FROM t; thanks'
    const v = verdictOf(sql)
    expect(v).toMatchObject({ kind: 'tail', keep: 'SELECT * FROM t;' })
    expect(sql.slice(...markOf(v)!)).toBe('thanks')
    expect(fixOf(v, sql)).toEqual({ label: 'Remove it', sql: 'SELECT * FROM t;' })
    expect(reasonOf(v)).toMatch(/one statement/)
  })

  it('counts several statements and keeps the first', () => {
    const sql = 'SELECT 1; SELECT 2'
    const v = verdictOf(sql)
    expect(v).toMatchObject({ kind: 'multiple', count: 2 })
    expect(fixOf(v, sql)).toEqual({ label: 'Keep the first', sql: 'SELECT 1;' })
    expect(reasonOf(v)).toBe('Two statements. Run takes one at a time.')
  })

  it('skips leading semicolons when counting and keeping the first statement', () => {
    const sql = '; SELECT 1; SELECT 2'
    const v = verdictOf(sql)
    expect(v).toMatchObject({ kind: 'multiple', count: 2 })
    expect(sql.slice(...markOf(v)!)).toBe('SELECT 2')
    expect(fixOf(v, sql)).toEqual({ label: 'Keep the first', sql: '; SELECT 1;' })

    const tailSql = ' ; ; SELECT 1; not sql'
    const tailV = verdictOf(tailSql)
    expect(tailV).toMatchObject({ kind: 'tail', keep: ' ; ; SELECT 1;' })
    expect(tailSql.slice(...markOf(tailV)!)).toBe('not sql')
    expect(fixOf(tailV, tailSql)).toEqual({ label: 'Remove it', sql: ' ; ; SELECT 1;' })
  })

  it('suggests the statement a typo meant', () => {
    const sql = 'SELCT * FROM t'
    const v = verdictOf(sql)
    expect(v).toMatchObject({ kind: 'typo', word: 'SELCT', suggest: 'SELECT' })
    expect(fixOf(v, sql)?.sql).toBe('SELECT * FROM t')
  })

  it('hands a write to the chat, with no fix and no mark', () => {
    const v = verdictOf('DELETE FROM t WHERE id = 1')
    expect(v).toMatchObject({ kind: 'write', keyword: 'DELETE' })
    expect(fixOf(v, '')).toBeUndefined()
    expect(markOf(v)).toBeUndefined()
  })

  it('calls every write the gate refuses a write, never a typo', () => {
    for (const keyword of [...WRITE_KEYWORDS, 'END']) {
      const sql = keyword === 'END' ? 'END TRANSACTION' : `${keyword} x`
      expect(verdictOf(sql), sql).toMatchObject({ kind: 'write' })
    }
  })

  it('finds the close name and skips an exact one', () => {
    expect(closest('start_at', ['starts_at', 'ends_at'])).toBe('starts_at')
    expect(closest('starts_at', ['starts_at'])).toBeUndefined()
    expect(closest('zzz', ['starts_at'])).toBeUndefined()
  })

  it('finds the tables a query reads and their aliases', () => {
    expect(
      tablesIn('SELECT a.x FROM appointments a JOIN clients AS c ON c.id = a.c WHERE 1', [
        'appointments',
        'clients'
      ])
    ).toEqual([
      { table: 'appointments', alias: 'a' },
      { table: 'clients', alias: 'c' }
    ])
  })

  it('doesn’t take a join keyword for an alias', () => {
    expect(tablesIn('SELECT a.x FROM a RIGHT JOIN b ON b.id = a.b', ['a', 'b'])).toEqual([
      { table: 'a' },
      { table: 'b' }
    ])
    expect(tablesIn('SELECT * FROM a FULL OUTER JOIN b USING (id)', ['a', 'b'])).toEqual([
      { table: 'a' },
      { table: 'b' }
    ])
  })
})

describe('sends, refused reads and LIMIT paging', () => {
  const edit = (draft: string, outcome = rows([['a', 1]])) =>
    run(initialCard(query(outcome), true), { type: 'pane.toggle' }, { type: 'draft.change', draft })

  it('stops waiting for an unconfirmed send, and still takes a late answer', () => {
    let s = run(edit('DELETE FROM t'), { type: 'submit' })
    s = run(s, { type: 'send.timeout', id: 1 })
    expect(s.run).toEqual({ status: 'unconfirmed', id: 1, sql: 'DELETE FROM t' })
    expect(run(s, { type: 'send.done', id: 1 }).run).toEqual({
      status: 'sent',
      sql: 'DELETE FROM t'
    })
    expect(run(s, { type: 'send.error', id: 1, error: 'no' }).run).toEqual({
      status: 'refused',
      sql: 'DELETE FROM t'
    })
    // A timeout for a send that already landed changes nothing.
    const sent = run(s, { type: 'send.done', id: 1 })
    expect(run(sent, { type: 'send.timeout', id: 1 })).toBe(sent)
  })

  it('keeps the agent’s rows, dimmed, under a read D1 refused', () => {
    let s = run(edit('SELECT nope FROM t'), { type: 'rows.toggle' }, { type: 'submit' })
    s = run(s, {
      type: 'run.done',
      id: 1,
      outcome: { status: 'failed', error: 'no such column: nope', token: 'nope' },
      at: 1,
      sentAt: 1
    })
    expect(s.pane).toBe('full')
    expect(s.rows).toBe('open')
    expect(keptOutcome(s)).toBe(s.query.outcome)
  })

  it('runs only reads through run.sql', () => {
    const s = edit('SELECT 1')
    expect(run(s, { type: 'run.sql', sql: 'DROP TABLE t' })).toBe(s)
    expect(run(s, { type: 'run.sql', sql: 'SELECT 2' }).run).toEqual({
      status: 'running',
      id: 1,
      sql: 'SELECT 2'
    })
  })
})

describe('console paging', () => {
  const capped = (total: number): D1Outcome => ({
    status: 'rows',
    columns: ['name', 'n'],
    rows: Array.from({ length: 200 }, (_, i) => [`r${i}`, i]),
    rowCount: total,
    meta: { durationMs: 1, rowsRead: 1, rowsWritten: 0 }
  })

  it('pages 100 rows at a time and reads the block a jump lands in', () => {
    let s: CardState = {
      ...initialCard({ ...query(capped(1_284)), sql: 'SELECT name, n FROM t' }, true),
      rows: 'open',
      pageSize: CONSOLE_PAGE_ROWS
    }
    expect(pageCount(s)).toBe(13)
    expect(pageRows(s, 1)[0]![0]).toBe('r100')
    s = run(s, { type: 'page', page: 10 })
    expect(s.fetch).toMatchObject({ status: 'paging', page: 10, offset: 1_000 })
    const id = (s.fetch as { id: number }).id
    s = run(s, {
      type: 'fetch.done',
      id,
      rows: Array.from({ length: 200 }, (_, i) => [`r${1_000 + i}`, 1_000 + i])
    })
    expect(s.page).toBe(10)
    expect(pageRows(s, 10)[0]![0]).toBe('r1000')
    // A hole between the first block and the one read: what is held is no longer "the first N".
    expect(heldIsContiguous(s)).toBe(false)
  })
})

describe('the inline card', () => {
  // Mono at 7 px: a column is max(name, widest value) characters, plus 16 px of padding.
  const cells = [
    { name: 7, cell: 20 }, // partner: 156 px, 100 as the flex column
    { name: 8, cell: 8 }, // location: 72 px
    { name: 6, cell: 3 }, // booked: 58 px
    { name: 8, cell: 2 } // no_shows: 72 px
  ]

  it('shows the columns that fit, the text column giving way first', () => {
    expect(fitColumns(cells, 7, 34 + 156 + 72 + 58 + 72, 34, 5, -1)).toBe(4)
    expect(fitColumns(cells, 7, 34 + 100 + 72 + 58, 34, 5, 0)).toBe(3)
    expect(fitColumns(cells, 7, 34 + 156 + 72 + 58, 34, 5, -1)).toBe(3)
  })

  it('keeps at most max columns, and always one', () => {
    expect(fitColumns(cells, 7, 10_000, 34, 2)).toBe(2)
    expect(fitColumns(cells, 7, 10, 34, 5)).toBe(1)
    expect(fitColumns([], 7, 500, 34, 5)).toBe(0)
  })
})

describe('the console’s schema read', () => {
  it('reads one row per table, so 200 rows are 200 tables, and counts the tables past those', async () => {
    // Arrange
    const { SCHEMA_SQL, schemaOf } = await import('../src/d1-studio/app/schema')
    const rows = [
      ['a', '[["x","",0]]'],
      ['b', '[["z","INT",0],["id","TEXT",1]]']
    ]

    // Act
    const schema = schemaOf({ rows, rowCount: 212 })

    // Assert
    expect(classifyStatement(SCHEMA_SQL)).toEqual({ kind: 'read' })
    // The same tables and views as TABLES_SQL, which colours names: not SQLite's own or D1's (#444).
    expect(SCHEMA_SQL).toContain("m.type IN ('table', 'view')")
    expect(SCHEMA_SQL).toContain(String.raw`m.name NOT LIKE 'sqlite\_%' ESCAPE '\'`)
    expect(SCHEMA_SQL).toContain(String.raw`m.name NOT LIKE '\_cf\_%' ESCAPE '\'`)
    expect(schema.tables).toEqual([
      { name: 'a', cols: [{ name: 'x', type: '', pk: false }] },
      {
        name: 'b',
        cols: [
          { name: 'z', type: 'INT', pk: false },
          { name: 'id', type: 'TEXT', pk: true }
        ]
      }
    ])
    expect(schema.more).toBe(210)
  })
})

describe('runRead', () => {
  const database = { accountId: 'a', id: 'd', name: 'bench' }
  const answer = (r: object) =>
    ({ callServerTool: () => Promise.resolve(r) }) as unknown as Parameters<typeof runRead>[0]
  const d1Rows = {
    success: true,
    errors: [],
    result: [
      { results: { columns: ['id'], rows: [[1], [2]] }, meta: { duration: 1 }, success: true }
    ]
  }

  it('reads D1’s body from structuredContent when the host passes no text (ChatGPT)', async () => {
    const o = await runRead(
      answer({ content: [], structuredContent: d1Rows }),
      database,
      'SELECT id FROM runs'
    )
    expect(o.status === 'rows' && o.rows).toEqual([[1], [2]])
  })

  describe('a server from before #470, which sends the body only as text (a view newer than its server, C-18)', () => {
    it('reads the rows from the text', async () => {
      const o = await runRead(
        answer({ content: [{ type: 'text', text: JSON.stringify(d1Rows) }] }),
        database,
        'SELECT id FROM runs'
      )
      expect(o.status === 'rows' && o.rows).toEqual([[1], [2]])
    })

    it('reads a SQL error from the text', async () => {
      const body = {
        success: false,
        errors: [{ code: 7500, message: 'no such column: nope: SQLITE_ERROR' }],
        result: []
      }
      const text = `Cloudflare API error: POST /accounts/a/d1/database/d/raw returned HTTP 400.\n\n${JSON.stringify(body)}`
      const o = await runRead(
        answer({ isError: true, content: [{ type: 'text', text }] }),
        database,
        'SELECT nope FROM runs'
      )
      expect(o.status === 'failed' && o.error).toBe('no such column: nope')
    })
  })

  it('reads the JSON block when the text has words around it', async () => {
    const text = `Here is the result:\n${JSON.stringify(d1Rows)}\n\nRate limit: 1199 left.`
    const o = await runRead(
      answer({ content: [{ type: 'text', text }] }),
      database,
      'SELECT id FROM runs'
    )
    expect(o.status === 'rows' && o.rows).toEqual([[1], [2]])
  })

  it('reads a SQL error from structuredContent when the host passes no text (ChatGPT)', async () => {
    const o = await runRead(
      answer({
        isError: true,
        content: [],
        structuredContent: {
          status: 400,
          body: {
            success: false,
            errors: [{ code: 7500, message: 'no such table: nope: SQLITE_ERROR' }],
            result: []
          }
        }
      }),
      database,
      'SELECT * FROM nope'
    )
    expect(o.status === 'failed' && o.error).toBe('no such table: nope')
  })

  describe('a host that rejects the call for an error result (ChatGPT, C-02)', () => {
    const d1Error = {
      success: false,
      errors: [{ code: 7500, message: 'no such column: nope: SQLITE_ERROR' }],
      result: []
    }
    const toolText = `Cloudflare API error: POST /accounts/a/d1/database/d/raw returned HTTP 400.\n\n${JSON.stringify(d1Error)}`
    const rejecting = (error: unknown) =>
      ({ callServerTool: () => Promise.reject(error) }) as unknown as Parameters<typeof runRead>[0]
    /** The SDK's McpError: message and the JSON-RPC error's data. */
    const mcpError = (message: string, data?: unknown) =>
      Object.assign(new Error(`MCP error -32603: ${message}`), { code: -32603, data })

    it.each([
      [
        'the server’s { status, body } as data',
        mcpError('Tool call failed', { status: 400, body: d1Error })
      ],
      [
        'the result as data',
        mcpError('Tool call failed', {
          isError: true,
          content: [],
          structuredContent: { status: 400, body: d1Error }
        })
      ],
      [
        'the result nested in data',
        mcpError('Tool call failed', {
          result: { isError: true, content: [{ type: 'text', text: toolText }] }
        })
      ],
      ['the result’s text as the message', mcpError(toolText)]
    ])('reads D1’s error from %s', async (_, error) => {
      const o = await runRead(rejecting(error), database, 'SELECT nope FROM runs')
      expect(o.status === 'failed' && o.error).toBe('no such column: nope')
    })

    it('still says the host failed when the rejection carries no answer', async () => {
      await expect(
        runRead(rejecting(mcpError('Internal error')), database, 'SELECT 1')
      ).rejects.toThrow(HOST_FAILED)
    })
  })

  it('says plainly when neither carries D1’s body', async () => {
    await expect(
      runRead(answer({ content: [{ type: 'text', text: 'done' }] }), database, 'SELECT 1')
    ).rejects.toThrow('D1 returned an unexpected response.')
  })

  it('says the server’s 1 MB App cap in D1’s terms: what to change in the query', async () => {
    // Arrange
    const app = {
      callServerTool: () =>
        Promise.resolve({
          isError: true,
          content: [
            { type: 'text', text: 'The response was larger than 1 MB, the most an App reads.' }
          ]
        })
    } as unknown as Parameters<typeof runRead>[0]
    const database = { accountId: 'a', id: 'd', name: 'bench' }

    // Act
    const read = runRead(app, database, 'SELECT * FROM events')

    // Assert
    await expect(read).resolves.toEqual({
      status: 'failed',
      error: 'D1 answered more than 1 MB. Add a LIMIT or select fewer columns.'
    })
  })

  describe('an error result without the server’s structuredContent and its text (ChatGPT, C-21)', () => {
    const d1Error = {
      success: false,
      errors: [{ code: 7500, message: 'no such column: nope: SQLITE_ERROR' }],
      result: []
    }
    const serverText = `Cloudflare API error: POST /accounts/a/d1/database/d/raw returned HTTP 400.\n\n${JSON.stringify(d1Error)}`
    const failed = (r: object) =>
      runRead(answer({ isError: true, ...r }), database, 'SELECT nope FROM runs')

    it.each([
      ['the server’s text, structuredContent dropped', [{ type: 'text', text: serverText }]],
      [
        'the dropped structuredContent as JSON text',
        [{ type: 'text', text: JSON.stringify({ status: 400, body: d1Error }) }]
      ],
      ['D1’s envelope as the text', [{ type: 'text', text: JSON.stringify(d1Error) }]],
      [
        'the whole result as JSON text',
        [
          {
            type: 'text',
            text: JSON.stringify({ isError: true, content: [{ type: 'text', text: serverText }] })
          }
        ]
      ],
      [
        'a host’s words around the body',
        [{ type: 'text', text: `Error calling tool d1_raw: ${JSON.stringify(d1Error)}` }]
      ]
    ])('reads D1’s reason from %s', async (_, content) => {
      // Act
      const o = await failed({ content })

      // Assert
      expect(o).toMatchObject({ status: 'failed', error: 'no such column: nope' })
    })

    it('reads D1’s reason from structuredContent nested a level down', async () => {
      // Act
      const o = await failed({
        content: [],
        structuredContent: { result: { status: 400, body: d1Error } }
      })

      // Assert
      expect(o).toMatchObject({ status: 'failed', error: 'no such column: nope' })
    })

    it.each([
      ['no text', [], 'The query failed.'],
      ['empty text', [{ type: 'text', text: '' }], 'The query failed.'],
      [
        'JSON that isn’t D1’s',
        [{ type: 'text', text: '{"error":"tool_error"}' }],
        'The query failed.'
      ],
      [
        'JSON, then a sentence',
        [{ type: 'text', text: '{"x":1}\n\nThe database is busy.' }],
        'The database is busy.'
      ]
    ])('is still a failed run, not a throw, with %s', async (_, content, error) => {
      // Act
      const o = await failed({ content })

      // Assert
      expect(o).toEqual({ status: 'failed', error })
    })

    it('makes the console’s Run a failed run, through the EXPLAIN fallback too', async () => {
      // Arrange
      const app = answer({ isError: true, content: [{ type: 'text', text: '' }] })

      // Act
      const o = await runViewRead(app, database, 'SELECT nope FROM runs')

      // Assert
      expect(o).toEqual({ status: 'failed', error: 'The query failed.' })
    })

    it('reads the server’s answer to a SQL error, a result with D1’s envelope, as a failed run (C-21b)', async () => {
      // Arrange: the server answers D1's 400 for a view as a result, which ChatGPT passes on, structuredContent only.
      const app = answer({ content: [], structuredContent: { ...d1Error, result: null } })

      // Act
      const read = await runRead(app, database, 'SELECT nope FROM runs')
      const viewRead = await runViewRead(app, database, 'SELECT nope FROM runs')

      // Assert
      expect(read).toMatchObject({ status: 'failed', error: 'no such column: nope' })
      expect(viewRead).toMatchObject({ status: 'failed', error: 'no such column: nope' })
    })

    it('keeps a refusal as Cloudflare’s refusal, not D1’s envelope', async () => {
      // Arrange
      const text = `Cloudflare API error: POST /accounts/a/d1/database/d/raw returned HTTP 403.\n\n${JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] })}`

      // Act
      const o = await failed({ content: [{ type: 'text', text }] })

      // Assert
      expect(o).toEqual({
        status: 'failed',
        error: 'Authentication error. This sign-in isn’t allowed to do that.'
      })
    })
  })
})

describe('runViewRead', () => {
  const database = { accountId: 'a', id: 'd', name: 'bench' }
  /** A host whose d1_raw answers by SQL, recording what the view sent. */
  const host = (answer: (sql: string) => { columns: string[]; rows: unknown[][] } | string) => {
    const sent: string[] = []
    const app = {
      callServerTool: ({ arguments: args }: { arguments: { body: { sql: string } } }) => {
        sent.push(args.body.sql)
        const a = answer(args.body.sql)
        return Promise.resolve(
          typeof a === 'string'
            ? {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `Cloudflare API error: POST /raw returned HTTP 400.\n\n${JSON.stringify({ success: false, errors: [{ code: 7500, message: a }], result: [] })}`
                  }
                ]
              }
            : {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      success: true,
                      errors: [],
                      result: [{ results: a, meta: { duration: 1 }, success: true }]
                    })
                  }
                ]
              }
        )
      }
    } as unknown as Parameters<typeof runViewRead>[0]
    return { app, sent }
  }

  it('reads at most MAX_ROWS + 1 rows of a query, and counts the rest for the band (#444)', async () => {
    // Arrange: a join with a repeated name, 1,284 rows in D1.
    const { app, sent } = host((sql) =>
      sql.startsWith('SELECT count(*)')
        ? { columns: ['count(*)'], rows: [[1284]] }
        : { columns: ['id', 'id:1'], rows: Array.from({ length: 201 }, (_, i) => [i, i]) }
    )

    // Act
    const o = await runViewRead(app, database, 'SELECT a.id, b.id FROM a JOIN b USING (k);')

    // Assert
    expect(sent).toEqual([
      'SELECT * FROM (\nSELECT a.id, b.id FROM a JOIN b USING (k)\n) LIMIT 201 OFFSET 0',
      'SELECT count(*) FROM (\nSELECT a.id, b.id FROM a JOIN b USING (k)\n)'
    ])
    expect(o.status === 'rows' && [o.columns, o.rows.length, o.rowCount]).toEqual([
      ['id', 'id'],
      200,
      1284
    ])
  })

  it('reads a short result once, with no count', async () => {
    const { app, sent } = host(() => ({ columns: ['n'], rows: [[1], [2]] }))
    const o = await runViewRead(app, database, 'SELECT n FROM t')
    expect(sent).toHaveLength(1)
    expect(o.status === 'rows' && o.rowCount).toBe(2)
  })

  it('sends a PRAGMA as typed: a subquery can’t hold it', async () => {
    const { app, sent } = host(() => ({ columns: ['cid'], rows: [[0]] }))
    await runViewRead(app, database, 'PRAGMA table_info(t)')
    expect(sent).toEqual(['PRAGMA table_info(t)'])
  })

  it('asks D1 for its error about the SQL as typed with EXPLAIN, which runs none of it (bounded in both modes)', async () => {
    // Arrange
    const { app, sent } = host((sql) =>
      sql.startsWith('SELECT * FROM (')
        ? 'near ")": syntax error at offset 40'
        : 'no such column: nope at offset 33'
    )

    // Act
    const o = await runViewRead(app, database, '  SELECT * FROM runs WHERE nope = 1')

    // Assert: the offset is in the SQL typed, leading spaces included (25 + 2).
    expect(sent[1]).toBe('EXPLAIN SELECT * FROM runs WHERE nope = 1')
    expect(o.status === 'failed' && o.error).toBe('no such column: nope at offset 27')
  })

  it('keeps the wrapped read’s error when the SQL compiles: it failed while running', async () => {
    const { app } = host((sql) =>
      sql.startsWith('EXPLAIN') ? { columns: ['addr'], rows: [[0]] } : 'malformed JSON at offset 30'
    )
    const o = await runViewRead(app, database, 'SELECT json(body) FROM notes')
    expect(o.status === 'failed' && o.error).toBe('malformed JSON at offset 14')
  })
})

describe('unwrappedColumns', () => {
  it('takes off the :N SQLite gives a repeated name inside a subquery, case-insensitively', () => {
    expect(unwrappedColumns(['id', 'id:1', 'id:2', 'x', 'X:1', 'ratio:3'])).toEqual([
      'id',
      'id',
      'id',
      'x',
      'X',
      'ratio:3'
    ])
  })
})
