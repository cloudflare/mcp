/**
 * R2 Standard storage by day, for the R2 storage billing alert: one GraphQL
 * query over the shared windows, summing every bucket's daily peak.
 */
import { z } from 'zod'
import { ApiReadError, isUnsupportedRead } from '../mcp-apps/api-read'
import type { ApiReader } from '../mcp-apps/api-read'
import type { HistoryOutcome } from '../threshold-alert/define'
import { fillDays, historyWindows } from '../threshold-alert/history'
import type { Window } from '../threshold-alert/history'
import type { Day } from '../threshold-alert/model'

/** R2 bills storage over a 30-day month: each day's peak counts for 1/30 of it. */
export const BILLING_MONTH_DAYS = 30

/**
 * The most rows one alias returns: 30 days of 66 buckets. Rows are days ×
 * buckets sorted by date, so a full alias has cut the window's last days:
 * the days before its last date are complete, and the rest of the window is
 * read again from that date.
 */
export const ALIAS_LIMIT = 2000
/**
 * Windows per query. A full alias of long bucket names is about 178 bytes a
 * row, so two (about 0.7 MB) stay under the reader's 1 MiB cap
 * (`MAX_READ_BYTES`) where three might not.
 */
const ALIASES_PER_QUERY = 2
/**
 * Queries per history at most, counting every round's: fewer than 1,000
 * buckets read (a full alias then still keeps two complete days, so about 15
 * rounds of two queries), and 1,000 or more fail the read, after the first
 * round once its pace shows the rest can't fit. A round's queries go out
 * together. Measured in tests/r2-storage-alert.test.ts.
 */
export const MAX_STORAGE_QUERIES = 48

/**
 * Each window's daily peak per bucket, as one alias per window. Standard
 * storage only: `r2_storage` is the Standard class; Infrequent Access bills apart.
 * The dataset has no sum across buckets, so rows are days × buckets.
 */
function dailyStorageQuery(windows: ReadonlyArray<Window>): string {
  const aliases = windows
    .map(
      (_, i) =>
        `      w${i}: r2StorageAdaptiveGroups(limit: ${ALIAS_LIMIT}, filter: { storageClass: "Standard", date_geq: $s${i}, date_leq: $e${i} }, orderBy: [date_ASC]) {
        max { payloadSize metadataSize }
        dimensions { date bucketName }
      }`
    )
    .join('\n')
  const params = windows.map((_, i) => `$s${i}: Date!, $e${i}: Date!`).join(', ')
  return `query R2StorageAlert($account: String!, ${params}) {
  viewer {
    accounts(filter: { accountTag: $account }) {
${aliases}
    }
  }
}`
}

const DailyRows = z.array(
  z.object({
    max: z.object({ payloadSize: z.number(), metadataSize: z.number() }),
    dimensions: z.object({ date: z.iso.date(), bucketName: z.string() })
  })
)
const DailyStorageData = z.object({
  viewer: z.object({
    accounts: z.array(z.record(z.string(), DailyRows)).max(1)
  })
})

/**
 * Yesterday's stored bytes from the history: a day's value is its peak ÷ 30,
 * so this undoes that.
 */
export const storedOn = (days: ReadonlyArray<Day>) => (days.at(-1)?.[1] ?? 0) * BILLING_MONTH_DAYS

/** The days `w` covers, both ends included. */
const daysIn = (w: Window) => (Date.parse(w.end) - Date.parse(w.start)) / 864e5 + 1

/** The rest of `w` from `date` on, or `null` when that is all of it (one day fills an alias). */
function fromDate(w: Window, date: string): Window | null {
  return date > w.start ? { start: date, end: w.end } : null
}

type WindowRows = z.output<typeof DailyRows>
type Read = { ok: true; rows: Array<WindowRows> } | Extract<HistoryOutcome, { ok: false }>

/** One query: each window's rows, in order. */
async function readWindows(
  accountId: string,
  windows: ReadonlyArray<Window>,
  reader: ApiReader,
  signal: AbortSignal
): Promise<Read> {
  let usage: z.output<typeof DailyStorageData>
  try {
    usage = await reader.graphql(
      dailyStorageQuery(windows),
      {
        account: accountId,
        ...Object.fromEntries(
          windows.flatMap((w, i) => [
            [`s${i}`, w.start],
            [`e${i}`, w.end]
          ])
        )
      },
      'account',
      DailyStorageData
    )
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    if (error instanceof ApiReadError) {
      return { ok: false, text: error.text, meta: error.result._meta }
    }
    if (isUnsupportedRead(error)) {
      return { ok: false, text: 'Cloudflare returned an unsupported analytics response.' }
    }
    throw error
  }
  const account = usage.viewer.accounts[0]
  if (!account) {
    return {
      ok: false,
      text: `No R2 analytics were returned for account ${accountId}. Check the account ID and that the connection can read its analytics.`
    }
  }
  // Every window must answer: a missing one would be filled with zeros as days without data.
  if (windows.some((_, i) => !Array.isArray(account[`w${i}`]))) {
    return { ok: false, text: 'Cloudflare returned an unsupported analytics response.' }
  }
  return { ok: true, rows: windows.map((_, i) => account[`w${i}`]) }
}

const TOO_MANY_BUCKETS =
  'This account has more R2 buckets than the storage history can be read for, so the chart would count too little storage. Set the alert in the Cloudflare dashboard instead.'

/**
 * The 89 complete days of R2 Standard storage before `today`. Each day is
 * the sum of every bucket's peak that day ÷ 30, in bytes, so a month's total
 * is the average billing counts. A window whose alias comes back full keeps
 * its complete days and is read again from its last date, so every query
 * moves the read on; a day that fills an alias alone, or more queries than
 * {@link MAX_STORAGE_QUERIES}, fails the read rather than reading days as zero. A refused or failed read is the tool's error.
 */
export async function readR2Storage(
  accountId: string,
  today: string,
  reader: ApiReader,
  signal: AbortSignal
): Promise<HistoryOutcome> {
  const all = historyWindows(today)
  const rows: Array<Day> = []
  let pending: ReadonlyArray<Window> = all
  let queries = 0
  while (pending.length) {
    const batches: Array<ReadonlyArray<Window>> = []
    for (let at = 0; at < pending.length; at += ALIASES_PER_QUERY) {
      batches.push(pending.slice(at, at + ALIASES_PER_QUERY))
    }
    if (queries + batches.length > MAX_STORAGE_QUERIES) {
      return { ok: false, text: TOO_MANY_BUCKETS }
    }
    queries += batches.length
    const reads = await Promise.all(
      batches.map((batch) => readWindows(accountId, batch, reader, signal))
    )
    const next: Array<Window> = []
    // Rounds still needed at this round's pace: the slowest re-read window's days ÷ the days it kept.
    let roundsLeft = 0
    for (const [b, read] of reads.entries()) {
      if (!read.ok) {
        return read
      }
      for (const [i, windowRows] of read.rows.entries()) {
        let kept = windowRows
        if (windowRows.length >= ALIAS_LIMIT) {
          // Every day before the last one in the rows is complete; read the rest from that day.
          const last = windowRows.at(-1)?.dimensions.date ?? ''
          const rest = fromDate(batches[b][i], last)
          if (!rest) {
            return { ok: false, text: TOO_MANY_BUCKETS }
          }
          next.push(rest)
          kept = windowRows.filter((row) => row.dimensions.date < last)
          const keptDays = new Set(kept.map((row) => row.dimensions.date)).size
          roundsLeft = Math.max(roundsLeft, Math.ceil(daysIn(rest) / Math.max(1, keptDays)))
        }
        for (const row of kept) {
          rows.push([
            row.dimensions.date,
            (row.max.payloadSize + row.max.metadataSize) / BILLING_MONTH_DAYS
          ])
        }
      }
    }
    // Fail now, not after the whole budget: 1,000 buckets keep one day per alias, and 30 days need 30 rounds.
    const perRound = Math.ceil(next.length / ALIASES_PER_QUERY)
    if (queries + roundsLeft * perRound > MAX_STORAGE_QUERIES) {
      return { ok: false, text: TOO_MANY_BUCKETS }
    }
    pending = next
  }
  const days = fillDays(rows, all).map(([date, n]): Day => [date, Math.round(n)])
  return { ok: true, days, limitations: [] }
}
