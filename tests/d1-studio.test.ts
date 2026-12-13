import { env, exports } from 'cloudflare:workers'
import { Validator } from '@cfworker/json-schema'
import type { Schema } from '@cfworker/json-schema'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Tool } from '@modelcontextprotocol/server'
import type { D1StudioResult } from '../src/d1-studio/contract'
import { d1StudioApp, shownNote, textResult } from '../src/d1-studio/tool'
import { rawOutcome } from '../src/d1-studio/raw'
import { appToolAnswers } from '../src/mcp-apps/registry'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import released from './fixtures/d1-studio-output-schema.json'
import { server } from './setup/msw'

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const DB = 'f4b2c1d0-0000-4000-8000-000000000001'
const TOKEN = 'd1-studio-token'
const DATABASE = `${API_BASE}/accounts/${ACCOUNT}/d1/database/${DB}`
const D1_PERMISSIONS = { 'x-api-token-group': ['D1 Read', 'D1 Write'] }

const raw = (columns: string[], rows: unknown[][], meta = { duration: 1, rows_read: 5 }) =>
  cfSuccess([{ results: { columns, rows }, meta, success: true }])

let sent: string[] = []

function mockD1(answer: (sql: string) => Response) {
  server.use(
    http.get(DATABASE, () =>
      HttpResponse.json(cfSuccess({ uuid: DB, name: 'partner_scheduling' }))
    ),
    http.post(`${DATABASE}/raw`, async ({ request }) => {
      const { sql } = (await request.json()) as { sql: string }
      sent.push(sql)
      if (sql.includes('sqlite_master'))
        return HttpResponse.json(
          raw(
            ['name', 'type'],
            [
              ['appointments', 'table'],
              ['partners', 'table']
            ]
          )
        )
      return answer(sql)
    })
  )
}

async function call(
  args: Record<string, unknown>,
  { mcpApps = false, url = MCP_URL, token = TOKEN } = {}
) {
  const response = await exports.default.fetch(
    modernMcpRequest(token, 'tools/call', { name: 'd1_studio', arguments: args }, { url, mcpApps })
  )
  return (
    (await parseMcpResult(response)) as {
      result?: {
        isError?: boolean
        structuredContent?: D1StudioResult
        content?: { text: string }[]
        _meta?: Record<string, unknown>
      }
    }
  ).result!
}

beforeEach(async () => {
  sent = []
  await seedSpec(
    {
      '/accounts/{account_id}/d1/database/{database_id}': { get: D1_PERMISSIONS },
      '/accounts/{account_id}/d1/database/{database_id}/raw': { post: D1_PERMISSIONS }
    },
    ['d1']
  )
  mockIdentityProbe({ accounts: [{ id: ACCOUNT, name: 'D1 Co' }] })
})

afterEach(async () => {
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('shownNote', () => {
  const database = { accountId: 'a', id: 'd', name: 'bench' }
  const query = (outcome: D1StudioResult['answer']['outcome']) => ({
    purpose: 'query' as const,
    title: 'Rows in each table',
    sql: 'SELECT 1',
    outcome
  })
  const rows = {
    status: 'rows' as const,
    columns: ['n'],
    rows: [[1]],
    rowCount: 1,
    meta: { durationMs: null, rowsRead: null, rowsWritten: null }
  }
  const failed = { status: 'failed' as const, error: 'too many terms in compound SELECT' }

  it('says a failed answer shows an error, and that steps are only in full screen', () => {
    const note = shownNote({
      kind: 'd1_studio',
      database,
      tables: [],
      answer: query(failed),
      steps: [query(rows)]
    })
    expect(note).toContain("only this query's error, no rows")
    expect(note).toContain(
      'Say in a sentence what failed and what you will try next; do not repeat the SQL.'
    )
    expect(note).toContain('only in its full-screen view')
  })

  it('says the answer’s rows are on the card, with nothing about steps when there are none', () => {
    const note = shownNote({
      kind: 'd1_studio',
      database,
      tables: [],
      answer: query(rows),
      steps: []
    })
    expect(note).toContain('already sees every row of the answer in the card above your reply')
    expect(note).toContain(
      'Do not repeat the rows as a table, a list or figures, and do not repeat the SQL'
    )
    expect(note).not.toContain('full-screen')
  })
})

describe('textResult', () => {
  it('gives a client without the view the first 20 rows and the count, with no word of a card', () => {
    const many = Array.from({ length: 200 }, (_, i) => [i])
    const text = textResult({
      kind: 'd1_studio',
      database: { accountId: 'a', id: 'd', name: 'bench' },
      tables: [],
      answer: {
        purpose: 'query',
        title: 'Numbers',
        sql: 'SELECT n FROM t',
        outcome: {
          status: 'rows',
          columns: ['n'],
          rows: many,
          rowCount: 1284,
          meta: { durationMs: null, rowsRead: null, rowsWritten: null }
        }
      },
      steps: []
    })
    const parsed = JSON.parse(text)
    expect(parsed.answer.rows).toHaveLength(20)
    expect(parsed.answer).toMatchObject({
      columns: ['n'],
      rowCount: 1284,
      note: 'First 20 of 1284 rows.'
    })
    expect(text).not.toMatch(/view|card|table above/)
    expect(parsed).not.toHaveProperty('steps')
  })
})

describe('d1_studio', () => {
  it('runs the answer and the steps in order and shows each outcome', async () => {
    mockD1((sql) =>
      sql.includes('start_at')
        ? HttpResponse.json(
            cfError([
              { code: 7500, message: 'D1_ERROR: no such column: a.start_at: SQLITE_ERROR' }
            ]),
            {
              status: 400
            }
          )
        : HttpResponse.json(
            raw(
              ['partner', 'no_shows'],
              [
                ['Harbor Physio', 61],
                ['Glow', null]
              ]
            )
          )
    )
    const result = await call({
      database_id: DB,
      title: 'Top partners by no-shows',
      sql: 'SELECT partner, no_shows FROM appointments a LIMIT 10',
      steps: [
        {
          title: 'Statuses',
          sql: 'SELECT status FROM appointments',
          note: 'How a no-show is recorded'
        },
        { title: 'Typo', sql: 'SELECT a.start_at FROM appointments a' }
      ]
    })

    expect(result.isError).toBeFalsy()
    const value = result.structuredContent!
    expect(value.database).toEqual({ accountId: ACCOUNT, id: DB, name: 'partner_scheduling' })
    expect(value.tables).toEqual(['appointments', 'partners'])
    expect(value.answer).toMatchObject({
      purpose: 'query',
      title: 'Top partners by no-shows',
      outcome: { status: 'rows', columns: ['partner', 'no_shows'], rowCount: 2 }
    })
    expect(value.steps.map((s) => s.outcome.status)).toEqual(['rows', 'failed'])
    expect(value.steps[0]!.note).toBe('How a no-show is recorded')
    expect(value.steps[1]!.outcome).toEqual({
      status: 'failed',
      error: 'no such column: a.start_at',
      token: 'a.start_at'
    })
    // Steps run in order, before the answer.
    expect(sent.filter((s) => !s.includes('sqlite_master'))).toEqual([
      'SELECT status FROM appointments',
      'SELECT a.start_at FROM appointments a',
      'SELECT partner, no_shows FROM appointments a LIMIT 10'
    ])
  })

  it('lists the tables when no SQL is given, and says so for an empty database', async () => {
    server.use(
      http.get(DATABASE, () => HttpResponse.json(cfSuccess({ name: 'empty_db' }))),
      http.post(`${DATABASE}/raw`, () => HttpResponse.json(raw(['name', 'type'], [])))
    )
    const value = (await call({ database_id: DB })).structuredContent!
    expect(value.answer).toMatchObject({ purpose: 'tables', title: 'Tables in empty_db' })
    expect(value.answer.outcome).toMatchObject({ status: 'rows', rows: [] })
    expect(value.tables).toEqual([])
  })

  it('makes a D1 outage a tool error, not a SQL error card', async () => {
    // Arrange
    mockD1(() =>
      HttpResponse.json(cfError([{ code: 7000, message: 'Internal error' }]), { status: 503 })
    )

    // Act
    const result = await call({ database_id: DB, sql: 'SELECT 1' })

    // Assert
    expect(result.isError).toBe(true)
    expect(result.content![0]!.text).toMatch(/503/)
    expect(result.structuredContent).toBeUndefined()
  })

  it('refuses a write or several statements without sending anything', async () => {
    mockD1(() => HttpResponse.json(raw([], [])))
    for (const sql of [
      'DELETE FROM appointments',
      'SELECT 1; SELECT 2',
      'PRAGMA foreign_keys = OFF'
    ]) {
      const result = await call({ database_id: DB, sql })
      expect(result.isError).toBe(true)
      expect(result.content![0]!.text).toMatch(/not a read|more than one statement/)
    }
    const step = await call({
      database_id: DB,
      sql: 'SELECT 1',
      steps: [{ title: 'Sneaky', sql: 'WITH x AS (SELECT 1) DELETE FROM appointments' }]
    })
    expect(step.isError).toBe(true)
    expect(step.content![0]!.text).toContain('Step 1 (Sneaky)')
    expect(sent).toEqual([])
  })

  it('explains a refused database read', async () => {
    server.use(
      http.get(DATABASE, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      ),
      http.post(`${DATABASE}/raw`, () => HttpResponse.json(raw([], [])))
    )
    const result = await call({ database_id: DB, sql: 'SELECT 1' })
    expect(result.isError).toBe(true)
    expect(result.content![0]!.text).toContain(`GET /accounts/${ACCOUNT}/d1/database/${DB}`)
    expect(result.content![0]!.text).toContain('D1 Read')
  })

  describe('feedback: D1 Studio refused with D1 read scopes', () => {
    // What the pinned spec lists for /raw, and how D1 refuses a credential holding only D1 Metadata Read
    // (measured December 2026 with API tokens: D1 Read runs the SELECT, Metadata Read gets this).
    const SPEC_LIST = {
      'x-api-token-group': ['D1 Metadata Read', 'AI Search Index Engine', 'D1 Read', 'D1 Write']
    }
    const METADATA_ONLY = cfError([
      {
        code: 7403,
        message: 'The given account is not valid or is not authorized to access this service'
      }
    ])

    beforeEach(async () => {
      await seedSpec(
        {
          '/accounts/{account_id}/d1/database/{database_id}': { get: SPEC_LIST },
          '/accounts/{account_id}/d1/database/{database_id}/raw': { post: SPEC_LIST }
        },
        ['d1']
      )
      server.use(
        http.get(DATABASE, () =>
          HttpResponse.json(cfSuccess({ uuid: DB, name: 'partner_scheduling' }))
        ),
        http.post(`${DATABASE}/raw`, () => HttpResponse.json(METADATA_ONLY, { status: 403 }))
      )
    })

    it('steps a connection holding only d1.metadata_read up to d1.read, instead of saying it has a read scope', async () => {
      const token = await connectWithOAuth(['user:read', 'account:read', 'd1.metadata_read'], {
        id: ACCOUNT,
        name: 'D1 Co'
      })
      const result = await call(
        { account_id: ACCOUNT, database_id: DB, sql: 'SELECT 1' },
        { token, url: `${MCP_URL}?scopeChallenge=tool` }
      )
      expect(result.isError).toBe(true)
      const text = result.content![0]!.text
      expect(text).toContain(`POST /accounts/${ACCOUNT}/d1/database/${DB}/raw returned HTTP 403`)
      expect(text).toContain('was not granted a scope this endpoint accepts')
      expect(text).not.toContain('already has')
      const challenges = result._meta?.['mcp/www_authenticate'] as string[]
      expect(challenges).toHaveLength(1)
      expect(challenges[0]).toContain('d1.read')
      expect(challenges[0]).not.toContain('d1.write')
    })
  })

  it('says an OAuth connection was not given the database’s account, instead of a vague 401', async () => {
    // Measured December 2026 with an OAuth token holding d1.read, authorized for one account: a
    // database in another account answers 401 10000 to its GET and 403 7403 to SQL, while /user works.
    const OTHER = '9f0e2d1c4b3a29180716253443526170'
    const OTHER_DATABASE = `${API_BASE}/accounts/${OTHER}/d1/database/${DB}`
    await seedSpec(
      {
        '/accounts/{account_id}/d1/database/{database_id}': { get: D1_PERMISSIONS },
        '/accounts/{account_id}/d1/database/{database_id}/raw': { post: D1_PERMISSIONS }
      },
      ['d1']
    )
    server.use(
      http.get(OTHER_DATABASE, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 401
        })
      ),
      http.post(`${OTHER_DATABASE}/raw`, () =>
        HttpResponse.json(
          cfError([
            {
              code: 7403,
              message: 'The given account is not valid or is not authorized to access this service'
            }
          ]),
          { status: 403 }
        )
      )
    )
    const token = await connectWithOAuth(['user:read', 'account:read', 'd1.read'], {
      id: ACCOUNT,
      name: 'D1 Co'
    })

    const result = await call(
      { account_id: OTHER, database_id: DB, sql: 'SELECT 1' },
      { token, url: `${MCP_URL}?scopeChallenge=tool` }
    )

    expect(result.isError).toBe(true)
    const text = result.content![0]!.text
    expect(text).toContain(`account_id ${OTHER} is not one of this session's accounts`)
    expect(text).toContain(`${ACCOUNT} (D1 Co)`)
    expect(text).toContain('reconnect and select it on Cloudflare')
    // It already holds d1.read: no step-up, which would change nothing.
    expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
  })

  it('adds no account note when the account is one of the session’s', async () => {
    server.use(
      http.get(DATABASE, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 401
        })
      ),
      http.post(`${DATABASE}/raw`, () => HttpResponse.json(raw([], [])))
    )
    const token = await connectWithOAuth(['user:read', 'account:read', 'd1.read'], {
      id: ACCOUNT,
      name: 'D1 Co'
    })
    const result = await call(
      { account_id: ACCOUNT, database_id: DB, sql: 'SELECT 1' },
      { token, url: `${MCP_URL}?scopeChallenge=tool` }
    )
    expect(result.isError).toBe(true)
    expect(result.content![0]!.text).not.toContain("is not one of this session's accounts")
  })

  it('states the step limit the schema enforces', () => {
    expect(d1StudioApp.tool.description).toContain('steps (at most 7)')
    expect(d1StudioApp.textTool.description).toContain('steps (at most 7)')
    const steps = (
      d1StudioApp.tool.inputSchema.properties as Record<
        string,
        { maxItems?: number; description?: string }
      >
    ).steps!
    expect(steps.maxItems).toBe(7)
    expect(steps.description).toMatch(/^At most 7 /)
  })

  it('gives the model at most 20 rows when the view shows the rest', async () => {
    const many = [...Array(150)].map((_, i) => [`p${i}`, i])
    mockD1(() => HttpResponse.json(raw(['partner', 'n'], many)))
    const args = { database_id: DB, sql: 'SELECT partner, n FROM partners' }

    const withView = await call(args, { mcpApps: true })
    const text = JSON.parse(withView.content![0]!.text) as {
      shown: string
      answer: { rows: unknown[]; note: string }
    }
    // The user sees the rows in the view, so the model is told not to repeat them.
    expect(text.shown).toContain('Do not repeat the rows')
    expect(text.answer.rows).toHaveLength(20)
    // The card shows all 150 (C-17: Codex's model said "the card shows the first 20").
    expect(text.answer.note).toBe(
      "A sample: the first 20 of 150 rows. The card shows the user all 150, so don't say it shows 20."
    )
    expect(text.shown).toContain(
      'sees every row of the answer in the card above your reply (this text holds at most 20, a sample)'
    )
    const outcome = withView.structuredContent!.answer.outcome
    expect(outcome.status === 'rows' && outcome.rows.length).toBe(150)
    // ChatGPT shows the model structuredContent too (C-12): the note is the answer's there, beside its rows.
    expect(withView.structuredContent!.answer.note).toBe(text.shown)

    // A client without Apps gets the same bounded text (textResult), with no word of a view; structuredContent stays whole.
    const textOnly = await call(args)
    const bounded = JSON.parse(textOnly.content![0]!.text) as { answer: { rows: unknown[] } }
    expect(bounded.answer.rows).toHaveLength(20)
    expect(textOnly.content![0]!.text).not.toContain('Do not repeat the rows')
    expect(textOnly.structuredContent!.answer.note).toBeUndefined()
    const whole = textOnly.structuredContent!.answer.outcome
    expect(whole.status === 'rows' && whole.rows.length).toBe(150)
  })

  it('clips long cells in the model text, and keeps it under Code Mode’s cap whatever the steps hold', async () => {
    // Arrange: four queries of 20 rows of 40 KB cells (3.2 MB of model text before #444's round 2).
    const cell = 'x'.repeat(40_000)
    mockD1(() =>
      HttpResponse.json(
        raw(
          ['id', 'body'],
          [...Array(20)].map((_, i) => [i, cell])
        )
      )
    )
    const sql = 'SELECT id, body FROM notes'
    const args = { database_id: DB, sql, steps: ['a', 'b', 'c'].map((title) => ({ title, sql })) }

    // Act
    const withView = await call(args, { mcpApps: true })
    const one = await call({ database_id: DB, sql }, { mcpApps: true })

    // Assert
    expect(withView.isError).toBeUndefined()
    expect(withView.content![0]!.text.length).toBeLessThanOrEqual(24_000)
    const text = JSON.parse(one.content![0]!.text) as { answer: { rows: [number, string][] } }
    expect(text.answer.rows[0]![1]).toBe(`${'x'.repeat(300)}…(40000 chars)`)
    // The view still gets every cell whole.
    const outcome = withView.structuredContent!.answer.outcome
    expect(outcome.status === 'rows' && outcome.rows[0]![1]).toBe(cell)
  })

  it.each([
    ['Code Mode', MCP_URL],
    ['the direct tools', `${MCP_URL}?codemode=false`]
  ])(
    'tells a client without MCP Apps nothing of a table or card it never sees (%s)',
    async (_, url) => {
      // Arrange
      const viewWords = /\b(card|view|above|table shown|shows the user|sees)\b/i
      mockD1((sql) =>
        sql.includes('nope')
          ? HttpResponse.json(cfError([{ code: 7500, message: 'D1_ERROR: no such table: nope' }]), {
              status: 400
            })
          : HttpResponse.json(raw(['n'], [[1]]))
      )

      // Act
      const listed = await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url }))
      const tools = ((await parseMcpResult(listed)) as { result: { tools: Tool[] } }).result.tools
      const rows = await call({ database_id: DB, sql: 'SELECT n FROM t' }, { url })
      const failed = await call({ database_id: DB, sql: 'SELECT * FROM nope' }, { url })

      // Assert
      const d1 = tools.find((t) => t.name === 'd1_studio')!
      expect(d1.description).toMatch(/^Run read-only SQL against a D1 database and return the rows/)
      expect(d1.description).not.toMatch(viewWords)
      expect(d1._meta?.ui).toBeUndefined()
      expect(rows.content![0]!.text).not.toMatch(viewWords)
      expect(failed.content![0]!.text).toContain('no such table: nope')
      expect(failed.content![0]!.text).not.toMatch(viewWords)
    }
  )

  it('serves its App resource without account data', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'resources/read', { uri: 'ui://cloudflare/d1-studio.html' })
    )
    const body = JSON.stringify(await parseMcpResult(response))
    expect(body).toContain('text/html;profile=mcp-app')
    expect(body).not.toContain(ACCOUNT)
    expect(body).not.toContain(TOKEN)
  })

  it('draws its own frame, so it asks no host to draw one', () => {
    expect(d1StudioApp.resource.content._meta).toMatchObject({ ui: { prefersBorder: false } })
  })
})

describe('re-runs from the view (Code Mode)', () => {
  it('lists d1_raw for the App only', async () => {
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps: true })
    )
    const tools = ((await parseMcpResult(response)) as { result: { tools: Tool[] } }).result.tools
    expect(tools.find((t) => t.name === 'd1_raw')?._meta).toEqual({ ui: { visibility: ['app'] } })
    expect(tools.find((t) => t.name === 'd1_studio')?._meta).toMatchObject({
      ui: { resourceUri: 'ui://cloudflare/d1-studio.html' }
    })
  })

  it('lists no outputSchema for the tools Apps’ views call, so no client checks the body sent as structuredContent', async () => {
    // Arrange: every tool a view calls (app-only in Code Mode: d1_raw, the usage alert's alerting_policies_*).
    const response = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps: true })
    )
    const tools = ((await parseMcpResult(response)) as { result: { tools: Tool[] } }).result.tools
    const viewTools = tools.filter((t) => {
      const ui = (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui
      return ui?.visibility?.includes('app')
    })

    // Assert: a client validates structuredContent against a listed outputSchema (Claude does, against the one it
    // cached), and these tools send the API's body there for the view, which no generated schema promises to match.
    expect(viewTools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['d1_raw', 'alerting_policies_create'])
    )
    expect(viewTools.filter((t) => t.outputSchema).map((t) => t.name)).toEqual([])
  })

  describe('the view’s own d1_raw read (Code Mode, app-only)', () => {
    type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: unknown }
    const call = async (sql: string, url = MCP_URL) =>
      (
        (await parseMcpResult(
          await exports.default.fetch(
            modernMcpRequest(
              TOKEN,
              'tools/call',
              {
                name: 'd1_raw',
                arguments: { path: { account_id: ACCOUNT, database_id: DB }, body: { sql } }
              },
              { mcpApps: true, url }
            )
          )
        )) as { result: Result }
      ).result
    const sqlError = cfError([
      { code: 7500, message: 'no such column: nope at offset 7: SQLITE_ERROR' }
    ])

    it('gives the view D1’s body as structuredContent too: ChatGPT hands a view only that', async () => {
      // Arrange
      mockD1(() => HttpResponse.json(raw(['id'], [[1], [2]])))

      // Act
      const rows = await call('SELECT id FROM runs LIMIT 2')

      // Assert: the whole text is D1's JSON, as a view from before #470 reads it (C-18), and the body whole as
      // structuredContent.
      expect(JSON.parse(rows.content[0]!.text)).toMatchObject({ success: true })
      expect(rows.structuredContent).toEqual(JSON.parse(rows.content[0]!.text))
      expect(rows.structuredContent).toMatchObject({ result: [{ results: { rows: [[1], [2]] } }] })
    })

    it('answers D1’s SQL error as a result, not a tool error: ChatGPT strips a view’s error results (C-21)', async () => {
      // Arrange
      mockD1(() => HttpResponse.json(sqlError, { status: 400 }))

      // Act
      const failed = await call('SELECT nope FROM runs')

      // Assert: shaped like a success, D1's envelope saying the query failed, in the text and structuredContent.
      expect(failed.isError).toBeUndefined()
      expect(JSON.parse(failed.content[0]!.text)).toEqual(sqlError)
      expect(failed.structuredContent).toEqual(sqlError)
      // Every view reads that as D1's failed query: main's (before #470) from the text, as it reads a success
      // (`rawOutcome(200, JSON.parse(text))`; raw.ts is main's), and #470's from structuredContent.
      expect(rawOutcome(200, JSON.parse(failed.content[0]!.text))).toMatchObject({
        status: 'failed',
        error: 'no such column: nope at offset 7'
      })
      expect(rawOutcome(200, failed.structuredContent)).toMatchObject({
        status: 'failed',
        error: 'no such column: nope at offset 7'
      })
    })

    it('keeps a refusal a tool error, with its explanation and { status, body }', async () => {
      // Arrange
      mockD1(() =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )

      // Act
      const refused = await call('SELECT id FROM runs')

      // Assert
      expect(refused.isError).toBe(true)
      expect(refused.content[0]!.text).toMatch(/returned HTTP 403/)
      expect(refused.structuredContent).toMatchObject({ status: 403, body: { success: false } })
    })

    it('leaves the direct tools’ d1_raw a tool error for a SQL error: the model reads it there', async () => {
      // Arrange
      mockD1(() => HttpResponse.json(sqlError, { status: 400 }))

      // Act
      const failed = await call('SELECT nope FROM runs', `${MCP_URL}?codemode=false`)

      // Assert
      expect(failed.isError).toBe(true)
      expect(failed.content[0]!.text).toMatch(/returned HTTP 400/)
    })

    it('answers only for the Apps that declare the status: D1 Studio’s 400 on /raw, no write tool', () => {
      expect(appToolAnswers('d1_raw')).toEqual([
        {
          template: '/accounts/{account_id}/d1/database/{database_id}/raw',
          answers: [400],
          askFor: ['D1 Read']
        }
      ])
      expect(appToolAnswers('alerting_policies_create')).toEqual([])
      expect(appToolAnswers('alerting_policies_update')).toEqual([])
    })
  })

  it('stops reading a view read past 1 MB, like the tool’s own reads', async () => {
    // Arrange: a whole table, about 2 MB.
    const big = [...Array(20_000)].map((_, i) => [i, 'x'.repeat(90)])
    mockD1(() => HttpResponse.json(raw(['id', 'note'], big)))

    // Act
    const response = await exports.default.fetch(
      modernMcpRequest(
        TOKEN,
        'tools/call',
        {
          name: 'd1_raw',
          arguments: {
            path: { account_id: ACCOUNT, database_id: DB },
            body: { sql: 'SELECT * FROM events' }
          }
        },
        { mcpApps: true }
      )
    )
    const result = (
      (await parseMcpResult(response)) as {
        result: { isError?: boolean; content: { text: string }[] }
      }
    ).result

    // Assert
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^The response was larger than 1 MB, the most an App reads/
    )
  })

  it.each([
    ['a write', { sql: 'DELETE FROM appointments' }],
    [
      'a write hidden after replace()',
      {
        sql: "WITH x AS (SELECT replace(a,'b','c') AS n FROM t) REPLACE INTO t2(n) SELECT n FROM x"
      }
    ],
    ['two statements', { sql: 'SELECT 1; DROP TABLE t' }],
    ['a batch', { batch: [{ sql: 'SELECT 1' }, { sql: 'DELETE FROM t' }] }],
    // The view never binds params; a TCL-style one hid a CTE write from the lexer (#444).
    ['params', { sql: 'SELECT $a', params: ['x'] }],
    [
      'a write behind a TCL-style parameter',
      { sql: 'WITH x AS (SELECT $a(/*)) DELETE FROM t --*/' }
    ],
    [
      'a write behind ?NNN and a TCL-style parameter',
      { sql: 'SELECT ?1$a(/*) ; DELETE FROM t --*/' }
    ],
    ['an unknown key', { sql: 'SELECT 1', other: true }]
  ])('refuses %s from the view before anything reaches D1', async (_, body) => {
    mockD1(() => HttpResponse.json(raw(['n'], [[1]])))
    const response = await exports.default.fetch(
      modernMcpRequest(
        TOKEN,
        'tools/call',
        { name: 'd1_raw', arguments: { path: { account_id: ACCOUNT, database_id: DB }, body } },
        { mcpApps: true }
      )
    )
    const result = (
      (await parseMcpResult(response)) as {
        result: { isError?: boolean; content: { text: string }[] }
      }
    ).result
    expect(result.isError).toBe(true)
    // D1 Studio's own reason, so the model knows to run writes with d1_query.
    expect(result.content[0]!.text).toMatch(/^D1 Studio runs (only )?one read from the view/)
    expect(sent).toEqual([])
  })
})

describe('structuredContent and the released outputSchema (Claude validates against the one it listed)', () => {
  /** Every error of `schema` for `value`, as Claude Desktop reports them (additionalProperties: false included). */
  const errorsOf = (schema: unknown, value: unknown) =>
    new Validator(schema as Schema, '2020-12', false)
      .validate(value)
      .errors.map((e) => `${e.instanceLocation} ${e.error}`)

  it.each([
    ['with', true],
    ['without', false]
  ])('validates %s a view against the released schema and the listed one', async (_, mcpApps) => {
    // Arrange: the tool as tools/list sends it now, and a call of 30 rows (past the model's 20).
    const listed = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps })
    )
    const tools = ((await parseMcpResult(listed)) as { result: { tools: Tool[] } }).result.tools
    const schema = tools.find((t) => t.name === 'd1_studio')!.outputSchema
    mockD1(() =>
      HttpResponse.json(
        raw(
          ['partner', 'n'],
          [...Array(30)].map((_, i) => [`p${i}`, i])
        )
      )
    )

    // Act
    const result = await call(
      { database_id: DB, sql: 'SELECT partner, n FROM partners' },
      { mcpApps }
    )

    // Assert: a client that listed before this deploy still accepts the result.
    expect(errorsOf(released, result.structuredContent)).toEqual([])
    expect(errorsOf(schema, result.structuredContent)).toEqual([])
  })

  it('lists the released schema: a change must update the fixture, minding clients that cached the old one', async () => {
    const listed = await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps: true })
    )
    const tools = ((await parseMcpResult(listed)) as { result: { tools: Tool[] } }).result.tools
    expect(tools.find((t) => t.name === 'd1_studio')!.outputSchema).toEqual(released)
  })
})
