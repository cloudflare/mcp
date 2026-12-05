import { autoResolvedAccountId, missingAccountMessage } from '../auth/account-access'
import { tools as d1Tools } from '../generated/forge-mcp/d1/tools'
import { ApiReadError, apiReader, isUnsupportedRead } from '../mcp-apps/api-read'
import { defineMcpApp } from '../mcp-apps/define'
import type { AppToolArguments } from '../mcp-apps/define'
import { appHtml } from './app-html.generated'
import {
  D1StudioInputSchema,
  D1StudioResultSchema,
  D1_STUDIO_RESOURCE_URI,
  D1_STUDIO_TOOL,
  D1_STUDIO_DESCRIPTION_WITHOUT_VIEW,
  D1_STUDIO_TOOL_CONFIG,
  MODEL_ROWS
} from './contract'
import type { D1Cell, D1Query, D1StudioResult } from './contract'
import { TABLES_SQL, readDatabaseName, runRead, tableNames, withFix } from './read'
import { classifyStatement } from './statement'
import { truncateResponse } from '../truncate'

/** The generated tool the view re-runs reads with. Its statements are checked in the view, and again here. */
export const D1_RUN_TOOL = 'd1_raw'

/**
 * Why the view's `d1_raw` call may not run: D1's `/raw` has no read-only
 * mode, so in Code Mode the view may send only `{ sql }` with one statement
 * `classifyStatement` proves is a read, never a `batch` or `params`. Writes go to the
 * chat for the agent to run once the user agrees.
 */
export async function rawCallRefusal(
  tool: string,
  args: AppToolArguments
): Promise<string | undefined> {
  if (tool !== D1_RUN_TOOL) {
    return undefined
  }
  const body = args.body
  // Only what the view sends: `{ sql }`. No `batch`, and no `params`, which would bind values the check can't see.
  const sql =
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).every((key) => key === 'sql')
      ? (body as { sql?: unknown }).sql
      : undefined
  if (typeof sql !== 'string') {
    return 'D1 Studio runs one read from the view, as `body: { sql }`; a batch, params or another body is refused.'
  }
  const statement = classifyStatement(sql)
  if (statement.kind === 'read') {
    return undefined
  }
  return `D1 Studio runs only one read from the view (${statement.kind === 'write' ? statement.keyword : statement.kind}). The agent runs writes with d1_query once the user agrees.`
}

/** Why a query can't run, in words for the model, or undefined when it is one read. */
function refusalOf(label: string, sql: string): string | undefined {
  const statement = classifyStatement(sql)
  switch (statement.kind) {
    case 'read':
      return undefined
    case 'empty':
      return `${label} is empty.`
    case 'multiple':
      return `${label} has more than one statement. d1_studio runs one read per query; pass earlier reads as steps.`
    case 'write':
      return `${label} is not a read (${statement.keyword}). d1_studio only runs reads; use d1_query for writes, after the user agrees.`
  }
}

/**
 * What the card above the reply shows, for the model's text: hosts that render the view get {@link modelText}, so
 * the user already sees the answer's rows, and without this the model tends to repeat them as its own table. It
 * also keeps the model from pointing at rows that aren't there: inline the card is the answer only (the steps are
 * in its full-screen view), and a failed answer is an error, with no rows.
 */
export function shownNote(result: D1StudioResult): string {
  const steps = result.steps.length
    ? ' The steps are not on the card, only in its full-screen view: tell the user what they found in words rather than pointing to them.'
    : ''
  return result.answer.outcome.status === 'failed'
    ? `The card above your reply shows only this query's error, no rows.${steps} Say what failed and what you will try next.`
    : `The user sees the answer's rows in an interactive table above your reply. Answer in a sentence or two from them; do not repeat the rows as a table or list.${steps}`
}

/** The most of one string cell the model reads: a row count bounds the rows, not their size. */
export const MODEL_CELL_CHARS = 300

/** The most model text a call returns with the view: Code Mode's cap (`truncateResponse`, ~6,000 tokens). */
const MODEL_TEXT_CHARS = 24_000

/** A string cell clipped to {@link MODEL_CELL_CHARS}, saying how long it was. */
const clipCell = (cell: D1Cell): D1Cell =>
  typeof cell === 'string' && cell.length > MODEL_CELL_CHARS
    ? `${cell.slice(0, MODEL_CELL_CHARS)}…(${cell.length} chars)`
    : cell

/** One query as the model reads it: its outcome with at most {@link MODEL_ROWS} rows, long cells clipped. */
function brief(q: D1Query, view = true) {
  const o = q.outcome
  if (o.status === 'failed') {
    return { title: q.title, sql: q.sql, error: o.error }
  }
  return {
    title: q.title,
    sql: q.sql,
    columns: o.columns,
    rows: o.rows.slice(0, MODEL_ROWS).map((row) => row.map(clipCell)),
    rowCount: o.rowCount,
    ...(o.rowCount > MODEL_ROWS && {
      note: view
        ? `First ${MODEL_ROWS} of ${o.rowCount} rows; the user sees up to ${o.rows.length} in the view.`
        : `First ${MODEL_ROWS} of ${o.rowCount} rows.`
    }),
    meta: o.meta
  }
}

/**
 * The text the model reads when the view shows the result: each query's
 * outcome with at most {@link MODEL_ROWS} rows, so a 200-row result doesn't
 * fill the context on every later turn, and what the card shows (shownNote).
 */
export function modelText(result: D1StudioResult): string {
  const text = {
    shown: shownNote(result),
    database: result.database,
    answer: brief(result.answer),
    ...(result.steps.length && { steps: result.steps.map((s) => brief(s)) })
  }
  // The model re-reads this on every later turn: past Code Mode's cap (many columns, many steps) it is shrunk the same way.
  const compact = JSON.stringify(text)
  return compact.length <= MODEL_TEXT_CHARS ? compact : truncateResponse(text)
}

/** A query with at most {@link MODEL_ROWS} of its rows: still a whole query to the view, which reads the rest. */
const fewRows = (q: D1Query): D1Query =>
  q.outcome.status === 'rows' && q.outcome.rows.length > MODEL_ROWS
    ? { ...q, outcome: { ...q.outcome, rows: q.outcome.rows.slice(0, MODEL_ROWS) } }
    : q

/**
 * The `structuredContent` a client with the view gets: ChatGPT shows it to the model (C-12), so each query holds
 * at most {@link MODEL_ROWS} rows, as the text does; the view gets the whole result in `_meta`. Still a
 * D1StudioResult, so on a host that dropped `_meta` the view would draw these rows rather than fail (only the
 * first 20 of a longer answer: a known limit, since MCP Apps hosts forward `_meta` to the view).
 */
export function modelStructured(result: D1StudioResult): D1StudioResult {
  return { ...result, answer: fewRows(result.answer), steps: result.steps.map(fewRows) }
}

/**
 * The text for a client without the view, which has nothing else: the same
 * bounded queries as {@link modelText} (at most {@link MODEL_ROWS} rows each),
 * with no word of a card, so the model shows the user what it needs itself.
 */
export function textResult(result: D1StudioResult): string {
  return JSON.stringify({
    database: result.database,
    answer: brief(result.answer, false),
    ...(result.steps.length && { steps: result.steps.map((s) => brief(s, false)) })
  })
}

export const d1StudioApp = defineMcpApp({
  name: D1_STUDIO_TOOL,
  ...D1_STUDIO_TOOL_CONFIG,
  descriptionWithoutView: D1_STUDIO_DESCRIPTION_WITHOUT_VIEW,
  input: D1StudioInputSchema,
  output: D1StudioResultSchema,
  // The card draws its own frame (d1-studio.css): Codex draws none for prefersBorder, Claude would draw a second.
  resource: { uri: D1_STUDIO_RESOURCE_URI, name: 'D1 Studio', html: appHtml, prefersBorder: false },
  appTools: d1Tools.filter((tool) => tool.name === D1_RUN_TOOL),
  appToolCallRefusal: rawCallRefusal,
  // The one POST the tool reads with, only with a body classifyStatement proved is one read. D1 answers a query it
  // can't run (a typo, an unknown column) with 400: that is the answer, a SQL error card; anything else is a tool error.
  readPosts: [{ template: '/accounts/{account_id}/d1/database/{database_id}/raw', answers: [400] }],
  modelText,
  modelStructured,
  textResult,
  async run(input, context, signal) {
    const accountId = input.account_id ?? autoResolvedAccountId(context.props)
    if (!accountId) {
      return { ok: false, text: missingAccountMessage(context.props, 'Use GET /accounts.') }
    }

    const steps = input.steps ?? []
    // Nothing is sent unless every query is one read.
    const refusals = [
      ...steps.map((s, i) => refusalOf(`Step ${i + 1} (${s.title})`, s.sql)),
      input.sql === undefined ? undefined : refusalOf('sql', input.sql)
    ].filter((r): r is string => !!r)
    if (refusals.length) {
      return { ok: false, text: refusals.join('\n') }
    }

    const reader = apiReader(context, signal, 'd1_studio')
    try {
      const run = (sql: string) => runRead(reader, accountId, input.database_id, sql)
      // The name proves the database exists before any query; the listing colours table names.
      const [name, listing] = await Promise.all([
        readDatabaseName(reader, accountId, input.database_id),
        run(TABLES_SQL)
      ])
      // Steps run in order: a later step was written after the agent saw the earlier ones.
      const ran: Array<D1Query> = []
      for (const step of steps) {
        ran.push({
          purpose: 'query',
          title: step.title,
          sql: step.sql,
          ...(step.note && { note: step.note }),
          outcome: await run(step.sql)
        })
      }
      const answer: D1Query =
        input.sql === undefined
          ? {
              purpose: 'tables',
              title: input.title ?? `Tables in ${name}`,
              sql: TABLES_SQL,
              outcome: listing
            }
          : {
              purpose: 'query',
              title: input.title ?? 'Query',
              sql: input.sql,
              outcome: await withFix(
                reader,
                accountId,
                input.database_id,
                input.sql,
                await run(input.sql),
                tableNames(listing)
              )
            }
      return {
        ok: true,
        value: {
          kind: 'd1_studio' as const,
          database: { accountId, id: input.database_id, name },
          tables: tableNames(listing),
          answer,
          steps: ran,
          readAt: Date.now()
        }
      }
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      if (error instanceof ApiReadError) {
        return { ok: false, text: error.text, meta: error.result._meta }
      }
      if (isUnsupportedRead(error)) {
        return { ok: false, text: 'Cloudflare returned an unsupported D1 response.' }
      }
      throw error
    }
  }
})
