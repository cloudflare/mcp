import { z } from 'zod'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import { defineFeedbackTool } from './define-feedback-tool'
import { feedbackServerHeaders, feedbackUrl, rateLimitRefusal } from './submit-feedback'
import { toolError } from './tool-error'

const GET_NAME = 'feedback_reports_get'
const DELETE_NAME = 'feedback_reports_delete'

const GET_TITLE = 'Read Feedback Reports'
const DELETE_TITLE = 'Delete a Feedback Report'

const GET_DESCRIPTION =
  'Read what Cloudflare stored from feedback reports sent with submit_feedback. ' +
  'Pass the report secrets that submit_feedback returned, up to 20 at once. ' +
  'Returns `reports`, everything Cloudflare holds about each report, in the order given, and `not_found`, the number of secrets that matched no report. ' +
  'A report secret is the only key to its report and is not linked to the user’s account: use only secrets from this user’s own submissions.'

const DELETE_DESCRIPTION =
  'Delete a feedback report that Cloudflare stored from submit_feedback, with its report secret. ' +
  'This removes the stored report. It does not recall anything already copied elsewhere. ' +
  'Call it only when the user asks to delete the report.'

const SEND_TIMEOUT_MS = 5000

const MAX_SECRETS_PER_LOOKUP = 20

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

const DeleteInputSchema = withCachedJsonSchema(
  z.strictObject({
    report_secret: ReportSecretSchema.describe(
      'The report secret of the report to delete, as returned by submit_feedback.'
    )
  })
)

const GetAnswerSchema = z.object({
  reports: z.array(z.record(z.string(), z.unknown())),
  not_found: z.number()
})

const DeleteAnswerSchema = z.object({ status: z.literal('deleted'), submission_id: z.string() })

type ReportsAction = 'lookup' | 'delete'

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

function notAccepted(what: string, response: Response): CallToolResult {
  if (response.status === 429) {
    return rateLimitRefusal(response)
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
    return notAccepted('read the reports', response)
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
  const response = await post(url, { report_secret: parsed.data.report_secret }, props)
  if (!response) {
    return unreachable()
  }
  if (response.status === 404) {
    return toolError(
      'No report was deleted: the report may already be deleted, or the report secret is wrong.'
    )
  }
  if (response.status !== 200) {
    return notAccepted('delete the report', response)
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
