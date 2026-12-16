import type { App } from '@modelcontextprotocol/ext-apps'
import { z } from 'zod'
import { readBlocks } from './blocks'
import { MAX_ROWS } from '../contract'
import type { D1Cell, D1Outcome, D1StudioResult } from '../contract'
import type { Sort } from './machines'
import { rawOutcome } from '../raw'
import { blankLiterals, isReadStatement } from '../statement'
import { HOST_FAILED, errorSentence } from './error-text'

/** The generated direct tool the view re-runs reads with (`appTools` in `../tool.ts`). */
export const RUN_TOOL = 'd1_raw'

/**
 * How long a read from the view waits for its answer: just past D1's own 30 s
 * query limit, so a read D1 is still running isn't cut short, and one the host
 * lost doesn't wait the SDK's 60 s.
 */
export const READ_TIMEOUT_MS = 35_000

/** What the host can do for the view, read once from its capabilities. */
export interface HostAbilities {
  /** Run reads in the view (`callServerTool`). */
  readonly run: boolean
  /** Hand a write to the chat (`ui/message`). */
  readonly send: boolean
  readonly fullscreen: boolean
  readonly openLinks: boolean
  /** Tell the model what the view now shows (`ui/update-model-context`). */
  readonly context: boolean
  /**
   * Edit the SQL in fullscreen, not in the card: Claude sends freeform text
   * entry to the chat or fullscreen, where ChatGPT allows basic edits inline.
   * Only where fullscreen is offered; elsewhere the card edits in place.
   */
  readonly editInFullscreen: boolean
}

/** How long a tap waits for the host's answer to fullscreen before the card edits in place. */
export const FULLSCREEN_WAIT_MS = 4000

/**
 * Ask the host for fullscreen. True only when the host answers that the view
 * is now fullscreen: a host can list fullscreen in `availableDisplayModes`
 * and still refuse it, answer with another mode, or not answer (the Claude iOS
 * app, December 2026: a tap on the SQL did nothing at all). An answer later
 * than FULLSCREEN_WAIT_MS counts as a refusal, so the tap is never left
 * hanging.
 */
export async function enterFullscreen(app: Pick<App, 'requestDisplayMode'>): Promise<boolean> {
  try {
    const answer = await app.requestDisplayMode(
      { mode: 'fullscreen' },
      { timeout: FULLSCREEN_WAIT_MS }
    )
    return answer?.mode === 'fullscreen'
  } catch {
    return false
  }
}

const fullscreenAsks = new WeakSet<object>()

/**
 * A tap's ask for fullscreen. While an earlier ask on the same app still waits (up to FULLSCREEN_WAIT_MS), a
 * repeat tap is ignored, so its fallback can't run twice. `onRefused` runs once, when the host refuses.
 */
export function askFullscreenOnce(
  app: Pick<App, 'requestDisplayMode'>,
  onRefused: () => void
): void {
  if (fullscreenAsks.has(app)) {
    return
  }
  fullscreenAsks.add(app)
  void enterFullscreen(app).then((ok) => {
    fullscreenAsks.delete(app)
    if (!ok) {
      onRefused()
    }
  })
}

/** A host that refused fullscreen: no ⛶, and the card edits its SQL in place. */
export const withoutFullscreen = (host: HostAbilities): HostAbilities => ({
  ...host,
  fullscreen: false,
  editInFullscreen: false
})

/** Claude (claude.ai, the desktop and mobile apps), by the name it gives in `ui/initialize`. */
export const isClaudeHost = (name: string | undefined) => !!name && /claude/i.test(name)

export function hostAbilities(app: App): HostAbilities {
  const caps = app.getHostCapabilities()
  const fullscreen = !!app.getHostContext()?.availableDisplayModes?.includes('fullscreen')
  return {
    run: !!caps?.serverTools,
    send: !!caps?.message,
    fullscreen,
    openLinks: !!caps?.openLinks,
    context: !!caps?.updateModelContext,
    editInFullscreen: fullscreen && isClaudeHost(app.getHostVersion()?.name)
  }
}

/**
 * The text of a host tool error. A result with `isError` is the server's
 * explained error (a refusal, a step-up); the host's own failures throw.
 */
const textOf = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n')

/**
 * Run one read through the host with `d1_raw`. Any error result is a failed
 * outcome, D1's reason when the result carries it; only what never reached
 * the server rejects.
 *
 * @throws {Error} when the statement isn't a read (never sent), the host fails or times out, or a success carries no body.
 */
export async function runRead(
  app: App,
  database: D1StudioResult['database'],
  sql: string,
  signal?: AbortSignal
): Promise<D1Outcome> {
  if (!isReadStatement(sql)) {
    throw new Error('Only a single read runs here.')
  }
  const r = await app
    .callServerTool(
      {
        name: RUN_TOOL,
        arguments: {
          path: { account_id: database.accountId, database_id: database.id },
          body: { sql }
        }
      },
      { signal, timeout: READ_TIMEOUT_MS }
    )
    .catch((error: unknown) => {
      // ChatGPT rejects a view's tools/call whose result is an error, rather than resolving it with isError
      // (C-02): the result, or its text, rides on the rejection, so a SQL error still reads as D1's.
      const carried = signal?.aborted ? undefined : rejectedResult(error)
      if (carried) {
        return carried
      }
      // The SDK's "Request timed out", in the view's words; an abort (Revert, a newer read) stays as it is.
      if (
        !signal?.aborted &&
        /timed out/i.test(error instanceof Error ? error.message : String(error))
      ) {
        throw new Error(`No answer from D1 in ${READ_TIMEOUT_MS / 1000} s.`)
      }
      // The host's own failure, not the server's answer: its exception text isn't for the user.
      throw signal?.aborted ? error : new Error(HOST_FAILED, { cause: error })
    })
  const text = textOf(r)
  // D1's body from structuredContent, where the server puts it for a view (ChatGPT hands a view only that),
  // else from the text (Claude, Codex): the whole text, or the JSON block in it.
  const structured = r.structuredContent
  if (!r.isError) {
    const body = structured ?? jsonIn(text)
    if (body === undefined) {
      throw new Error(UNEXPECTED)
    }
    return rawOutcome(200, body)
  }
  return failedRead(r, text)
}

/**
 * A failed read, always as an outcome, so the card records a failed run and drops the rows it held, even when
 * all that is left of the reason is "The query failed." (C-21). A SQL error is a tool error:
 * `Cloudflare API error: POST … returned HTTP 400.`, a blank line, then D1's body, and for a view
 * `{ status, body }` as structuredContent. ChatGPT hands a view an error result without its structuredContent
 * and with other text, so D1's body is looked for wherever the result carries it: structuredContent at any
 * depth, or JSON anywhere in the text.
 */
function failedRead(r: { structuredContent?: unknown }, text: string): D1Outcome {
  const found = d1ErrorIn(r.structuredContent) ?? d1ErrorInText(text)
  const said = Number(text.match(/returned HTTP (\d{3})/)?.[1])
  // Another status's body is Cloudflare refusing the request (a 403's Authentication error), which the
  // explanation below says better than D1's envelope does.
  const status = found?.status ?? (Number.isNaN(said) ? 400 : said)
  if (found && status === 400) {
    const outcome = rawOutcome(status, found.body)
    if (outcome.status === 'failed' && outcome.error !== UNEXPECTED) {
      return outcome
    }
  }
  // The server's cap on what an App reads (MAX_READ_BYTES), in D1's terms: what to change in the query.
  if (/^The response was larger than \d+ MB, the most an App reads\./.test(text)) {
    return {
      status: 'failed',
      error: 'D1 answered more than 1 MB. Add a LIMIT or select fewer columns.'
    }
  }
  // The server's error is written for the model (the request, Cloudflare's JSON): the view says it plainly,
  // from its first paragraph that is neither JSON nor the `returned HTTP nnn` line when the whole text gives
  // no more than "The query failed."
  const whole = errorSentence(text)
  const reason = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .find((p) => p && !/^[{[]/.test(p) && !/returned HTTP \d{3}/.test(p))
  return {
    status: 'failed',
    error: whole.text === QUERY_FAILED && reason ? errorSentence(reason).text : whole.text
  }
}

const UNEXPECTED = 'D1 returned an unexpected response.'
const QUERY_FAILED = 'The query failed.'

/** D1's failed answer at most six levels into `value`: the server's `{ status, body }`, or D1's envelope. */
function d1ErrorIn(value: unknown, depth = 0): { status?: number; body: unknown } | undefined {
  // A result serialised whole carries the server's text as a string inside it.
  if (typeof value === 'string' && depth > 0 && depth <= 6) {
    return d1ErrorInText(value, depth)
  }
  if (value === null || typeof value !== 'object' || depth > 6) {
    return undefined
  }
  const answered = ErrorAnswer.safeParse(value)
  if (answered.success) {
    return answered.data
  }
  if (D1Failure.safeParse(value).success) {
    return { body: value }
  }
  for (const inner of Object.values(value)) {
    const found = d1ErrorIn(inner, depth + 1)
    if (found) {
      return found
    }
  }
  return undefined
}

/** D1's failed answer in JSON anywhere in `text`: all of it, a paragraph, or the `{…}` block in either. */
function d1ErrorInText(text: string, depth = 0): ReturnType<typeof d1ErrorIn> {
  for (const part of [text, ...text.split(/\n\s*\n/)]) {
    const found = d1ErrorIn(jsonIn(part), depth + 1)
    if (found) {
      return found
    }
  }
  return undefined
}

/** D1's envelope for a failed query: `success: false` and at least one error with a message. */
const D1Failure = z.object({
  success: z.literal(false),
  errors: z.array(z.object({ message: z.string() })).nonempty()
})

/**
 * The SQL that reads `limit` rows of `sql`'s result from `offset`, sorted by
 * D1 when `sort` is given: the agent's query as a subquery, so the whole
 * result is ranked and paged, not just the rows the view holds. Columns are
 * named by position, since a result's names can repeat. NULLs last both ways,
 * as the view sorts.
 *
 * @returns `undefined` when the query can't be wrapped (it isn't a SELECT, VALUES or WITH).
 */
export function sliceSql(
  sql: string,
  { sort, limit, offset }: { sort: Sort; limit: number; offset: number }
): string | undefined {
  const inner = innerOf(sql)
  if (inner === undefined) {
    return undefined
  }
  const order = sort
    ? ` ORDER BY ${sort.column + 1} ${sort.dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`
    : ''
  const out = `${WRAP_PREFIX}${inner}\n)${order} LIMIT ${limit} OFFSET ${offset}`
  return isReadStatement(out) ? out : undefined
}

/** What {@link sliceSql} puts before the query, and {@link runViewRead} before it to ask D1 for its error. */
const WRAP_PREFIX = 'SELECT * FROM (\n'
const EXPLAIN_PREFIX = 'EXPLAIN '

/** A failed read's `at offset N` moved back by `by`: from the SQL sent to the SQL the user typed. */
const atTypedOffset = (outcome: D1Outcome, by: number): D1Outcome =>
  outcome.status === 'failed'
    ? {
        ...outcome,
        error: outcome.error.replace(
          /\bat offset (\d+)\b/,
          (_, n: string) => `at offset ${Math.max(0, Number(n) - by)}`
        )
      }
    : outcome

/** `sql` without its final `;` when it is a query a subquery can hold (SELECT, VALUES or WITH), else `undefined`. */
function innerOf(sql: string): string | undefined {
  // Without its final `;`, also when a comment follows it (comments and strings are blanked to find it).
  const code = blankLiterals(sql).trimEnd()
  const inner = sql.slice(0, code.endsWith(';') ? code.length - 1 : code.length).trim()
  return /^(?:SELECT|VALUES|WITH)\b/i.test(
    inner.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '')
  )
    ? inner
    : undefined
}

/**
 * The column names a query has, from the names SQLite gives them inside a subquery: a repeated name there becomes
 * `name:1`, `name:2` (case-insensitively), so `a.id, b.id` reads `id, id:1`. Those suffixes come off again.
 */
export function unwrappedColumns(columns: ReadonlyArray<string>): Array<string> {
  const seen = new Map<string, number>()
  return columns.map((column) => {
    const [, base, n] = column.match(/^(.+):(\d+)$/) ?? []
    const name = base !== undefined && seen.get(base.toLowerCase()) === Number(n) ? base : column
    seen.set(name.toLowerCase(), (seen.get(name.toLowerCase()) ?? 0) + 1)
    return name
  })
}

/**
 * Run a read the user typed in the view (the card's Run, the console's): bounded like the tool's own reads,
 * whatever it asks for. A query is read as a subquery, `MAX_ROWS + 1` rows of it, and past `MAX_ROWS` a
 * `count(*)` of it gives the band its total. SQL a subquery can't hold (a PRAGMA, EXPLAIN) is sent as typed:
 * the server's 1 MB cap still bounds it in Code Mode. A query D1 refuses is compiled again as typed under
 * EXPLAIN, which runs none of it, so its error is D1's about the user's SQL, not about the wrapper.
 *
 * @throws {Error} like {@link runRead}.
 */
export async function runViewRead(
  app: App,
  database: D1StudioResult['database'],
  sql: string,
  signal?: AbortSignal
): Promise<D1Outcome> {
  const inner = innerOf(sql)
  const bounded = sliceSql(sql, { sort: null, limit: MAX_ROWS + 1, offset: 0 })
  if (inner === undefined || bounded === undefined) {
    return runRead(app, database, sql, signal)
  }
  const first = await runRead(app, database, bounded, signal)
  if (first.status === 'failed') {
    // D1's own words for the user's SQL, still bounded: EXPLAIN compiles it as typed and runs nothing of it. When
    // it compiles, the error came from running it, so the wrapped read's error stands. Offsets point into the SQL typed.
    const lead = sql.length - sql.trimStart().length
    const explained = await runRead(app, database, `${EXPLAIN_PREFIX}${inner}`, signal)
    return explained.status === 'failed'
      ? atTypedOffset(explained, EXPLAIN_PREFIX.length - lead)
      : atTypedOffset(first, WRAP_PREFIX.length - lead)
  }
  const columns = unwrappedColumns(first.columns)
  if (first.rowCount <= MAX_ROWS) {
    return { ...first, columns }
  }
  const counted = await runRead(app, database, `SELECT count(*) FROM (\n${inner}\n)`, signal)
  const total = counted.status === 'rows' ? counted.rows[0]?.[0] : undefined
  if (typeof total !== 'number') {
    throw new Error(counted.status === 'failed' ? counted.error : 'D1 didn’t count the rows.')
  }
  return { ...first, columns, rowCount: Math.max(total, first.rows.length) }
}

/**
 * Whether more of `sql`'s result can be read here, a block at a time: only a
 * query {@link sliceSql} can wrap. A PRAGMA or EXPLAIN copies what is held.
 */
export const canReadMore = (sql: string) =>
  sliceSql(sql, { sort: null, limit: 1, offset: 0 }) !== undefined

/**
 * Read more of a result in the view: a block past those held, or the whole
 * result sorted by D1, `limit` rows (at most `MAX_ROWS`, all an outcome holds).
 *
 * @throws {Error} when the query can't be wrapped, the host fails, or D1 refuses it.
 */
export async function readSlice(
  app: App,
  database: D1StudioResult['database'],
  sql: string,
  slice: { sort: Sort; offset: number; limit?: number },
  signal?: AbortSignal
): Promise<ReadonlyArray<ReadonlyArray<D1Cell>>> {
  const wrapped = sliceSql(sql, { limit: MAX_ROWS, ...slice })
  if (!wrapped) {
    throw new Error('This query can’t be read a page at a time here.')
  }
  const outcome = await runRead(app, database, wrapped, signal)
  if (outcome.status === 'failed') {
    throw new Error(outcome.error)
  }
  return outcome.rows
}

/** Where a host may nest the result on a rejection's `data`. */
const NestedResult = z
  .object({
    result: z.unknown(),
    toolResult: z.unknown(),
    call_tool_result: z.unknown(),
    mcp_tool_result: z.unknown()
  })
  .partial()

/** What a rejected call can carry: a tool result, or the server's `{ status, body }`. */
const CarriedResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  structuredContent: z.unknown().optional()
})

/**
 * The error result a host put on a rejected tools/call (the SDK's McpError: `message`, and `data` from the
 * JSON-RPC error): the result itself or nested under a key, the server's `{ status, body }`, or the result's
 * text as the message. `undefined` when it carries none of D1's answer: a timeout, the host's own failure.
 */
function rejectedResult(
  error: unknown
):
  | { isError: true; content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown }
  | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  const data: unknown = 'data' in error ? error.data : undefined
  const keys = NestedResult.safeParse(data)
  const nested = keys.success
    ? [
        data,
        keys.data.result,
        keys.data.toolResult,
        keys.data.call_tool_result,
        keys.data.mcp_tool_result
      ]
    : []
  for (const candidate of nested) {
    if (ErrorAnswer.safeParse(candidate).success) {
      return { isError: true, content: [], structuredContent: candidate }
    }
    const result = CarriedResult.safeParse(candidate)
    if (
      result.success &&
      (result.data.content?.length || result.data.structuredContent !== undefined)
    ) {
      const text = textOf({ content: result.data.content ?? [] })
      return {
        isError: true,
        content: text ? [{ type: 'text', text }] : [],
        ...(result.data.structuredContent !== undefined && {
          structuredContent: result.data.structuredContent
        })
      }
    }
  }
  const message = error instanceof Error ? error.message.replace(/^MCP error -?\d+:\s*/, '') : ''
  return /returned HTTP \d{3}/.test(message)
    ? { isError: true, content: [{ type: 'text', text: message }] }
    : undefined
}

/** The server's `{ status, body }` for a view's failed call; rawOutcome parses the body. */
const ErrorAnswer = z.object({ status: z.number().int(), body: z.unknown() })

/**
 * The JSON in a result's text: all of it, or the one `{…}` block in it when a host or the server put words
 * around it.
 */
// oxlint-disable-next-line quality/no-unknown-returns -- Every caller hands the body to rawOutcome, which parses it.
function jsonIn(text: string | undefined): unknown {
  const whole = parseJson(text)
  if (whole !== undefined || !text) {
    return whole
  }
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  return from >= 0 && to > from ? parseJson(text.slice(from, to + 1)) : undefined
}

// oxlint-disable-next-line quality/no-unknown-returns -- Every caller hands the body to rawOutcome, which parses it.
function parseJson(text: string | undefined): unknown {
  if (!text) {
    return undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** Hand a write to the chat as the user's next message, for the agent to run once the user approves. */
export async function sendToChat(
  app: App,
  database: D1StudioResult['database'],
  sql: string
): Promise<void> {
  const r = await app.sendMessage({
    role: 'user',
    content: [
      {
        type: 'text',
        text: `Run this on the D1 database ${database.name} (${database.id}):\n\n\`\`\`sql\n${sql.trim()}\n\`\`\``
      }
    ]
  })
  if (r.isError) {
    throw new Error('The host did not accept the message.')
  }
}

/** The database in the dashboard's Studio (stratus `pages/d1/routes.ts`). */
export function studioUrl(database: D1StudioResult['database']): string {
  return `https://dash.cloudflare.com/${encodeURIComponent(database.accountId)}/workers/d1/databases/${encodeURIComponent(database.id)}/studio`
}

/**
 * `limit` rows of `sql`'s result from `offset`, in `sort`'s order: as many
 * `MAX_ROWS` reads as it takes (an outcome holds at most `MAX_ROWS`). For
 * "Copy all".
 *
 * @throws {Error} like {@link readSlice}.
 */
export async function readRows(
  app: App,
  database: D1StudioResult['database'],
  sql: string,
  { sort, offset, limit }: { sort: Sort; offset: number; limit: number },
  signal?: AbortSignal
): Promise<ReadonlyArray<ReadonlyArray<D1Cell>>> {
  return readBlocks(offset, offset + limit, MAX_ROWS, (at, n) =>
    readSlice(app, database, sql, { sort, offset: at, limit: n }, signal)
  )
}
