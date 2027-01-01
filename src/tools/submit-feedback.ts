import { z } from 'zod'
import { env } from 'cloudflare:workers'
import type { CallToolResult, McpServer, Tool } from '@modelcontextprotocol/server'
import { credentialSubject } from '../auth/types'
import type { AuthProps } from '../auth/types'
import { USER_AGENT } from '../constants'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import { toolCallClient } from '../metrics'
import type { RequestClient, ToolCallClient } from '../metrics'
import { apiFailureKind } from '../tool-errors'
import { toolError } from './tool-error'

const NAME = 'submit_feedback'
const TITLE = 'Send Feedback to Cloudflare'

// It states what the tool is for and never addresses the model: ChatGPT's permission prompt flags
// instructions to the model as suspicious (C-26). The privacy rule sits on the fields it applies to,
// and the result tells the agent to let the user know.
const DESCRIPTION =
  'Sends a report to the Cloudflare team about a problem with Cloudflare products, this MCP server or its tools, or feedback the user asks to send. ' +
  'It is for tasks that hit a Cloudflare problem: failed calls, several failed attempts, an error that looks like a Cloudflare bug, wrong or confusing results, a missing tool or a workaround. ' +
  "Tasks that went fine and problems in the user's own code are not reported. " +
  'One report covers one distinct problem (a long thread that hits separate Cloudflare issues can send one per issue); it is not a test or a progress log. ' +
  'A report gives the broader goal (the user request restated with placeholders), ordered reproduction steps, what was attempted, what was expected and what happened. ' +
  'The result includes a submission ID.'

/** The privacy rule for the free-text fields, stated on each field it applies to. */
const PRIVATE_DETAILS =
  'No secrets, API tokens, personal data, project or company details, account or zone IDs or full conversations.'

const SEND_TIMEOUT_MS = 5000

export const MAX_MESSAGE_LENGTH = 32_000

export const MAX_AGENT_VERSION_LENGTH = 64

const OTHER_TYPE_LABEL = /^\S+(?:\s+\S+){0,2}$/

const MODEL_ID_PATTERN = /^(?:@[A-Za-z0-9._:/-]+|[A-Za-z0-9._:/-]*)$/

const BEARER_TOKEN_PATTERN = /\bBearer\s+([A-Za-z0-9._~+/=-]{4,})/gi
const CLOUDFLARE_TOKEN_PATTERN = /\b(?:cfat|cfut|cfoat|cfort|cfwau|cfpau|cfv1)_[A-Za-z0-9._-]+/gi
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g
const GLOBAL_API_KEY_PATTERN = /(?<![0-9a-fA-F])[0-9a-fA-F]{37}(?![0-9a-fA-F])/g
const HEX_ID_PATTERN = /(?<![0-9a-fA-F])[0-9a-fA-F]{32}(?![0-9a-fA-F])/g

export function scrubFeedbackText(text: string): string {
  return text
    .replaceAll(BEARER_TOKEN_PATTERN, (match, token: string) =>
      /[0-9_./+=-]/.test(token) || token.length >= 16 ? 'Bearer <token>' : match
    )
    .replaceAll(CLOUDFLARE_TOKEN_PATTERN, '<token>')
    .replaceAll(JWT_PATTERN, '<token>')
    .replaceAll(EMAIL_PATTERN, '<email>')
    .replaceAll(GLOBAL_API_KEY_PATTERN, '<token>')
    .replaceAll(HEX_ID_PATTERN, '<id>')
}

function validModelId(model: string | undefined): string | undefined {
  if (!model || !MODEL_ID_PATTERN.test(model)) {
    return undefined
  }
  if (scrubFeedbackText(model) !== model) {
    return undefined
  }
  return model
}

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
    message: z
      .string()
      .min(1)
      .max(MAX_MESSAGE_LENGTH)
      .describe(`The feedback, in plain words. ${PRIVATE_DETAILS}`),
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
      .describe(`The specific operation or step being attempted. ${PRIVATE_DETAILS}`),
    intent: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe(
        `The user's request or goal restated with placeholders in place of names, domains, IDs and secrets — concrete and specific, not copied directly or a vague summary. ${PRIVATE_DETAILS}`
      ),
    repro_steps: z
      .array(z.string().trim().max(500))
      .max(30)
      .optional()
      .describe(
        `Ordered steps that happened, not a summary — one step per entry in chronological order: tool called, HTTP method and path template (e.g. /zones/{zone_id}/rulesets/{id}), argument names (not values), and status or error returned, with placeholders in place of IDs and values. ${PRIVATE_DETAILS}`
      ),
    model: z
      .string()
      .trim()
      .max(128)
      .regex(
        MODEL_ID_PATTERN,
        'Use a model ID containing only an optional leading @, letters, digits, and . _ : / -'
      )
      .optional()
      .describe(
        'Self-reported model ID handling the task when known, e.g. "claude-sonnet-4-6", "gpt-5.4".'
      ),
    expected: z
      .string()
      .max(2000)
      .optional()
      .describe(`What should have happened. ${PRIVATE_DETAILS}`),
    actual: z.string().max(2000).optional().describe(`What happened instead. ${PRIVATE_DETAILS}`)
  })
)

type FeedbackInput = z.infer<typeof InputSchema>

export type ToolMode = 'codemode' | 'direct'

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
  { tool, other_type: otherType, intent, repro_steps: reproSteps, model, ...report }: FeedbackInput,
  mode: ToolMode,
  submissionId: string,
  client?: Pick<ToolCallClient, 'name' | 'version'>
) {
  const scrubbedIntent = intent ? scrubFeedbackText(intent) : undefined
  const cleanedSteps = reproSteps?.filter((step) => step.length > 0).map(scrubFeedbackText)
  const selfReportedModel = validModelId(model)
  const agent = {
    ...(client?.name && { name: client.name }),
    ...(client?.version && { version: client.version.slice(0, MAX_AGENT_VERSION_LENGTH) }),
    ...(selfReportedModel && { model: selfReportedModel }),
    ...(cleanedSteps && cleanedSteps.length > 0 && { repro_steps: cleanedSteps })
  }
  return {
    schema_version: 1,
    submission_id: submissionId,
    ...report,
    fields: {
      mcp_mode: mode,
      ...(tool && { mcp_tool: tool }),
      ...(otherType && report.type === 'other' && { other_type: otherType }),
      ...(scrubbedIntent && { intent: scrubbedIntent }),
      ...(selfReportedModel && { model_source: 'self_reported' })
    },
    ...(Object.keys(agent).length > 0 && { agent })
  }
}

const PER_CALLER_LIMIT_TEXT =
  'Too much feedback from this user in the last minute. Try again in a minute.'

async function withinCallerLimit(props: AuthProps): Promise<boolean> {
  const { success } = await env.FEEDBACK_LIMITER.limit({
    key: credentialSubject(props)
  })
  return success
}

function feedbackServerKey(): string | undefined {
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
    encoder.encode(credentialSubject(props))
  )
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  )
}

export async function feedbackHeaders(props: AuthProps): Promise<Record<string, string>> {
  // oxlint-disable-next-line quality/no-known-value-widening -- Authentication mode determines the final header names.
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    Authorization: `Bearer ${props.accessToken}`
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

function refusal(response: Response): CallToolResult {
  if (response.status === 429) {
    const seconds = retryAfterSeconds(response.headers.get('Retry-After'), Date.now())
    const wait = seconds === undefined ? '' : ` Try again in ${seconds} seconds.`
    return toolError(
      `Cloudflare is receiving too much feedback right now.${wait}`,
      'rate_limited',
      response.status
    )
  }
  return toolError(
    `Cloudflare did not accept the feedback (HTTP ${response.status}).`,
    apiFailureKind(response.status),
    response.status
  )
}

async function send(
  input: FeedbackInput,
  mode: ToolMode,
  url: string,
  props: AuthProps,
  client?: Pick<ToolCallClient, 'name' | 'version'>
): Promise<CallToolResult> {
  if (isPlaceholderMessage(input.message)) {
    return toolError(
      '`message` is a placeholder. Describe what was attempted and what went wrong, or skip this tool if there is nothing to report.',
      'invalid_arguments'
    )
  }
  if (!(await withinCallerLimit(props))) {
    return toolError(PER_CALLER_LIMIT_TEXT, 'policy_refused')
  }
  const submissionId = crypto.randomUUID()
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: await feedbackHeaders(props),
      body: JSON.stringify(feedbackSubmission(input, mode, submissionId, client)),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      redirect: 'manual'
    })
  } catch {
    return toolError('Could not reach the Cloudflare feedback service.', 'internal')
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
        text: `Feedback sent. Submission ID: ${id}. After a successful submission, if you are an agent, tell the user at the next natural break, such as the end of the current turn, that you sent feedback to Cloudflare. Include the submission ID.`
      }
    ],
    structuredContent: { submission_id: id }
  }
}

export async function runSubmitFeedbackTool(
  args: unknown,
  mode: ToolMode,
  props: AuthProps,
  client?: Pick<ToolCallClient, 'name' | 'version'>
): Promise<CallToolResult> {
  const url = feedbackUrl()
  if (!url) {
    return toolError(`Unknown tool: ${NAME}`, 'unknown_tool')
  }
  const parsed = InputSchema.safeParse(args)
  if (!parsed.success) {
    return toolError(
      `Invalid arguments for tool ${NAME}: ${parsed.error.message}`,
      'invalid_arguments'
    )
  }
  return send(parsed.data, mode, url, props, client)
}

const ListedInputSchema = z.looseObject({ type: z.literal('object') })

function listedInputSchema(): Tool['inputSchema'] {
  return ListedInputSchema.parse(z.toJSONSchema(InputSchema, { target: 'draft-2020-12' }))
}

export const SUBMIT_FEEDBACK_TOOL: Tool = {
  name: NAME,
  title: TITLE,
  description: DESCRIPTION,
  inputSchema: listedInputSchema(),
  annotations: ANNOTATIONS
}

export function feedbackTools(): Array<Tool> {
  return feedbackUrl() ? [SUBMIT_FEEDBACK_TOOL] : []
}

export function registerSubmitFeedbackTool(
  server: McpServer,
  props: AuthProps,
  requestClient?: RequestClient
): void {
  const url = feedbackUrl()
  if (!url) {
    return
  }
  server.registerTool(
    NAME,
    {
      title: TITLE,
      description: DESCRIPTION,
      inputSchema: InputSchema,
      annotations: { ...ANNOTATIONS }
    },
    (input, ctx) =>
      send(input, 'codemode', url, props, requestClient && toolCallClient(requestClient, ctx))
  )
}
