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
 * The most rows one alias returns: 30 days of 66 buckets. Three full aliases
 * stay under the reader's 1 MB cap (`MAX_READ_BYTES`), so a query asks for at
 * most three. Rows are days × buckets sorted by date, so a full alias has cut
 * the window's last days: its window is split and read again.
 */
export const ALIAS_LIMIT = 2000
/** Windows per query: three full aliases fit the reader's cap. */
const ALIASES_PER_QUERY = 3
/** Queries per history at most: enough for about 1,000 buckets (two-day windows), then the read fails. */
export const MAX_STORAGE_QUERIES = 16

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

const DAY_MS = 864e5
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10)

/** A window's two halves, or `null` for a single day. */
function halves(w: Window): [Window, Window] | null {
  const from = Date.parse(w.start)
  const days = Math.round((Date.parse(w.end) - from) / DAY_MS) + 1
  if (days < 2) {
    return null
  }
  const mid = from + (Math.ceil(days / 2) - 1) * DAY_MS
  return [
    { start: w.start, end: isoDay(mid) },
    { start: isoDay(mid + DAY_MS), end: w.end }
  ]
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
 * is the average billing counts. A window whose alias comes back full has
 * lost its last days, so it is split and read again; a day that still fills
 * one, or more queries than {@link MAX_STORAGE_QUERIES}, fails the read rather
 * than reading days as zero. A refused or failed read is the tool's error.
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
    const next: Array<Window> = []
    for (let at = 0; at < pending.length; at += ALIASES_PER_QUERY) {
      if (queries === MAX_STORAGE_QUERIES) {
        return { ok: false, text: TOO_MANY_BUCKETS }
      }
      queries += 1
      const batch = pending.slice(at, at + ALIASES_PER_QUERY)
      const read = await readWindows(accountId, batch, reader, signal)
      if (!read.ok) {
        return read
      }
      for (const [i, windowRows] of read.rows.entries()) {
        if (windowRows.length >= ALIAS_LIMIT) {
          const split = halves(batch[i])
          if (!split) {
            return { ok: false, text: TOO_MANY_BUCKETS }
          }
          next.push(...split)
          continue
        }
        for (const row of windowRows) {
          rows.push([
            row.dimensions.date,
            (row.max.payloadSize + row.max.metadataSize) / BILLING_MONTH_DAYS
          ])
        }
      }
    }
    pending = next
  }
  const days = fillDays(rows, all).map(([date, n]): Day => [date, Math.round(n)])
  return { ok: true, days, limitations: [] }
}
