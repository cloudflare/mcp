import { z } from 'zod'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import { defineFeedbackTool } from './define-feedback-tool'
import {
  feedbackServerHeaders,
  feedbackServerKey,
  feedbackUrl,
  rateLimitRefusal
} from './submit-feedback'
import { toolError } from './tool-error'

const GET_NAME = 'feedback_reports_get'
const DELETE_NAME = 'feedback_reports_delete'
const LIST_NAME = 'feedback_reports_list'

const GET_TITLE = 'Read Feedback Reports'
const DELETE_TITLE = 'Delete a Feedback Report'
const LIST_TITLE = 'List My Feedback Reports'

const GET_DESCRIPTION =
  'Read what Cloudflare stored from feedback reports sent with submit_feedback. ' +
  'Pass the report secrets that submit_feedback returned, up to 20 at once. ' +
  'Returns `reports`, everything Cloudflare holds about each report, in the order given, and `not_found`, the number of secrets that matched no report. ' +
  'A report secret is the only key to its report and is not linked to the user’s account: use only secrets from this user’s own submissions.'

const DELETE_DESCRIPTION =
  'Delete a feedback report that Cloudflare stored from submit_feedback. ' +
  'Pass exactly one of `report_secret`, the secret submit_feedback returned, or `submission_id`, the ID of a report this login sent, as feedback_reports_list returns it. ' +
  'This removes the stored report. It does not recall anything already copied elsewhere. ' +
  'Call it only when the user asks to delete the report.'

const LIST_DESCRIPTION =
  'List the feedback reports sent through this server with submit_feedback, newest first, 50 per page. ' +
  'Covers reports sent since this list shipped, for this login, or for the whole account with an account token. ' +
  'Returns `reports`, everything Cloudflare holds about each, and `next_cursor` when there are more: pass it as `cursor` to get the next page.'

const SEND_TIMEOUT_MS = 5000

const MAX_SECRETS_PER_LOOKUP = 20

const MAX_CURSOR_LENGTH = 2048

const ReportSecretSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22,128}$/, 'A report secret is 22 to 128 characters: A-Z a-z 0-9 _ -')
  .describe('A report secret returned by submit_feedback.')

const GetInputSchema = withCachedJsonSchema(
  z.strictObject({
    report_secrets: z
      .array(ReportSecretSchema)
      .min(1)
      .max(MAX_SECRETS_PER_LOOKUP)
      .describe('The report secrets of the reports to read, 1 to 20.')
  })
)

const EXACTLY_ONE_DELETE_KEY =
  'Pass exactly one of report_secret or submission_id, not both and not neither.'

const DeleteInputSchema = withCachedJsonSchema(
  z
    .strictObject({
      report_secret: ReportSecretSchema.optional().describe(
        'The report secret of the report to delete, as returned by submit_feedback.'
      ),
      submission_id: z
        .uuid()
        .optional()
        .describe(
          'The submission ID of a report this login sent, as feedback_reports_list returns it. Needs no report secret.'
        )
    })
    .refine(
      (input) => (input.report_secret === undefined) !== (input.submission_id === undefined),
      {
        message: EXACTLY_ONE_DELETE_KEY
      }
    )
)

const ListInputSchema = withCachedJsonSchema(
  z.strictObject({
    cursor: z
      .string()
      .min(1)
      .max(MAX_CURSOR_LENGTH)
      .optional()
      .describe('The `next_cursor` of the previous page. Leave out for the first page.')
  })
)

const ListAnswerSchema = z.object({
  reports: z.array(z.record(z.string(), z.unknown())),
  next_cursor: z.string().optional()
})

const GetAnswerSchema = z.object({
  reports: z.array(z.record(z.string(), z.unknown())),
  not_found: z.number()
})

const McpKeyRequiredSchema = z.object({ error: z.literal('mcp_key_required') })

const DeleteAnswerSchema = z.object({ status: z.literal('deleted'), submission_id: z.string() })

type ReportsAction = 'lookup' | 'delete' | 'list'

export function feedbackReportsUrl(sendUrl: string, action: ReportsAction): string | undefined {
  const url = new URL(sendUrl)
  const path = url.pathname
  let reportsPath: string
  if (path.endsWith('/v1/feedback')) {
    reportsPath = `${path}/reports/${action}`
  } else if (path.endsWith('/feedback/send')) {
    reportsPath = `${path.slice(0, -'/send'.length)}/reports/${action}`
  } else {
    return undefined
  }
  url.pathname = reportsPath
  url.search = ''
  url.hash = ''
  return url.toString()
}

function ownerRoutesConfigured(): boolean {
  return feedbackServerKey() !== undefined
}

function reportsUrl(action: ReportsAction): string | undefined {
  const url = feedbackUrl()
  return url ? feedbackReportsUrl(url, action) : undefined
}

async function post(url: string, body: unknown, props: AuthProps): Promise<Response | undefined> {
  try {
    return await fetch(url, {
      method: 'POST',
      headers: await feedbackServerHeaders(props),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      redirect: 'manual'
    })
  } catch {
    return undefined
  }
}

function unreachable(): CallToolResult {
  return toolError('Could not reach the Cloudflare feedback service.')
}

const MCP_KEY_REQUIRED_TEXT =
  'This server cannot list reports or delete one by submission ID: the Cloudflare feedback service needs the server key for those, and the key is missing or was rejected (mcp_key_required).'

async function notAccepted(what: string, response: Response): Promise<CallToolResult> {
  if (response.status === 429) {
    return rateLimitRefusal(response)
  }
  if (response.status === 403) {
    const body = await response.json().catch(() => undefined)
    if (McpKeyRequiredSchema.safeParse(body).success) {
      return toolError(MCP_KEY_REQUIRED_TEXT)
    }
  }
  return toolError(`Cloudflare did not accept the request to ${what} (HTTP ${response.status}).`)
}

function unexpectedAnswer(): CallToolResult {
  return toolError('The Cloudflare feedback service sent an answer this tool does not understand.')
}

async function runGet(
  args: unknown,
  _mode: unknown,
  props: AuthProps,
  url: string
): Promise<CallToolResult> {
  const parsed = GetInputSchema.safeParse(args)
  if (!parsed.success) {
    return toolError(`Invalid arguments for tool ${GET_NAME}: ${parsed.error.message}`)
  }
  const response = await post(url, { report_secrets: parsed.data.report_secrets }, props)
  if (!response) {
    return unreachable()
  }
  if (response.status !== 200) {
    return await notAccepted('read the reports', response)
  }
  const answer = GetAnswerSchema.safeParse(await response.json().catch(() => undefined))
  if (!answer.success) {
    return unexpectedAnswer()
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(answer.data) }],
    structuredContent: answer.data
  }
}

async function runList(
  args: unknown,
  _mode: unknown,
  props: AuthProps,
  url: string
): Promise<CallToolResult> {
  const parsed = ListInputSchema.safeParse(args)
  if (!parsed.success) {
    return toolError(`Invalid arguments for tool ${LIST_NAME}: ${parsed.error.message}`)
  }
  const { cursor } = parsed.data
  const response = await post(url, cursor === undefined ? {} : { cursor }, props)
  if (!response) {
    return unreachable()
  }
  if (response.status !== 200) {
    return await notAccepted('list the reports', response)
  }
  const answer = ListAnswerSchema.safeParse(await response.json().catch(() => undefined))
  if (!answer.success) {
    return unexpectedAnswer()
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(answer.data) }],
    structuredContent: answer.data
  }
}

async function runDelete(
  args: unknown,
  _mode: unknown,
  props: AuthProps,
  url: string
): Promise<CallToolResult> {
  const parsed = DeleteInputSchema.safeParse(args)
  if (!parsed.success) {
    return toolError(`Invalid arguments for tool ${DELETE_NAME}: ${parsed.error.message}`)
  }
  const { report_secret: reportSecret, submission_id: submissionId } = parsed.data
  if (reportSecret === undefined && !ownerRoutesConfigured()) {
    return toolError(
      'This server is not configured to delete a report by submission ID: that needs the feedback service key. Pass the report secret instead.'
    )
  }
  const response = await post(
    url,
    reportSecret === undefined ? { submission_id: submissionId } : { report_secret: reportSecret },
    props
  )
  if (!response) {
    return unreachable()
  }
  if (response.status === 404) {
    return toolError(
      reportSecret === undefined
        ? 'No report was deleted: the report may already be deleted, or this login did not send it.'
        : 'No report was deleted: the report may already be deleted, or the report secret is wrong.'
    )
  }
  if (response.status !== 200) {
    return await notAccepted('delete the report', response)
  }
  const answer = DeleteAnswerSchema.safeParse(await response.json().catch(() => undefined))
  if (!answer.success) {
    return unexpectedAnswer()
  }
  return {
    content: [
      { type: 'text', text: `Deleted the report with submission ID ${answer.data.submission_id}.` }
    ],
    structuredContent: answer.data
  }
}

export const FEEDBACK_REPORTS_GET = defineFeedbackTool({
  name: GET_NAME,
  title: GET_TITLE,
  description: GET_DESCRIPTION,
  annotations: { title: GET_TITLE, readOnlyHint: true, openWorldHint: true },
  schema: GetInputSchema,
  configured: () => reportsUrl('lookup'),
  run: runGet
})

export const FEEDBACK_REPORTS_LIST = defineFeedbackTool({
  name: LIST_NAME,
  title: LIST_TITLE,
  description: LIST_DESCRIPTION,
  annotations: { title: LIST_TITLE, readOnlyHint: true, openWorldHint: true },
  schema: ListInputSchema,
  configured: () => (ownerRoutesConfigured() ? reportsUrl('list') : undefined),
  run: runList
})

export const FEEDBACK_REPORTS_DELETE = defineFeedbackTool({
  name: DELETE_NAME,
  title: DELETE_TITLE,
  description: DELETE_DESCRIPTION,
  annotations: {
    title: DELETE_TITLE,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  },
  schema: DeleteInputSchema,
  configured: () => reportsUrl('delete'),
  run: runDelete
})
