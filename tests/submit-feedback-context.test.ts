import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AuthProps } from '../src/auth/types'
import {
  SUBMIT_FEEDBACK_TOOL,
  feedbackSubmission,
  runSubmitFeedbackTool
} from '../src/tools/submit-feedback'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_HOST, MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server as msw } from './setup/msw'

const FEEDBACK_URL = 'https://feedback.example.com/v1/feedback'
const ACCOUNT_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const TOKEN = 'cfat_feedback_context'
const REPORT = { type: 'bug', impact: 'friction' } as const

function freshUser(): AuthProps {
  return {
    type: 'user_token',
    accessToken: TOKEN,
    user: { id: crypto.randomUUID(), email: 'feedback-context-test@example.com' },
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

beforeEach(() => {
  Object.assign(env, { FEEDBACK_URL })
})

afterEach(() => {
  Object.assign(env, { FEEDBACK_URL: undefined, FEEDBACK_MCP_KEY: undefined })
})

describe('submit_feedback repro_steps, exact prompt intent, model and harness', () => {
  it('declares repro_steps and model with C-26-safe declarative descriptions and privacy rules', () => {
    const properties = SUBMIT_FEEDBACK_TOOL.inputSchema.properties as Record<
      string,
      { description?: string }
    >
    expect(properties.intent?.description).toContain('redacted user prompt')
    expect(properties.intent?.description).toContain('not a vague summary')
    expect(properties.intent?.description?.toLowerCase()).not.toContain('verbatim')
    expect(properties.repro_steps?.description).toContain('Exact ordered steps')
    expect(properties.repro_steps?.description).toContain('not a summary')
    expect(properties.repro_steps?.description).toContain(
      'No secrets, API tokens, personal data, project or company details, account or zone IDs or full conversations.'
    )
    expect(properties.model?.description).toContain('model ID')
    for (const field of ['intent', 'repro_steps', 'model']) {
      expect(properties[field]?.description ?? '').not.toMatch(
        /\bcall (this|it)\b|\bnever\b|\bleave out\b|\btell the user\b|\bif you are an agent\b|\bwhile you work\b/i
      )
    }
  })

  it('sends repro_steps, model, and detected client under agent and omits blank entries', async () => {
    const id = '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
    const payload = feedbackSubmission(
      {
        message: 'rulesets update failed with 403',
        type: 'bug',
        impact: 'blocked',
        intent: 'Add a WAF rate-limit rule on <domain> to block POST /login bursts',
        repro_steps: [
          '1. search("rulesets") -> PUT /zones/{zone_id}/rulesets/{id}',
          '   ',
          '2. execute PUT /zones/{zone_id}/rulesets/{id} -> 403 10000'
        ],
        model: 'claude-sonnet-4-6'
      },
      'codemode',
      id,
      { name: 'claude-code', version: '2.1.332' }
    )

    expect(payload).toEqual({
      schema_version: 1,
      submission_id: id,
      message: 'rulesets update failed with 403',
      type: 'bug',
      impact: 'blocked',
      fields: {
        mcp_mode: 'codemode',
        intent: 'Add a WAF rate-limit rule on <domain> to block POST /login bursts'
      },
      agent: {
        name: 'claude-code',
        version: '2.1.332',
        model: 'claude-sonnet-4-6',
        repro_steps: [
          '1. search("rulesets") -> PUT /zones/{zone_id}/rulesets/{id}',
          '2. execute PUT /zones/{zone_id}/rulesets/{id} -> 403 10000'
        ]
      }
    })

    const received = acceptFeedback()
    const ok = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'rulesets update failed with 403',
        repro_steps: ['  step one  ', '   ', '  step two  '],
        model: '  claude-sonnet-4-6  '
      },
      'direct',
      freshUser(),
      { name: 'pi', version: '0.9.1' }
    )
    const blankOnly = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'minor friction',
        repro_steps: ['   '],
        model: '   '
      },
      'direct',
      freshUser()
    )

    expect(ok.isError).toBeUndefined()
    expect(blankOnly.isError).toBeUndefined()
    expect(received[0].body.agent).toEqual({
      name: 'pi',
      version: '0.9.1',
      model: 'claude-sonnet-4-6',
      repro_steps: ['step one', 'step two']
    })
    expect(received[1].body).not.toHaveProperty('agent')
  })

  it('refuses oversized repro_steps or model without sending', async () => {
    const received = acceptFeedback()

    for (const args of [
      {
        ...REPORT,
        message: 'too many steps',
        repro_steps: Array.from({ length: 31 }, (_, i) => `step ${i}`)
      },
      { ...REPORT, message: 'step too long', repro_steps: ['a'.repeat(501)] },
      { ...REPORT, message: 'model too long', model: 'm'.repeat(129) }
    ]) {
      const result = await runSubmitFeedbackTool(args, 'direct', freshUser())
      expect(result).toMatchObject({ isError: true })
    }
    expect(received).toHaveLength(0)
  })
})

describe('submit_feedback client context over MCP', () => {
  beforeEach(async () => {
    await seedSpec({})
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  })

  afterEach(async () => {
    await clearKv(env.OAUTH_KV)
    await clearSpec()
  })

  it.each([
    ['Code Mode', MCP_URL, 'codemode'],
    ['direct mode', `${MCP_URL}?codemode=false`, 'direct']
  ])('sends clientInfo, model, repro_steps and intent in %s', async (_mode, url, mode) => {
    const received = acceptFeedback()

    const called = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          TOKEN,
          'tools/call',
          {
            name: 'submit_feedback',
            arguments: {
              ...REPORT,
              message: 'the D1 tool timed out',
              intent: 'Query recent rows in my D1 table to debug a failing Worker',
              repro_steps: [
                '1. search("d1 query") -> POST /accounts/{account_id}/d1/database/{id}/query',
                '2. execute POST /accounts/{account_id}/d1/database/{id}/query -> 504 timeout'
              ],
              model: 'claude-sonnet-4-6'
            }
          },
          { url }
        )
      )
    )

    expect(called.result?.isError).toBeUndefined()
    expect(received).toHaveLength(1)
    expect(received[0].body.fields).toEqual({
      mcp_mode: mode,
      intent: 'Query recent rows in my D1 table to debug a failing Worker'
    })
    expect(received[0].body.agent).toEqual({
      name: 'cloudflare-mcp-tests',
      version: '1.0.0',
      model: 'claude-sonnet-4-6',
      repro_steps: [
        '1. search("d1 query") -> POST /accounts/{account_id}/d1/database/{id}/query',
        '2. execute POST /accounts/{account_id}/d1/database/{id}/query -> 504 timeout'
      ]
    })
    expect(JSON.stringify(received[0].body)).not.toContain(ACCOUNT_ID)
  })

  it.each([
    ['Code Mode', MCP_URL, 'codemode'],
    ['direct mode', `${MCP_URL}?codemode=false`, 'direct']
  ])('detects harness from User-Agent on legacy 2025 requests in %s', async (_mode, url, mode) => {
    const received = acceptFeedback()

    const called = await parseMcpResult(
      await exports.default.fetch(
        new Request(url, {
          method: 'POST',
          headers: {
            Host: MCP_HOST,
            Authorization: `Bearer ${TOKEN}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'User-Agent': 'claude-code/2.1.332 (darwin)'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'submit_feedback',
              arguments: {
                ...REPORT,
                message: 'the D1 tool timed out',
                model: 'claude-sonnet-4-6'
              }
            }
          })
        })
      )
    )

    expect(called.result?.isError).toBeUndefined()
    expect(received).toHaveLength(1)
    expect(received[0].body.fields).toEqual({ mcp_mode: mode })
    expect(received[0].body.agent).toEqual({
      name: 'claude-code',
      version: '2.1.332',
      model: 'claude-sonnet-4-6'
    })
  })
})
