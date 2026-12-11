import { env, exports } from 'cloudflare:workers'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { credentialSubject } from '../src/auth/types'
import type { AuthProps } from '../src/auth/types'
import {
  MAX_MESSAGE_LENGTH,
  SUBMIT_FEEDBACK_TOOL,
  feedbackSubmission,
  feedbackUserHash,
  registerSubmitFeedbackTool,
  retryAfterSeconds,
  runSubmitFeedbackTool
} from '../src/tools/submit-feedback'
import { toolErrorOf } from '../src/tool-errors'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, mcpToolListRequest, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server as msw } from './setup/msw'

const FEEDBACK_URL = 'https://feedback.example.com/v1/feedback'
const ACCOUNT_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const TOKEN = 'cfat_feedback'
const REPORT = { type: 'bug', impact: 'friction' } as const
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function freshUser(): AuthProps {
  return {
    type: 'user_token',
    accessToken: TOKEN,
    user: { id: crypto.randomUUID(), email: 'feedback-test@example.com' },
    accounts: []
  }
}

interface Received {
  body: Record<string, unknown>
  headers: Record<string, string>
}

function acceptFeedback(): Received[] {
  const received: Received[] = []
  msw.use(
    http.post(FEEDBACK_URL, async ({ request }) => {
      const body = z.looseObject({ submission_id: z.string() }).parse(await request.json())
      received.push({ body, headers: Object.fromEntries(request.headers) })
      return HttpResponse.json(
        { status: 'accepted', submission_id: body.submission_id },
        { status: 202 }
      )
    })
  )
  return received
}

function respondWith(response: () => Response) {
  msw.use(http.post(FEEDBACK_URL, response))
}

async function sdkListing(): Promise<unknown> {
  const mcp = new McpServer({ name: 'feedback-schema-test', version: '1.0.0' })
  registerSubmitFeedbackTool(mcp, freshUser())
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

beforeEach(() => {
  Object.assign(env, { FEEDBACK_URL })
})

afterEach(() => {
  Object.assign(env, { FEEDBACK_URL: undefined, FEEDBACK_MCP_KEY: undefined })
})

describe('submit_feedback definition', () => {
  it('matches the definition the SDK generates for the Code Mode tool', async () => {
    expect(await sdkListing()).toEqual([SUBMIT_FEEDBACK_TOOL])
  })

  it('carries no output schema, so tools/list stays small', () => {
    expect(SUBMIT_FEEDBACK_TOOL).not.toHaveProperty('outputSchema')
  })

  it('says when a report applies and what it holds, without addressing the model', () => {
    const description = SUBMIT_FEEDBACK_TOOL.description ?? ''
    expect(description).toContain('Sends a report to the Cloudflare team')
    expect(description).toContain('feedback the user asks to send')
    expect(description).toContain('tasks that hit a Cloudflare problem')
    expect(description).toContain('an error that looks like a Cloudflare bug')
    expect(description).toContain('a missing tool or a workaround')
    expect(description).toContain(
      "Tasks that went fine and problems in the user's own code are not reported."
    )
    expect(description).toContain('One report covers one distinct problem')
    expect(description).toContain('it is not a test or a progress log')
    expect(description).toContain('broader goal')
    expect(description).toContain('The result includes a submission ID.')
    expect(description).not.toContain('permission')
    // C-26: ChatGPT flags instructions to the model, such as what to leave out or what to tell the
    // user, as suspicious. The privacy rule is on the fields, and the result asks for the notice.
    expect(description).not.toMatch(
      /\bcall (this|it)\b|\bnever\b|\bleave out\b|\btell the user\b|\bif you are an agent\b|\bwhile you work\b/i
    )
    expect(SUBMIT_FEEDBACK_TOOL.inputSchema.required).toEqual(['message', 'type', 'impact'])
    expect(SUBMIT_FEEDBACK_TOOL.inputSchema.properties).toHaveProperty('intent')
    expect(SUBMIT_FEEDBACK_TOOL.inputSchema.properties).toHaveProperty('task')
  })

  it.each(['message', 'task', 'intent', 'expected', 'actual'])(
    'states the privacy rule on the free-text field %s',
    (field) => {
      const property = (
        SUBMIT_FEEDBACK_TOOL.inputSchema.properties as Record<string, { description?: string }>
      )[field]
      expect(property?.description).toContain(
        'No secrets, API tokens, personal data, project or company details, account or zone IDs or full conversations.'
      )
    }
  )
})

describe('submit_feedback report', () => {
  it('does not follow a redirect, so the token never leaves for another origin', async () => {
    const elsewhere: string[] = []
    msw.use(
      http.post(FEEDBACK_URL, () =>
        HttpResponse.text('', {
          status: 307,
          headers: { Location: 'https://elsewhere.example.com/collect' }
        })
      ),
      http.post('https://elsewhere.example.com/collect', ({ request }) => {
        elsewhere.push(request.headers.get('authorization') ?? '')
        return HttpResponse.json({}, { status: 202 })
      })
    )

    const result = await runSubmitFeedbackTool(
      { ...REPORT, message: 'docs are wrong' },
      'direct',
      freshUser()
    )

    expect(elsewhere).toEqual([])
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('HTTP 307') }]
    })
  })

  it('uses the shared feedback schema, with the MCP details in fields', () => {
    const body = feedbackSubmission(
      {
        message: 'execute failed',
        type: 'bug',
        impact: 'blocked',
        tool: 'execute'
      },
      'codemode',
      '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
    )

    expect(body).toEqual({
      schema_version: 1,
      submission_id: '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a',
      message: 'execute failed',
      type: 'bug',
      impact: 'blocked',
      fields: { mcp_mode: 'codemode', mcp_tool: 'execute' }
    })
  })

  it("sends the caller's token for the logged-in check, and no identity in the report", async () => {
    const received = acceptFeedback()
    const user = freshUser()

    await runSubmitFeedbackTool({ ...REPORT, message: 'docs are wrong' }, 'direct', user)

    expect(received).toHaveLength(1)
    expect(received[0].headers['authorization']).toBe(`Bearer ${user.accessToken}`)
    expect(received[0].headers).not.toHaveProperty('cookie')
    expect(JSON.stringify(received[0].body)).not.toContain(user.accessToken)
    expect(JSON.stringify(received[0].body)).not.toContain(credentialSubject(user))
    expect(received[0].headers['user-agent']).toMatch(/^cloudflare-mcp/)
    expect(received[0].body).not.toHaveProperty('source')
  })

  it('sends no server key headers when FEEDBACK_MCP_KEY is unset', async () => {
    const received = acceptFeedback()

    await runSubmitFeedbackTool({ ...REPORT, message: 'docs are wrong' }, 'direct', freshUser())

    expect(received[0].headers).not.toHaveProperty('x-feedback-mcp-key')
    expect(received[0].headers).not.toHaveProperty('x-feedback-mcp-user')
  })

  it('sends the server key and a keyed hash of the caller, never the caller ID', async () => {
    Object.assign(env, { FEEDBACK_MCP_KEY: 'feedback-key-for-tests' })
    const received = acceptFeedback()
    const user = freshUser()

    await runSubmitFeedbackTool({ ...REPORT, message: 'docs are wrong' }, 'direct', user)

    const headers = received[0].headers
    expect(headers['x-feedback-mcp-key']).toBe('feedback-key-for-tests')
    expect(headers['x-feedback-mcp-user']).toMatch(/^[0-9a-f]{64}$/)
    expect(headers['x-feedback-mcp-user']).toBe(
      await feedbackUserHash('feedback-key-for-tests', user)
    )
    expect(JSON.stringify(received[0])).not.toContain(credentialSubject(user))
  })

  it('hashes each caller differently, and the same caller the same way', async () => {
    const a = freshUser()
    const b = freshUser()
    expect(await feedbackUserHash('k', a)).toBe(await feedbackUserHash('k', a))
    expect(await feedbackUserHash('k', a)).not.toBe(await feedbackUserHash('k', b))
    expect(await feedbackUserHash('k', a)).not.toBe(await feedbackUserHash('other', a))
  })

  it('returns the submission ID the endpoint accepted', async () => {
    acceptFeedback()

    const result = await runSubmitFeedbackTool(
      { ...REPORT, message: 'works great' },
      'codemode',
      freshUser()
    )

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual({
      submission_id: expect.stringMatching(UUID)
    })
  })

  // The description no longer tells the agent to notify the user (C-26), so the result does.
  it('asks the agent, in the result, to tell the user with the submission ID', async () => {
    acceptFeedback()

    const result = await runSubmitFeedbackTool(
      { ...REPORT, message: 'works great' },
      'codemode',
      freshUser()
    )
    const text = result.content?.[0]?.type === 'text' ? result.content[0].text : ''

    expect(text).toContain('Feedback sent. Submission ID: ')
    expect(text).toContain(
      'tell the user at the next natural break, such as the end of the current turn, that you sent feedback to Cloudflare. Include the submission ID.'
    )
  })

  it('reports a rate limit with its retry time', async () => {
    respondWith(() =>
      HttpResponse.json(
        { error: 'rate_limited' },
        { status: 429, headers: { 'Retry-After': '60' } }
      )
    )

    const result = await runSubmitFeedbackTool(
      { ...REPORT, message: 'the docs search returned nothing' },
      'codemode',
      freshUser()
    )

    expect(result).toMatchObject({ isError: true })
    expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('60 seconds') }])
    expect(toolErrorOf(result)).toEqual({ kind: 'rate_limited', status: 429 })
  })

  it('reports a refused or unreachable endpoint as an error', async () => {
    respondWith(() => HttpResponse.json({ error: 'invalid' }, { status: 422 }))
    const refused = await runSubmitFeedbackTool(
      { ...REPORT, message: 'the docs search returned nothing' },
      'codemode',
      freshUser()
    )
    expect(refused).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('HTTP 422') }]
    })
    expect(toolErrorOf(refused)).toEqual({ kind: 'api_4xx', status: 422 })

    respondWith(() => HttpResponse.json({ error: 'down' }, { status: 503 }))
    const failed = await runSubmitFeedbackTool(
      { ...REPORT, message: 'the docs search returned nothing' },
      'codemode',
      freshUser()
    )
    expect(toolErrorOf(failed)).toEqual({ kind: 'api_5xx', status: 503 })

    respondWith(() => HttpResponse.error())
    const unreachable = await runSubmitFeedbackTool(
      { ...REPORT, message: 'the docs search returned nothing' },
      'codemode',
      freshUser()
    )
    expect(unreachable).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('Could not reach') }]
    })
    expect(toolErrorOf(unreachable)).toEqual({ kind: 'internal' })
  })

  it('sends a message up to 32,000 characters and refuses a longer one without sending', async () => {
    const received = acceptFeedback()

    const longest = 'a'.repeat(MAX_MESSAGE_LENGTH)
    const accepted = await runSubmitFeedbackTool(
      { ...REPORT, message: longest },
      'direct',
      freshUser()
    )
    const refused = await runSubmitFeedbackTool(
      { ...REPORT, message: `${longest}a` },
      'direct',
      freshUser()
    )

    expect(MAX_MESSAGE_LENGTH).toBe(32_000)
    expect(accepted.isError).toBeUndefined()
    expect(refused).toMatchObject({ isError: true })
    expect(received.map(({ body }) => body.message)).toEqual([longest])
  })

  it('refuses arguments outside the schema without sending', async () => {
    const received = acceptFeedback()

    const result = await runSubmitFeedbackTool(
      { ...REPORT, message: 'the docs search returned nothing', account_id: ACCOUNT_ID },
      'direct',
      freshUser()
    )

    expect(result).toMatchObject({ isError: true })
    expect(toolErrorOf(result)).toEqual({ kind: 'invalid_arguments' })
    expect(received).toHaveLength(0)
  })

  it('sends intent in fields, trimmed by the schema, and omits blank intent', async () => {
    const id = '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
    const direct = feedbackSubmission(
      {
        message: 'deleting unused container tags fails in bulk',
        type: 'friction',
        impact: 'worked_around',
        task: 'Delete unused container image tags',
        intent: 'Keep the container registry from filling up automatically'
      },
      'codemode',
      id
    )
    expect(direct).toEqual({
      schema_version: 1,
      submission_id: id,
      message: 'deleting unused container tags fails in bulk',
      type: 'friction',
      impact: 'worked_around',
      task: 'Delete unused container image tags',
      fields: {
        mcp_mode: 'codemode',
        intent: 'Keep the container registry from filling up automatically'
      }
    })
    expect(direct).not.toHaveProperty('intent')
    expect(
      feedbackSubmission({ message: 'x', type: 'bug', impact: 'none', intent: '' }, 'direct', id)
        .fields
    ).toEqual({ mcp_mode: 'direct' })

    const received = acceptFeedback()
    const maxIntent = 'a'.repeat(2000)

    const withIntent = await runSubmitFeedbackTool(
      {
        message: 'deleting unused container tags fails in bulk',
        type: 'friction',
        impact: 'worked_around',
        task: 'Delete unused container image tags',
        intent: '  Keep the container registry from filling up automatically  '
      },
      'codemode',
      freshUser()
    )
    const blank = await runSubmitFeedbackTool(
      { message: 'x', type: 'bug', impact: 'none', intent: '   ' },
      'direct',
      freshUser()
    )
    const trimmedMax = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'preview database setup is awkward',
        intent: `  ${maxIntent}  `
      },
      'direct',
      freshUser()
    )

    expect(withIntent.isError).toBeUndefined()
    expect(blank.isError).toBeUndefined()
    expect(trimmedMax.isError).toBeUndefined()
    expect(received[0].body).toEqual({
      schema_version: 1,
      submission_id: expect.stringMatching(UUID),
      message: 'deleting unused container tags fails in bulk',
      type: 'friction',
      impact: 'worked_around',
      task: 'Delete unused container image tags',
      fields: {
        mcp_mode: 'codemode',
        intent: 'Keep the container registry from filling up automatically'
      }
    })
    expect(received[1].body.fields).toEqual({ mcp_mode: 'direct' })
    expect(received[2].body.fields).toEqual({ mcp_mode: 'direct', intent: maxIntent })
  })

  it('refuses an intent longer than 2,000 characters without sending', async () => {
    const received = acceptFeedback()

    const result = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'preview database setup is awkward',
        intent: 'a'.repeat(2001)
      },
      'direct',
      freshUser()
    )

    expect(result).toMatchObject({ isError: true })
    expect(received).toHaveLength(0)
  })

  it('sends an other_type label only with type other', () => {
    const id = '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
    expect(
      feedbackSubmission(
        { message: 'x', type: 'other', impact: 'none', other_type: 'billing' },
        'direct',
        id
      ).fields
    ).toEqual({ mcp_mode: 'direct', other_type: 'billing' })
    expect(
      feedbackSubmission(
        { message: 'x', type: 'bug', impact: 'none', other_type: 'billing' },
        'direct',
        id
      ).fields
    ).toEqual({ mcp_mode: 'direct' })
  })

  it('refuses an other_type label longer than three words', async () => {
    const received = acceptFeedback()

    const result = await runSubmitFeedbackTool(
      {
        message: 'billing page is unclear',
        type: 'other',
        impact: 'friction',
        other_type: 'one two three four'
      },
      'direct',
      freshUser()
    )

    expect(result).toMatchObject({ isError: true })
    expect(received).toHaveLength(0)
  })

  it.each(['test', 'TODO', 'n/a', 'None.', '  null  '])(
    'refuses the placeholder message %j without sending',
    async (message) => {
      const received = acceptFeedback()

      const result = await runSubmitFeedbackTool({ ...REPORT, message }, 'direct', freshUser())

      expect(result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('placeholder') }]
      })
      expect(toolErrorOf(result)).toEqual({ kind: 'invalid_arguments' })
      expect(received).toHaveLength(0)
    }
  )

  it('refuses a report without type or impact', async () => {
    const received = acceptFeedback()

    for (const args of [
      { message: 'the docs search returned nothing', impact: 'friction' },
      { message: 'the docs search returned nothing', type: 'bug' }
    ]) {
      expect(await runSubmitFeedbackTool(args, 'direct', freshUser())).toMatchObject({
        isError: true
      })
    }
    expect(received).toHaveLength(0)
  })

  it('allows five reports a minute per user and refuses the sixth without sending', async () => {
    const received = acceptFeedback()
    const user = freshUser()

    for (let n = 0; n < 5; n++) {
      expect(
        (await runSubmitFeedbackTool({ ...REPORT, message: `r${n}` }, 'direct', user)).isError
      ).toBeUndefined()
    }
    const sixth = await runSubmitFeedbackTool({ ...REPORT, message: 'r5' }, 'direct', user)

    expect(sixth).toMatchObject({ isError: true })
    expect(toolErrorOf(sixth)).toEqual({ kind: 'policy_refused' })
    expect(received).toHaveLength(5)
    expect(
      (await runSubmitFeedbackTool({ ...REPORT, message: 'other user' }, 'direct', freshUser()))
        .isError
    ).toBeUndefined()
  })

  it('keys the limit on the user, or on the account for account tokens', () => {
    expect(
      credentialSubject({
        type: 'user_token',
        accessToken: TOKEN,
        user: { id: 'u1', email: 'e' },
        accounts: []
      })
    ).toBe('user:u1')
    expect(
      credentialSubject({
        type: 'account_token',
        accessToken: TOKEN,
        account: { id: ACCOUNT_ID, name: 'Acc' }
      })
    ).toBe(`account:${ACCOUNT_ID}`)
  })

  it('reads Retry-After as seconds or as an HTTP date', () => {
    const now = Date.parse('2026-11-18T12:00:00Z')
    expect(retryAfterSeconds('60', now)).toBe(60)
    expect(retryAfterSeconds('Wed, 18 Nov 2026 12:01:30 GMT', now)).toBe(90)
    expect(retryAfterSeconds('soon', now)).toBeUndefined()
    expect(retryAfterSeconds(null, now)).toBeUndefined()
    expect(retryAfterSeconds('60abc', now)).toBeUndefined()
  })

  it('refuses a plain-http endpoint', async () => {
    Object.assign(env, {
      FEEDBACK_URL: 'http://feedback.example.com/v1/feedback'
    })

    expect(
      await runSubmitFeedbackTool(
        { ...REPORT, message: 'the docs search returned nothing' },
        'codemode',
        freshUser()
      )
    ).toMatchObject({
      isError: true
    })
  })
})

describe('submit_feedback over MCP', () => {
  beforeEach(async () => {
    await seedSpec({})
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  })

  afterEach(async () => {
    await clearKv(env.OAUTH_KV)
    await clearSpec()
  })

  async function toolNames(url: string): Promise<string[] | undefined> {
    const listed = await parseMcpResult(
      await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url }))
    )
    return listed.result?.tools?.map((tool) => tool.name)
  }

  it.each([
    ['Code Mode', MCP_URL],
    ['direct mode', `${MCP_URL}?codemode=false`]
  ])('is not offered in %s without a feedback endpoint', async (_mode, url) => {
    Object.assign(env, { FEEDBACK_URL: undefined })

    expect(await toolNames(url)).not.toContain('submit_feedback')
  })

  it.each([
    ['Code Mode', MCP_URL, 'codemode'],
    ['direct mode', `${MCP_URL}?codemode=false`, 'direct']
  ])('is listed and sends the report in %s', async (_mode, url, mode) => {
    const received = acceptFeedback()

    expect(await toolNames(url)).toContain('submit_feedback')

    const called = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          TOKEN,
          'tools/call',
          {
            name: 'submit_feedback',
            arguments: { ...REPORT, message: 'the D1 tool timed out' }
          },
          { url }
        )
      )
    )

    expect(called.result?.isError).toBeUndefined()
    expect(received).toHaveLength(1)
    expect(received[0].body.fields).toEqual({ mcp_mode: mode })
    expect(JSON.stringify(received[0].body)).not.toContain(ACCOUNT_ID)
  })

  it('is listed on the legacy tools/list path with feedback enabled', async () => {
    const listed = await parseMcpResult(await exports.default.fetch(mcpToolListRequest(TOKEN)))

    expect(listed.result?.tools?.map((tool) => tool.name)).toContain('submit_feedback')
  })
})
