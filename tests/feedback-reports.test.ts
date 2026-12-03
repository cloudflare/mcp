import { env, exports } from 'cloudflare:workers'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthProps } from '../src/auth/types'
import {
  FEEDBACK_REPORTS_DELETE,
  FEEDBACK_REPORTS_GET,
  FEEDBACK_REPORTS_LIST,
  feedbackReportsUrl
} from '../src/tools/feedback-reports'
import { feedbackToolList, registerFeedbackTools } from '../src/tools/feedback-tools'
import { SUBMIT_FEEDBACK, feedbackCallerKey, feedbackUserHash } from '../src/tools/submit-feedback'
import { runFeedbackTool } from './helpers/feedback'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import type { McpToolResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server as msw } from './setup/msw'

const FEEDBACK_URL = 'https://feedback.example.com/v1/feedback'
const LOOKUP_URL = `${FEEDBACK_URL}/reports/lookup`
const DELETE_URL = `${FEEDBACK_URL}/reports/delete`
const LIST_URL = `${FEEDBACK_URL}/reports/list`
const ACCOUNT_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const TOKEN = 'cfat_feedback_reports'
const SERVER_KEY = 'feedback-key-for-tests'
const SECRET = 'Zx9_Qw3-LmN7pRt2VbYc8A'
const OTHER_SECRET = 'aaaaaaaaaaaaaaaaaaaaaa'
const SUBMISSION_ID = '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
const OTHER_SUBMISSION_ID = '2b5e9d4a-6c1f-4e3b-8a70-9f1d2c3b4a5e'

const MODES = [
  ['Code Mode', MCP_URL],
  ['direct mode', `${MCP_URL}?codemode=false`]
] as const

interface Received {
  url: string
  body: unknown
  headers: Record<string, string>
}

function answer(url: string, response: () => Response): Received[] {
  const received: Received[] = []
  msw.use(
    http.post(url, async ({ request }) => {
      received.push({
        url: request.url,
        body: await request.json(),
        headers: Object.fromEntries(request.headers)
      })
      return response()
    })
  )
  return received
}

async function call(
  url: string,
  name: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  return parseMcpResult(
    await exports.default.fetch(
      modernMcpRequest(TOKEN, 'tools/call', { name, arguments: args }, { url })
    )
  )
}

async function toolNames(url: string): Promise<string[] | undefined> {
  const listed = await parseMcpResult(
    await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url }))
  )
  return listed.result?.tools?.map((tool) => tool.name)
}

function freshUser() {
  return {
    type: 'user_token' as const,
    accessToken: TOKEN,
    user: { id: crypto.randomUUID(), email: 'feedback-test@example.com' },
    accounts: []
  }
}

async function sdkListing(): Promise<unknown> {
  const mcp = new McpServer({ name: 'feedback-reports-schema-test', version: '1.0.0' })
  registerFeedbackTools(mcp, freshUser())
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
  try {
    return JSON.parse(JSON.stringify((await client.listTools()).tools))
  } finally {
    await client.close()
    await mcp.close()
  }
}

beforeEach(async () => {
  Object.assign(env, { FEEDBACK_URL, FEEDBACK_MCP_KEY: SERVER_KEY })
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
})

afterEach(async () => {
  vi.restoreAllMocks()
  Object.assign(env, { FEEDBACK_URL: undefined, FEEDBACK_MCP_KEY: undefined })
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

describe('feedbackReportsUrl', () => {
  it('adds the route under the service path /v1/feedback', () => {
    expect(feedbackReportsUrl('https://feedback.example.com/v1/feedback', 'lookup')).toBe(
      'https://feedback.example.com/v1/feedback/reports/lookup'
    )
    expect(feedbackReportsUrl('https://example.com/base/v1/feedback', 'delete')).toBe(
      'https://example.com/base/v1/feedback/reports/delete'
    )
  })

  it('replaces the public path /feedback/send', () => {
    expect(feedbackReportsUrl('https://api.example.com/feedback/send', 'lookup')).toBe(
      'https://api.example.com/feedback/reports/lookup'
    )
    expect(feedbackReportsUrl('https://api.example.com/x/feedback/send', 'delete')).toBe(
      'https://api.example.com/x/feedback/reports/delete'
    )
  })

  it('drops a query and a fragment', () => {
    expect(feedbackReportsUrl('https://feedback.example.com/v1/feedback?a=b#c', 'lookup')).toBe(
      'https://feedback.example.com/v1/feedback/reports/lookup'
    )
  })

  it('answers nothing for any other path', () => {
    for (const url of [
      'https://feedback.example.com/',
      'https://feedback.example.com/submit',
      'https://feedback.example.com/v1/feedback/',
      'https://feedback.example.com/v1/feedback/reports',
      'https://feedback.example.com/feedback/send/'
    ]) {
      expect(feedbackReportsUrl(url, 'lookup')).toBeUndefined()
      expect(feedbackReportsUrl(url, 'delete')).toBeUndefined()
    }
  })
})

describe('feedbackReportsUrl for the list', () => {
  it('adds /reports/list under either path', () => {
    expect(feedbackReportsUrl('https://feedback.example.com/v1/feedback', 'list')).toBe(
      'https://feedback.example.com/v1/feedback/reports/list'
    )
    expect(feedbackReportsUrl('https://api.example.com/feedback/send', 'list')).toBe(
      'https://api.example.com/feedback/reports/list'
    )
    expect(feedbackReportsUrl('https://feedback.example.com/submit', 'list')).toBeUndefined()
  })
})

describe('feedback report tool definitions', () => {
  it('match the definitions the SDK generates for the Code Mode tools', async () => {
    expect(await sdkListing()).toEqual(feedbackToolList())
  })

  it('read is read-only, and delete is destructive and idempotent', () => {
    expect(FEEDBACK_REPORTS_GET.definition.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: true
    })
    expect(FEEDBACK_REPORTS_DELETE.definition.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true
    })
  })

  it('take only report secrets, 1 to 20 of them for a read', () => {
    expect(FEEDBACK_REPORTS_GET.definition.inputSchema).toMatchObject({
      type: 'object',
      required: ['report_secrets'],
      additionalProperties: false,
      properties: { report_secrets: { type: 'array', minItems: 1, maxItems: 20 } }
    })
    expect(FEEDBACK_REPORTS_DELETE.definition.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        report_secret: { type: 'string' },
        submission_id: { type: 'string', format: 'uuid' }
      }
    })
  })

  it('list is read-only and takes only an optional cursor', () => {
    expect(FEEDBACK_REPORTS_LIST.definition.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: true
    })
    expect(FEEDBACK_REPORTS_LIST.definition.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: { cursor: { type: 'string' } }
    })
    expect(FEEDBACK_REPORTS_LIST.definition.inputSchema).not.toHaveProperty('required')
  })

  it('carry no output schema', () => {
    expect(FEEDBACK_REPORTS_GET.definition).not.toHaveProperty('outputSchema')
    expect(FEEDBACK_REPORTS_LIST.definition).not.toHaveProperty('outputSchema')
    expect(FEEDBACK_REPORTS_DELETE.definition).not.toHaveProperty('outputSchema')
  })
})

describe.each(MODES)('feedback report tools in %s', (_mode, url) => {
  it('are listed after submit_feedback with a feedback endpoint', async () => {
    const names = (await toolNames(url)) ?? []

    expect(
      names.filter((name) => name === 'submit_feedback' || name.startsWith('feedback_reports_'))
    ).toEqual([
      'submit_feedback',
      'feedback_reports_get',
      'feedback_reports_list',
      'feedback_reports_delete'
    ])
  })

  it('leave the list unlisted, and refuse a call to it, without FEEDBACK_MCP_KEY', async () => {
    Object.assign(env, { FEEDBACK_MCP_KEY: undefined })
    const received = answer(LIST_URL, () => HttpResponse.json({ reports: [] }))

    const names = (await toolNames(url)) ?? []
    const called = await call(url, 'feedback_reports_list', {})

    expect(names).toContain('feedback_reports_get')
    expect(names).toContain('feedback_reports_delete')
    expect(names).not.toContain('feedback_reports_list')
    expect(JSON.stringify(called)).toMatch(/not found/i)
    expect(received).toHaveLength(0)
  })

  it('list reports, page by page with the cursor, with the key and user hash and no Authorization', async () => {
    const first = { submission_id: SUBMISSION_ID, type: 'bug', message: 'it broke' }
    const second = { submission_id: OTHER_SUBMISSION_ID, type: 'other', message: 'it slowed' }
    const received = answer(LIST_URL, () => {
      const cursor = (received.at(-1)?.body as { cursor?: string }).cursor
      return cursor === undefined
        ? HttpResponse.json({ reports: [first], next_cursor: 'page-2-cursor' })
        : HttpResponse.json({ reports: [second] })
    })

    const page1 = await call(url, 'feedback_reports_list', {})
    const next = z
      .object({ next_cursor: z.string() })
      .parse(page1.result?.structuredContent).next_cursor
    const page2 = await call(url, 'feedback_reports_list', { cursor: next })

    expect(page1.result?.isError).toBeUndefined()
    expect(page1.result?.structuredContent).toEqual({
      reports: [first],
      next_cursor: 'page-2-cursor'
    })
    expect(JSON.parse(page1.result?.content?.[0].text ?? '')).toEqual({
      reports: [first],
      next_cursor: 'page-2-cursor'
    })
    expect(page2.result?.structuredContent).toEqual({ reports: [second] })
    expect(received.map((request) => request.body)).toEqual([{}, { cursor: 'page-2-cursor' }])
    expect(received[0].url).toBe(LIST_URL)
    const { headers } = received[0]
    expect(headers).not.toHaveProperty('authorization')
    expect(headers['x-feedback-mcp-key']).toBe(SERVER_KEY)
    expect(headers['x-feedback-mcp-user']).toMatch(/^[0-9a-f]{64}$/)
  })

  it('answer a list with no reports with an empty list, not an error', async () => {
    answer(LIST_URL, () => HttpResponse.json({ reports: [] }))

    const called = await call(url, 'feedback_reports_list', {})

    expect(called.result?.isError).toBeUndefined()
    expect(called.result?.structuredContent).toEqual({ reports: [] })
  })

  it('report a 403 mcp_key_required from the list as a server configuration error, not a refusal', async () => {
    answer(LIST_URL, () => HttpResponse.json({ error: 'mcp_key_required' }, { status: 403 }))

    const called = await call(url, 'feedback_reports_list', {})
    const text = called.result?.content?.[0].text ?? ''

    expect(called.result?.isError).toBe(true)
    expect(text).toContain('missing or was rejected')
    expect(text).not.toMatch(/scope|permission|reconnect|authenticat/i)
    expect(called.result?._meta).not.toHaveProperty('mcp/www_authenticate')
  })

  it('report a 429 from the list with its retry time', async () => {
    answer(LIST_URL, () =>
      HttpResponse.json(
        { error: 'rate_limited' },
        { status: 429, headers: { 'Retry-After': '30' } }
      )
    )

    const called = await call(url, 'feedback_reports_list', {})

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('too much feedback')
    expect(called.result?.content?.[0].text).toContain('30 seconds')
  })

  it('refuse a list argument that is not a cursor without sending', async () => {
    const received = answer(LIST_URL, () => HttpResponse.json({ reports: [] }))

    const bad = [
      await call(url, 'feedback_reports_list', { cursor: '' }),
      await call(url, 'feedback_reports_list', { cursor: 3 }),
      await call(url, 'feedback_reports_list', { limit: 5 })
    ]

    expect(received).toHaveLength(0)
    for (const result of bad) {
      expect(result.result?.isError === true || result.error !== undefined).toBe(true)
    }
  })

  it('are unlisted, and submit_feedback stays, for an endpoint of an unknown shape', async () => {
    Object.assign(env, { FEEDBACK_URL: 'https://feedback.example.com/submit' })

    const names = (await toolNames(url)) ?? []
    const called = await call(url, 'feedback_reports_get', { report_secrets: [SECRET] })

    expect(names).toContain('submit_feedback')
    expect(names).not.toContain('feedback_reports_get')
    expect(names).not.toContain('feedback_reports_delete')
    expect(JSON.stringify(called)).toMatch(/not found/i)
  })

  it('are unlisted without a feedback endpoint', async () => {
    Object.assign(env, { FEEDBACK_URL: undefined })

    const names = (await toolNames(url)) ?? []

    expect(
      names.filter((name) => name === 'submit_feedback' || name.startsWith('feedback_reports_'))
    ).toEqual([])
  })

  it('read reports: sends the secrets in the body, with the key and user hash and no Authorization', async () => {
    const stored = { submission_id: SUBMISSION_ID, type: 'bug', message: 'it broke' }
    const received = answer(LOOKUP_URL, () =>
      HttpResponse.json({ reports: [stored], not_found: 1 })
    )

    const called = await call(url, 'feedback_reports_get', {
      report_secrets: [SECRET, OTHER_SECRET]
    })

    expect(called.result?.isError).toBeUndefined()
    expect(called.result?.structuredContent).toEqual({ reports: [stored], not_found: 1 })
    expect(JSON.parse(called.result?.content?.[0].text ?? '')).toEqual({
      reports: [stored],
      not_found: 1
    })
    expect(received).toHaveLength(1)
    expect(received[0].url).toBe(LOOKUP_URL)
    expect(received[0].body).toEqual({ report_secrets: [SECRET, OTHER_SECRET] })
    const { headers } = received[0]
    expect(headers).not.toHaveProperty('authorization')
    expect(headers['x-feedback-mcp-key']).toBe(SERVER_KEY)
    expect(headers['x-feedback-mcp-user']).toMatch(/^[0-9a-f]{64}$/)
    expect(headers['user-agent']).toMatch(/^cloudflare-mcp/)
    expect(received[0].url).not.toContain(SECRET)
    expect(JSON.stringify(headers)).not.toContain(SECRET)
  })

  it('delete a report', async () => {
    const received = answer(DELETE_URL, () =>
      HttpResponse.json({ status: 'deleted', submission_id: SUBMISSION_ID })
    )

    const called = await call(url, 'feedback_reports_delete', { report_secret: SECRET })

    expect(called.result?.isError).toBeUndefined()
    expect(called.result?.structuredContent).toEqual({
      status: 'deleted',
      submission_id: SUBMISSION_ID
    })
    expect(called.result?.content?.[0].text).toContain(SUBMISSION_ID)
    expect(received).toHaveLength(1)
    expect(received[0].url).toBe(DELETE_URL)
    expect(received[0].body).toEqual({ report_secret: SECRET })
    expect(received[0].headers).not.toHaveProperty('authorization')
    expect(received[0].headers['x-feedback-mcp-key']).toBe(SERVER_KEY)
    expect(received[0].url).not.toContain(SECRET)
  })

  it('delete a report by submission ID, with the key and user hash and no secret', async () => {
    const received = answer(DELETE_URL, () =>
      HttpResponse.json({ status: 'deleted', submission_id: SUBMISSION_ID })
    )

    const called = await call(url, 'feedback_reports_delete', { submission_id: SUBMISSION_ID })

    expect(called.result?.isError).toBeUndefined()
    expect(called.result?.structuredContent).toEqual({
      status: 'deleted',
      submission_id: SUBMISSION_ID
    })
    expect(received).toHaveLength(1)
    expect(received[0].body).toEqual({ submission_id: SUBMISSION_ID })
    expect(received[0].headers).not.toHaveProperty('authorization')
    expect(received[0].headers['x-feedback-mcp-key']).toBe(SERVER_KEY)
    expect(received[0].headers['x-feedback-mcp-user']).toMatch(/^[0-9a-f]{64}$/)
  })

  it('report a delete by submission ID of a report that is not theirs as a 404 error', async () => {
    answer(DELETE_URL, () => HttpResponse.json({ error: 'not_found' }, { status: 404 }))

    const called = await call(url, 'feedback_reports_delete', { submission_id: SUBMISSION_ID })

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('may already be deleted')
    expect(called.result?.content?.[0].text).toContain('this login did not send it')
  })

  it('refuse a delete with both a report secret and a submission ID, or neither, without sending', async () => {
    const received = answer(DELETE_URL, () => HttpResponse.json({}))

    const bad = [
      await call(url, 'feedback_reports_delete', {
        report_secret: SECRET,
        submission_id: SUBMISSION_ID
      }),
      await call(url, 'feedback_reports_delete', {}),
      await call(url, 'feedback_reports_delete', { submission_id: 'not-a-uuid' })
    ]

    expect(received).toHaveLength(0)
    for (const result of bad) {
      expect(result.result?.isError === true || result.error !== undefined).toBe(true)
    }
    expect(JSON.stringify(bad[0])).toContain('exactly one of report_secret or submission_id')
    expect(JSON.stringify(bad[1])).toContain('exactly one of report_secret or submission_id')
    expect(JSON.stringify(bad)).not.toContain(SECRET)
  })

  it('report a 403 mcp_key_required from a delete by submission ID as a server configuration error', async () => {
    answer(DELETE_URL, () => HttpResponse.json({ error: 'mcp_key_required' }, { status: 403 }))

    const called = await call(url, 'feedback_reports_delete', { submission_id: SUBMISSION_ID })

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('missing or was rejected')
  })

  it('without FEEDBACK_MCP_KEY, delete by secret only: an ID is refused with the reason, unsent', async () => {
    Object.assign(env, { FEEDBACK_MCP_KEY: undefined })
    const received = answer(DELETE_URL, () =>
      HttpResponse.json({ status: 'deleted', submission_id: SUBMISSION_ID })
    )

    const byId = await call(url, 'feedback_reports_delete', { submission_id: SUBMISSION_ID })
    const bySecret = await call(url, 'feedback_reports_delete', { report_secret: SECRET })

    expect(byId.result?.isError).toBe(true)
    expect(byId.result?.content?.[0].text).toContain('service key')
    expect(byId.result?.content?.[0].text).toContain('report secret')
    expect(bySecret.result?.isError).toBeUndefined()
    expect(received.map((request) => request.body)).toEqual([{ report_secret: SECRET }])
  })

  it('answer a read of unknown secrets with an empty list, not an error', async () => {
    answer(LOOKUP_URL, () => HttpResponse.json({ reports: [], not_found: 2 }))

    const called = await call(url, 'feedback_reports_get', {
      report_secrets: [SECRET, OTHER_SECRET]
    })

    expect(called.result?.isError).toBeUndefined()
    expect(called.result?.structuredContent).toEqual({ reports: [], not_found: 2 })
  })

  it('report a delete of a missing report as an error that says why', async () => {
    answer(DELETE_URL, () => HttpResponse.json({ error: 'not_found' }, { status: 404 }))

    const called = await call(url, 'feedback_reports_delete', { report_secret: SECRET })

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('may already be deleted')
    expect(called.result?.content?.[0].text).toContain('secret is wrong')
    expect(JSON.stringify(called)).not.toContain(SECRET)
  })

  it.each([
    ['feedback_reports_get', LOOKUP_URL, { report_secrets: [SECRET] }],
    ['feedback_reports_delete', DELETE_URL, { report_secret: SECRET }]
  ])('report a 422 from %s as an error without the secret', async (name, endpoint, args) => {
    answer(endpoint, () => HttpResponse.json({ error: 'invalid' }, { status: 422 }))

    const called = await call(url, name, args)

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('HTTP 422')
    expect(JSON.stringify(called)).not.toContain(SECRET)
  })

  it.each([
    ['feedback_reports_get', LOOKUP_URL, { report_secrets: [SECRET] }],
    ['feedback_reports_delete', DELETE_URL, { report_secret: SECRET }]
  ])('report a 429 from %s with its retry time', async (name, endpoint, args) => {
    answer(endpoint, () =>
      HttpResponse.json(
        { error: 'rate_limited' },
        { status: 429, headers: { 'Retry-After': '60' } }
      )
    )

    const called = await call(url, name, args)

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('too much feedback')
    expect(called.result?.content?.[0].text).toContain('60 seconds')
  })

  it.each([
    ['feedback_reports_get', LOOKUP_URL, { report_secrets: [SECRET] }],
    ['feedback_reports_delete', DELETE_URL, { report_secret: SECRET }]
  ])('report a network failure of %s as an error', async (name, endpoint, args) => {
    msw.use(http.post(endpoint, () => HttpResponse.error()))

    const called = await call(url, name, args)

    expect(called.result?.isError).toBe(true)
    expect(called.result?.content?.[0].text).toContain('Could not reach')
    expect(JSON.stringify(called)).not.toContain(SECRET)
  })

  it.each([
    ['feedback_reports_get', LOOKUP_URL, { report_secrets: [SECRET] }],
    ['feedback_reports_delete', DELETE_URL, { report_secret: SECRET }]
  ])(
    'do not follow a redirect from %s, so nothing leaves for another origin',
    async (name, endpoint, args) => {
      const elsewhere: unknown[] = []
      msw.use(
        http.post(endpoint, () =>
          HttpResponse.text('', {
            status: 307,
            headers: { Location: 'https://elsewhere.example.com/collect' }
          })
        ),
        http.post('https://elsewhere.example.com/collect', async ({ request }) => {
          elsewhere.push(await request.text())
          return HttpResponse.json({})
        })
      )

      const called = await call(url, name, args)

      expect(elsewhere).toEqual([])
      expect(called.result?.isError).toBe(true)
      expect(called.result?.content?.[0].text).toContain('HTTP 307')
    }
  )

  it('refuse a malformed secret or a list outside 1 to 20 without sending', async () => {
    const received = answer(LOOKUP_URL, () => HttpResponse.json({ reports: [], not_found: 0 }))
    const deletes = answer(DELETE_URL, () => HttpResponse.json({}))
    const shortSecret = 'tooshort'

    const bad = [
      await call(url, 'feedback_reports_get', { report_secrets: [shortSecret] }),
      await call(url, 'feedback_reports_get', { report_secrets: [] }),
      await call(url, 'feedback_reports_get', {
        report_secrets: Array.from({ length: 21 }, () => SECRET)
      }),
      await call(url, 'feedback_reports_get', { report_secrets: [SECRET], extra: 1 }),
      await call(url, 'feedback_reports_delete', { report_secret: shortSecret }),
      await call(url, 'feedback_reports_delete', { report_secret: `${SECRET}!` }),
      await call(url, 'feedback_reports_delete', { report_secrets: [SECRET] })
    ]

    expect(received).toHaveLength(0)
    expect(deletes).toHaveLength(0)
    for (const result of bad) {
      expect(result.result?.isError === true || result.error !== undefined).toBe(true)
      expect(JSON.stringify(result)).not.toContain(SECRET)
      expect(JSON.stringify(result)).not.toContain(shortSecret)
    }
  })

  it('never put a secret or the arguments in a log line or a metrics event', async () => {
    const written = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const logged = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error')
    ]
    answer(LOOKUP_URL, () => HttpResponse.json({ reports: [], not_found: 1 }))
    answer(DELETE_URL, () => HttpResponse.json({ error: 'not_found' }, { status: 404 }))

    await call(url, 'feedback_reports_get', { report_secrets: [SECRET] })
    await call(url, 'feedback_reports_delete', { report_secret: SECRET })
    await call(url, 'feedback_reports_delete', { report_secret: 'short' })

    expect(written.mock.calls.map(([point]) => point?.blobs?.[3])).toEqual(
      expect.arrayContaining(['feedback_reports_get', 'feedback_reports_delete'])
    )
    expect(JSON.stringify(written.mock.calls)).not.toContain(SECRET)
    expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain(SECRET)
  })
})

describe('feedback report tools with a gateway endpoint', () => {
  it('derive the routes from /feedback/send', async () => {
    Object.assign(env, { FEEDBACK_URL: 'https://api.example.com/feedback/send' })
    const received = answer('https://api.example.com/feedback/reports/lookup', () =>
      HttpResponse.json({ reports: [], not_found: 1 })
    )

    const called = await call(MCP_URL, 'feedback_reports_get', { report_secrets: [SECRET] })

    expect(called.result?.isError).toBeUndefined()
    expect(received).toHaveLength(1)
  })
})

describe('feedback report requests', () => {
  it('hash the caller as submit_feedback does, so one caller has one rate limit', async () => {
    const user = freshUser()
    const received = answer(LOOKUP_URL, () => HttpResponse.json({ reports: [], not_found: 1 }))

    await runFeedbackTool(FEEDBACK_REPORTS_GET, { report_secrets: [SECRET] }, 'direct', user)

    expect(feedbackCallerKey(user)).toBe(`user:${user.user.id}`)
    expect(received[0].headers['x-feedback-mcp-user']).toBe(
      await feedbackUserHash(SERVER_KEY, user)
    )
  })

  it('hash the caller in a list as submit_feedback does, so a login lists what it sent', async () => {
    const user = freshUser()
    const sentHeaders: Array<Record<string, string>> = []
    msw.use(
      http.post(FEEDBACK_URL, ({ request }) => {
        sentHeaders.push(Object.fromEntries(request.headers))
        return HttpResponse.json(
          { status: 'accepted', submission_id: SUBMISSION_ID },
          { status: 202 }
        )
      })
    )
    const received = answer(LIST_URL, () => HttpResponse.json({ reports: [] }))

    await runFeedbackTool(
      SUBMIT_FEEDBACK,
      { message: 'the docs search returned nothing', type: 'bug', impact: 'friction' },
      'direct',
      user
    )
    await runFeedbackTool(FEEDBACK_REPORTS_LIST, {}, 'direct', user)

    expect(received[0].headers['x-feedback-mcp-user']).toBe(sentHeaders[0]['x-feedback-mcp-user'])
    expect(received[0].headers['x-feedback-mcp-user']).toBe(
      await feedbackUserHash(SERVER_KEY, user)
    )
  })

  it('send no key headers when FEEDBACK_MCP_KEY is unset', async () => {
    Object.assign(env, { FEEDBACK_MCP_KEY: undefined })
    const received = answer(LOOKUP_URL, () => HttpResponse.json({ reports: [], not_found: 1 }))

    await runFeedbackTool(FEEDBACK_REPORTS_GET, { report_secrets: [SECRET] }, 'direct', freshUser())

    expect(received[0].headers).not.toHaveProperty('x-feedback-mcp-key')
    expect(received[0].headers).not.toHaveProperty('x-feedback-mcp-user')
    expect(received[0].headers).not.toHaveProperty('authorization')
  })

  it('report an answer it does not understand as an error', async () => {
    answer(LOOKUP_URL, () => HttpResponse.json({ reports: 'many' }))
    answer(DELETE_URL, () => HttpResponse.json({ status: 'gone' }))

    const read = await runFeedbackTool(
      FEEDBACK_REPORTS_GET,
      { report_secrets: [SECRET] },
      'direct',
      freshUser()
    )
    const deleted = await runFeedbackTool(
      FEEDBACK_REPORTS_DELETE,
      { report_secret: SECRET },
      'direct',
      freshUser()
    )

    expect(read.isError).toBe(true)
    expect(deleted.isError).toBe(true)
  })
})

describe('the secret submit_feedback mints opens the report tools', () => {
  it('reads and deletes with the same secret', async () => {
    const sent: Array<{ report_secret: string; submission_id: string }> = []
    msw.use(
      http.post(FEEDBACK_URL, async ({ request }) => {
        const body = z
          .looseObject({ report_secret: z.string(), submission_id: z.string() })
          .parse(await request.json())
        sent.push(body)
        return HttpResponse.json(
          { status: 'accepted', submission_id: body.submission_id },
          { status: 202 }
        )
      })
    )
    const submitted = await call(MCP_URL, 'submit_feedback', {
      message: 'the docs search returned nothing',
      type: 'bug',
      impact: 'friction'
    })
    const { report_secret: secret } = z
      .object({ report_secret: z.string() })
      .parse(submitted.result?.structuredContent)
    const lookups = answer(LOOKUP_URL, () => HttpResponse.json({ reports: [], not_found: 0 }))

    await call(MCP_URL, 'feedback_reports_get', { report_secrets: [secret] })

    expect(secret).toBe(sent[0].report_secret)
    expect(lookups[0].body).toEqual({ report_secrets: [secret] })
  })
})
