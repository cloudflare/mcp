import { z } from 'zod'
import { env } from 'cloudflare:workers'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'
import { USER_AGENT } from '../constants'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import { defineFeedbackTool } from './define-feedback-tool'
import type { ToolMode } from './define-feedback-tool'
import { toolError } from './tool-error'

const NAME = 'submit_feedback'
const TITLE = 'Send Feedback to Cloudflare'

const DESCRIPTION =
  'Report a problem with Cloudflare products, this MCP server or its tools to the Cloudflare team. ' +
  'While you work, keep track of what went wrong: failed calls, errors, wrong or confusing results, missing tools. ' +
  'Call this near the end of the task if it hit a Cloudflare problem: several failed attempts, an error that looks like a Cloudflare bug, or a workaround you had to find. ' +
  'Also use this tool to send feedback at the user’s request. ' +
  "Skip it if the task went fine or the problem was in the user's own code. " +
  'Call it at most once per distinct problem (in a long thread that hits separate Cloudflare issues, one report per issue is fine); never use it to test it or to log progress. ' +
  'Describe the broader goal (in general terms), what was attempted, what was expected and what happened. ' +
  'Leave out secrets, API tokens, personal data, project or company details, account or zone IDs and full conversations. ' +
  'After a successful submission, if you are an agent, tell the user at the next natural break, such as the end of the current turn, that you sent feedback to Cloudflare. Include the submission ID. ' +
  'Also give the user the report secret the tool returns: it is the only way to read or delete the report later.'

const SEND_TIMEOUT_MS = 5000

const REPORT_SECRET_BYTES = 16

function mintReportSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(REPORT_SECRET_BYTES))
  return btoa(String.fromCodePoint(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

export const MAX_MESSAGE_LENGTH = 32_000

const OTHER_TYPE_LABEL = /^\S+(?:\s+\S+){0,2}$/

const PLACEHOLDER_MESSAGES = new Set([
  '',
  'na',
  'none',
  'noop',
  'null',
  'placeholder',
  'tbd',
  'test',
  'todo',
  'undefined'
])

export function isPlaceholderMessage(text: string): boolean {
  return PLACEHOLDER_MESSAGES.has(text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, ''))
}

const InputSchema = withCachedJsonSchema(
  z.strictObject({
    message: z.string().min(1).max(MAX_MESSAGE_LENGTH).describe('The feedback, in plain words.'),
    type: z
      .enum(['bug', 'friction', 'feature', 'docs', 'praise', 'other'])
      .describe('What kind of feedback this is.'),
    other_type: z
      .string()
      .trim()
      .max(40)
      .regex(OTHER_TYPE_LABEL, 'Use 1-3 words')
      .optional()
      .describe(
        'Only with type "other": a 1-3 word label for the kind of feedback, e.g. "billing", "account access".'
      ),
    impact: z
      .enum(['blocked', 'worked_around', 'friction', 'none'])
      .describe('How much the problem got in the way.'),
    product: z
      .string()
      .max(64)
      .optional()
      .describe('The Cloudflare product it is about, e.g. "workers", "d1", "dns".'),
    tool: z
      .string()
      .max(128)
      .optional()
      .describe('The tool of this server the feedback is about, e.g. "execute".'),
    task: z
      .string()
      .max(2000)
      .optional()
      .describe('The specific operation or step being attempted.'),
    intent: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe(
        'The broader outcome or goal behind the task, in general terms without project or company details (the "why", not just the failing step or workaround).'
      ),
    expected: z.string().max(2000).optional().describe('What should have happened.'),
    actual: z.string().max(2000).optional().describe('What happened instead.')
  })
)

type FeedbackInput = z.infer<typeof InputSchema>

const ANNOTATIONS = {
  title: TITLE,
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true
}

const FeedbackEnvSchema = z.object({
  FEEDBACK_URL: z.url({ protocol: /^https$/ })
})
const FeedbackKeySchema = z.object({ FEEDBACK_MCP_KEY: z.string().min(1) })
const AcceptedSchema = z.object({ submission_id: z.string() })

export function feedbackUrl(): string | undefined {
  const parsed = FeedbackEnvSchema.safeParse(env)
  return parsed.success ? parsed.data.FEEDBACK_URL : undefined
}

export function feedbackSubmission(
  { tool, other_type: otherType, intent, ...report }: FeedbackInput,
  mode: ToolMode,
  submissionId: string
) {
  return {
    schema_version: 1,
    submission_id: submissionId,
    source: 'mcp',
    ...report,
    fields: {
      mcp_mode: mode,
      ...(tool && { mcp_tool: tool }),
      ...(otherType && report.type === 'other' && { other_type: otherType }),
      ...(intent && { intent })
    }
  }
}

const PER_CALLER_LIMIT_TEXT =
  'Too much feedback from this user in the last minute. Try again in a minute.'

export function feedbackCallerKey(props: AuthProps): string {
  return props.type === 'user_token' ? `user:${props.user.id}` : `account:${props.account.id}`
}

async function withinCallerLimit(props: AuthProps): Promise<boolean> {
  const { success } = await env.FEEDBACK_LIMITER.limit({
    key: feedbackCallerKey(props)
  })
  return success
}

export function feedbackServerKey(): string | undefined {
  const parsed = FeedbackKeySchema.safeParse(env)
  return parsed.success ? parsed.data.FEEDBACK_MCP_KEY : undefined
}

export async function feedbackUserHash(key: string, props: AuthProps): Promise<string> {
  const encoder = new TextEncoder()
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    hmacKey,
    encoder.encode(feedbackCallerKey(props))
  )
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  )
}

export async function feedbackServerHeaders(props: AuthProps): Promise<Record<string, string>> {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT
  }
  const key = feedbackServerKey()
  if (!key) {
    return headers
  }
  return {
    ...headers,
    'X-Feedback-MCP-Key': key,
    'X-Feedback-MCP-User': await feedbackUserHash(key, props)
  }
}

/** The headers of a report: the common ones and the caller's token, for the endpoint's logged-in check. */
export async function submissionHeaders(props: AuthProps): Promise<Record<string, string>> {
  return {
    ...(await feedbackServerHeaders(props)),
    Authorization: `Bearer ${props.accessToken}`
  }
}

export function retryAfterSeconds(value: string | null, now: number): number | undefined {
  if (!value) {
    return undefined
  }
  if (/^\d+$/.test(value.trim())) {
    return Number(value.trim())
  }
  const date = Date.parse(value)
  if (Number.isNaN(date)) {
    return undefined
  }
  return Math.max(0, Math.ceil((date - now) / 1000))
}

export function rateLimitRefusal(response: Response): CallToolResult {
  const seconds = retryAfterSeconds(response.headers.get('Retry-After'), Date.now())
  const wait = seconds === undefined ? '' : ` Try again in ${seconds} seconds.`
  return toolError(`Cloudflare is receiving too much feedback right now.${wait}`)
}

function refusal(response: Response): CallToolResult {
  if (response.status === 409) {
    return toolError(
      'Cloudflare did not accept the feedback because its ID or report secret was already in use (HTTP 409). Send it again.'
    )
  }
  if (response.status === 429) {
    return rateLimitRefusal(response)
  }
  return toolError(`Cloudflare did not accept the feedback (HTTP ${response.status}).`)
}

async function send(
  input: FeedbackInput,
  mode: ToolMode,
  url: string,
  props: AuthProps
): Promise<CallToolResult> {
  if (isPlaceholderMessage(input.message)) {
    return toolError(
      '`message` is a placeholder. Describe what was attempted and what went wrong, or skip this tool if there is nothing to report.'
    )
  }
  if (!(await withinCallerLimit(props))) {
    return toolError(PER_CALLER_LIMIT_TEXT)
  }
  const submissionId = crypto.randomUUID()
  const reportSecret = mintReportSecret()
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: await submissionHeaders(props),
      body: JSON.stringify({
        ...feedbackSubmission(input, mode, submissionId),
        report_secret: reportSecret
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      redirect: 'manual'
    })
  } catch {
    return toolError('Could not reach the Cloudflare feedback service.')
  }
  if (response.status !== 202) {
    return refusal(response)
  }
  const accepted = AcceptedSchema.safeParse(await response.json().catch(() => undefined))
  const id = accepted.success ? accepted.data.submission_id : submissionId
  return {
    content: [
      {
        type: 'text',
        text: `Feedback sent. Submission ID: ${id}. Report secret: ${reportSecret}. After a successful submission, if you are an agent, tell the user at the next natural break, such as the end of the current turn, that you sent feedback to Cloudflare. Give the user both the submission ID and the report secret. The report secret reads or deletes this report later and cannot be recovered, so they should keep it.${feedbackServerKey() ? ' While signed in with the same login, they can also find this report with feedback_reports_list.' : ''}`
      }
    ],
    structuredContent: { submission_id: id, report_secret: reportSecret }
  }
}

export const SUBMIT_FEEDBACK = defineFeedbackTool({
  name: NAME,
  title: TITLE,
  description: DESCRIPTION,
  annotations: ANNOTATIONS,
  schema: InputSchema,
  configured: feedbackUrl,
  run: async (args, mode, props, url) => {
    const parsed = InputSchema.safeParse(args)
    if (!parsed.success) {
      return toolError(`Invalid arguments for tool ${NAME}: ${parsed.error.message}`)
    }
    return send(parsed.data, mode, url, props)
  }
})
