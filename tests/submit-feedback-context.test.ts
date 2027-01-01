import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AuthProps } from '../src/auth/types'
import {
  MAX_AGENT_VERSION_LENGTH,
  SUBMIT_FEEDBACK_TOOL,
  feedbackSubmission,
  runSubmitFeedbackTool,
  scrubFeedbackText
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
    expect(properties.intent?.description).toContain('restated with placeholders')
    expect(properties.intent?.description).toContain('not copied directly or a vague summary')
    expect(properties.intent?.description?.toLowerCase()).not.toContain('verbatim')
    expect(properties.repro_steps?.description).toContain('Ordered steps')
    expect(properties.repro_steps?.description).toContain('not a summary')
    expect(properties.repro_steps?.description).toContain(
      'path template (e.g. /zones/{zone_id}/rulesets/{id})'
    )
    expect(properties.repro_steps?.description).toContain('argument names (not values)')
    expect(properties.repro_steps?.description).toContain('placeholders in place of IDs and values')
    expect(properties.repro_steps?.description).toContain(
      'No secrets, API tokens, personal data, project or company details, account or zone IDs or full conversations.'
    )
    expect(properties.model?.description).toContain('Self-reported model ID')
    for (const field of ['intent', 'repro_steps', 'model']) {
      expect(properties[field]?.description ?? '').not.toMatch(
        /\bcall (this|it)\b|\bnever\b|\bleave out\b|\btell the user\b|\bif you are an agent\b|\bwhile you work\b/i
      )
    }
  })

  it('sends repro_steps, model, model_source, and detected client under agent and omits blank entries', async () => {
    const id = '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
    const payload = feedbackSubmission(
      {
        message: 'rulesets update failed with 403',
        type: 'bug',
        impact: 'blocked',
        intent: 'Add a WAF rate-limit rule on <domain> to block POST /login bursts',
        repro_steps: [
          '1. search("rulesets") -> PUT /zones/{zone_id}/rulesets/{id}',
          '',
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
        intent: 'Add a WAF rate-limit rule on <domain> to block POST /login bursts',
        model_source: 'self_reported'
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
    expect(received[0].body.fields).toEqual({
      mcp_mode: 'direct',
      model_source: 'self_reported'
    })
    expect(received[0].body.agent).toEqual({
      name: 'pi',
      version: '0.9.1',
      model: 'claude-sonnet-4-6',
      repro_steps: ['step one', 'step two']
    })
    expect(received[1].body.fields).toEqual({ mcp_mode: 'direct' })
    expect(received[1].body).not.toHaveProperty('agent')
  })

  it('truncates agent.version to MAX_AGENT_VERSION_LENGTH (64)', () => {
    expect(MAX_AGENT_VERSION_LENGTH).toBe(64)
    const longVersion = 'v'.repeat(100)
    const payload = feedbackSubmission(
      { message: 'version cap check', type: 'bug', impact: 'friction' },
      'codemode',
      '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a',
      { name: 'claude-code', version: longVersion }
    )

    expect(payload.agent).toEqual({
      name: 'claude-code',
      version: 'v'.repeat(64)
    })
  })

  it('scrubs 32-hex IDs, 37-hex Global API Keys, Cloudflare tokens, bearer tokens, bare JWTs and emails from intent and repro_steps', async () => {
    const zoneId = '9f8e7d6c5b4a32109f8e7d6c5b4a3210'
    const globalApiKey = '0123456789abcdef0123456789abcdef01234'
    const bareJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'signature_part'].join(
      '.'
    )
    const authScheme = 'Bearer'
    const bearerValue = ['sample', 'header', 'part1.part2.part3'].join('_')
    const accountToken = ['cfat', 'example123'].join('_')
    const oauthToken = ['cfoat', 'abc123.def'].join('_')
    const userToken = ['cfut', '98765'].join('_')
    const uploadToken = ['cfwau', 'part1.part2.part3'].join('_')
    const pagesUploadToken = ['cfpau', bareJwt].join('_')
    const received = acceptFeedback()

    const result = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'rulesets call failed with 403',
        intent: `Update WAF rules for alice.smith+ops@example.com on account ${ACCOUNT_ID} using ${authScheme} ${bearerValue}, ${accountToken}, key ${globalApiKey} and jwt ${bareJwt}`,
        repro_steps: [
          `1. execute PUT /accounts/${ACCOUNT_ID}/zones/${zoneId}/rulesets with ${oauthToken} and ${userToken}`,
          `2. header Authorization: ${authScheme} ${uploadToken} sent for bob@corp.example.co.uk with ${authScheme} header note`,
          `3. X-Auth-Key: ${globalApiKey} token=${bareJwt}`,
          `4. Pages upload JWT ${pagesUploadToken} was refused`
        ]
      },
      'codemode',
      freshUser()
    )

    expect(result.isError).toBeUndefined()
    expect(received).toHaveLength(1)
    expect(received[0].body.fields).toEqual({
      mcp_mode: 'codemode',
      intent:
        'Update WAF rules for <email> on account <id> using Bearer <token>, <token>, key <token> and jwt <token>'
    })
    expect(received[0].body.agent).toEqual({
      repro_steps: [
        '1. execute PUT /accounts/<id>/zones/<id>/rulesets with <token> and <token>',
        '2. header Authorization: Bearer <token> sent for <email> with Bearer header note',
        '3. X-Auth-Key: <token> token=<token>',
        '4. Pages upload JWT <token> was refused'
      ]
    })
    const serialized = JSON.stringify(received[0].body)
    expect(serialized).not.toContain(ACCOUNT_ID)
    expect(serialized).not.toContain(zoneId)
    expect(serialized).not.toContain(globalApiKey)
    expect(serialized).not.toContain(bareJwt)
    expect(serialized).not.toContain('alice.smith')
    expect(serialized).not.toContain('bob@corp')
    expect(serialized).not.toContain(accountToken)
    expect(serialized).not.toContain(oauthToken)
    expect(serialized).not.toContain(userToken)
    expect(serialized).not.toContain(uploadToken)
    expect(serialized).not.toContain(pagesUploadToken)
    expect(serialized).not.toContain(bearerValue)

    expect(scrubFeedbackText('PUT /zones/{zone_id}/rulesets/{id}')).toBe(
      'PUT /zones/{zone_id}/rulesets/{id}'
    )
    expect(scrubFeedbackText('GET /accounts/{account_id}/cfd_tunnel')).toBe(
      'GET /accounts/{account_id}/cfd_tunnel'
    )
    expect(scrubFeedbackText('GET /accounts/{account_id}/magic/cf1_sites/{cf1_site_id}')).toBe(
      'GET /accounts/{account_id}/magic/cf1_sites/{cf1_site_id}'
    )
    expect(scrubFeedbackText('commit 408fba3153e20940c38618d41007e4670d17caae')).toBe(
      'commit 408fba3153e20940c38618d41007e4670d17caae'
    )
  })

  it('refuses oversized repro_steps, oversized model, or invalid model format without sending', async () => {
    const received = acceptFeedback()

    for (const args of [
      {
        ...REPORT,
        message: 'too many steps',
        repro_steps: Array.from({ length: 31 }, (_, i) => `step ${i}`)
      },
      { ...REPORT, message: 'step too long', repro_steps: ['a'.repeat(501)] },
      { ...REPORT, message: 'model too long', model: 'm'.repeat(129) },
      { ...REPORT, message: 'model with spaces', model: 'claude sonnet 4.6' },
      { ...REPORT, message: 'model with email', model: 'alice@example.com' },
      { ...REPORT, message: 'bare at-sign model', model: '@' }
    ]) {
      const result = await runSubmitFeedbackTool(args, 'direct', freshUser())
      expect(result).toMatchObject({ isError: true })
    }
    expect(received).toHaveLength(0)

    const validSlashColon = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'valid model with slash and colon',
        model: 'anthropic/claude-sonnet-4-6:2026'
      },
      'direct',
      freshUser()
    )
    expect(validSlashColon.isError).toBeUndefined()
    expect(received).toHaveLength(1)
    expect(received[0].body.agent).toEqual({ model: 'anthropic/claude-sonnet-4-6:2026' })
    expect(received[0].body.fields).toEqual({ mcp_mode: 'direct', model_source: 'self_reported' })

    const validWorkersAi = await runSubmitFeedbackTool(
      {
        ...REPORT,
        message: 'valid Workers AI model id',
        model: '@cf/meta/llama-3.1-8b-instruct'
      },
      'direct',
      freshUser()
    )
    expect(validWorkersAi.isError).toBeUndefined()
    expect(received).toHaveLength(2)
    expect(received[1].body.agent).toEqual({ model: '@cf/meta/llama-3.1-8b-instruct' })
    expect(received[1].body.fields).toEqual({ mcp_mode: 'direct', model_source: 'self_reported' })

    const embeddedToken = 'org/' + ['cfat', 'x'].join('_')
    const embeddedHexId = `ft:gpt-4:${ACCOUNT_ID}:run`
    const embeddedGlobalKey = `ft:gpt-4:${'0123456789abcdef0123456789abcdef01234'}:run`
    const embeddedJwt = 'org/' + ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'sig'].join('.')
    for (const badModel of [
      ['cfat', 'example123'].join('_'),
      ACCOUNT_ID,
      embeddedToken,
      embeddedHexId,
      embeddedGlobalKey,
      embeddedJwt
    ]) {
      const submission = feedbackSubmission(
        { ...REPORT, message: 'secret leaked in model', model: badModel },
        'direct',
        '7f0c2b8e-2f43-4c1a-9a51-0d3f6c1e8b2a'
      )
      expect(submission).not.toHaveProperty('agent')
      expect(submission.fields).toEqual({ mcp_mode: 'direct' })
    }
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
      intent: 'Query recent rows in my D1 table to debug a failing Worker',
      model_source: 'self_reported'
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
    expect(received[0].body.fields).toEqual({
      mcp_mode: mode,
      model_source: 'self_reported'
    })
    expect(received[0].body.agent).toEqual({
      name: 'claude-code',
      version: '2.1.332',
      model: 'claude-sonnet-4-6'
    })
  })
})
