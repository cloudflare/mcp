/**
 * The rows on screen as text, for the copy trio. Raw values, as the table
 * shows them: Markdown right-aligns a column whose values are all numbers.
 * Pure, so tests import it.
 */
import type { D1Cell } from '../contract'
import { PAGE_ROWS } from './machines'
import type { CopyFormat } from './machines'

export const FORMAT_LABEL: Record<CopyFormat, string> = {
  markdown: 'Markdown',
  csv: 'CSV',
  json: 'JSON'
}

const text = (v: D1Cell) => (v === null ? 'NULL' : String(v))

/** One CSV field, quoted when it holds a quote, comma or line break. */
function csvField(v: D1Cell | string): string {
  const s = v === null ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** One Markdown table cell: pipes escaped, line breaks as spaces. */
const markdownCell = (s: string) => s.replaceAll('|', String.raw`\|`).replaceAll(/\r?\n/g, ' ')

export function serializeRows(
  format: CopyFormat,
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<D1Cell>>
): string {
  if (format === 'json') {
    return JSON.stringify(
      rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i] ?? null]))),
      null,
      2
    )
  }
  if (format === 'csv') {
    return [
      columns.map(csvField).join(','),
      ...rows.map((row) => columns.map((_, i) => csvField(row[i] ?? null)).join(','))
    ].join('\n')
  }
  const numeric = columns.map(
    (_, i) => rows.length > 0 && rows.every((r) => r[i] === null || typeof r[i] === 'number')
  )
  return [
    `| ${columns.map(markdownCell).join(' | ')} |`,
    `| ${numeric.map((n) => (n ? '---:' : '---')).join(' | ')} |`,
    ...rows.map(
      (row) => `| ${columns.map((_, i) => markdownCell(text(row[i] ?? null))).join(' | ')} |`
    )
  ].join('\n')
}

const nf = new Intl.NumberFormat()
/** A count, grouped in the host's locale. */
export const count = (n: number) => nf.format(n)

/** A duration in the receipt's words: `0.5 ms`, `1.25 s`. */
export function duration(ms: number): string {
  return ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(2)} s`
}

/** The SQLite type a column's first non-NULL value has, for the header's tooltip. */
export function columnType(rows: ReadonlyArray<ReadonlyArray<D1Cell>>, column: number): string {
  const v = rows.find((r) => r[column] !== null && r[column] !== undefined)?.[column]
  if (v === undefined || v === null) {
    return 'NULL'
  }
  if (typeof v === 'number') {
    return Number.isInteger(v) ? 'INTEGER' : 'REAL'
  }
  if (typeof v === 'boolean') {
    return 'INTEGER'
  }
  return 'TEXT'
}

/**
 * The inline table's column that gives way to an ellipsis: the first text column (a name, a title), never a
 * number. -1 when there is none, and the table ends in an empty column that takes the rest of the width instead.
 */
export function flexColumn(columns: number, rows: ReadonlyArray<ReadonlyArray<D1Cell>>): number {
  return Array.from({ length: columns }, (_, i) => i).findIndex(
    (i) => columnType(rows, i) === 'TEXT'
  )
}

/**
 * How many of a result's columns the inline table shows in `width` px: from
 * the left, at most `max`, while they fit beside the gutter. A column is as
 * wide as its name or its widest value (in mono characters of `ch` px, as
 * the table sets them); the `flex` column (-1 for none) gives way to an
 * ellipsis, down to 12 characters. At least one column always shows.
 */
export function fitColumns(
  cells: ReadonlyArray<{ readonly name: number; readonly cell: number }>,
  ch: number,
  width: number,
  gutter: number,
  max: number,
  flex = 0
): number {
  if (!cells.length) {
    return 0
  }
  const px = (i: number) => {
    const w = Math.max(cells[i].name * ch + 16, cells[i].cell * ch + 16)
    return i === flex ? Math.min(w, 12 * ch + 16) : w
  }
  let used = gutter + px(0)
  let k = 1
  while (k < Math.min(max, cells.length) && used + px(k) <= width) {
    used += px(k++)
  }
  return k
}

/** An empty result's line under the SQL: how many rows D1 looked at, when it looked at any ("read 0" says nothing). */
export function noRowsLine(rowsRead: number | null | undefined): string {
  return typeof rowsRead === 'number' && rowsRead > 0
    ? `No rows matched (${count(rowsRead)} read).`
    : 'No rows matched.'
}

/** ChatGPT's smallest frame: a folded card shorter than this opens on its rows instead (H1-14). */
export const SHORT_CARD_PX = 200

/**
 * How the inline card's rows start: `all` for a result of at most PAGE_ROWS rows, whatever the SQL's length;
 * `peek` for a longer one whose folded card (`folded` px) would be under SHORT_CARD_PX; else `folded`.
 */
export function arrivalRows(rows: number, folded: number): 'all' | 'peek' | 'folded' {
  if (rows > 0 && rows <= PAGE_ROWS) {
    return 'all'
  }
  return rows > 0 && folded > 0 && folded < SHORT_CARD_PX ? 'peek' : 'folded'
}

/**
 * Whether folding the inline card shows its first rows instead (C-01): in a host whose frame is never shorter than
 * `leastFrame` px (ChatGPT's 200), when the card folded to `folded` px would leave a blank band under its SQL, and
 * the open page of `page` rows has enough to leave some behind "Show … more rows". Elsewhere a card folds to its SQL.
 */
export function foldsToPeek(folded: number, leastFrame: number, page: number): boolean {
  return leastFrame > 0 && folded > 0 && folded < Math.max(leastFrame, SHORT_CARD_PX) && page >= 3
}

/** The card opened on its first rows only, to clear SHORT_CARD_PX: how many, for which read, measured yet. */
export type Peek = { readonly shown: unknown; readonly rows: number; readonly settled: boolean }

/**
 * The next measure of a short card opened on its first rows: settled once the card is `height` px and that clears
 * SHORT_CARD_PX, one row more while it doesn't, and no peek (the whole first page) when the button would hide
 * fewer than two of the `page` rows: "Show 1 more row" is as tall as the row it hides.
 */
export function nextPeek(peek: Peek, page: number, height: number): Peek | undefined {
  if (peek.settled) {
    return peek
  }
  if (page - peek.rows < 2) {
    return undefined
  }
  return height >= SHORT_CARD_PX || height === 0
    ? { ...peek, settled: true }
    : { ...peek, rows: peek.rows + 1 }
}
