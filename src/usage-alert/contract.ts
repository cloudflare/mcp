/**
 * `usage_alert`: one tool for an email when a usage number passes a line.
 * `metric` names the number and its window together, so a combination that
 * doesn't exist (R2 storage over 7 days) can't be asked for. Pure: the view
 * imports nothing from here, but nothing here may reach server code either.
 */
import { z } from 'zod'
import { READ_ONLY, thresholdAlertInput } from '../threshold-alert/contract'
import { HISTORY_DAYS } from '../threshold-alert/history'
import {
  WorkersMonthPreviewSchema,
  WorkersWeekPreviewSchema
} from '../workers-usage-alert/contract'
import { R2StorageAlertPreviewSchema } from '../r2-storage-alert/contract'

/** The shared threshold view, at the tool's own URI so a host that caches by URI never mixes cards. */
export const USAGE_ALERT_RESOURCE_URI = 'ui://cloudflare/usage-alert.html'

/** Each number `usage_alert` watches, with its window; a result's `kind` is `usage_alert:<metric>`. */
export const USAGE_METRICS = [
  'workers_requests_last_7_days',
  'workers_requests_billing_period',
  'r2_storage_billing_period'
] as const
export type UsageMetric = (typeof USAGE_METRICS)[number]

const base = thresholdAlertInput(
  'Where to start the threshold, in the metric’s unit, when the user named a number: Workers requests (50M is 50000000), or for R2 storage average bytes in a billing period (decimal: 1 TB is 1000000000000). Otherwise the App suggests one.',
  HISTORY_DAYS
)
export const UsageAlertInputSchema = z.strictObject({
  metric: z
    .enum(USAGE_METRICS)
    .describe(
      'The number to watch. `workers_requests_last_7_days`: Workers requests in any rolling 7 days, for traffic clearly bigger than normal (an hourly monitor). `workers_requests_billing_period`: billed Workers requests in the current billing period (a Usage Based Billing notification). `r2_storage_billing_period`: billed R2 Standard storage in the billing period, the average of each day’s peak (a Usage Based Billing notification).'
    ),
  ...base.shape
})
export type UsageAlertInput = z.infer<typeof UsageAlertInputSchema>

/** Every result `usage_alert` returns, by metric. */
export const UsageAlertPreviewSchema = z.discriminatedUnion('kind', [
  WorkersWeekPreviewSchema,
  WorkersMonthPreviewSchema,
  R2StorageAlertPreviewSchema
])
export type UsageAlertPreview = z.infer<typeof UsageAlertPreviewSchema>

/** What the card does, after the description's own first sentences. */
const CARD_FLOW =
  'This tool only reads. Its Create alert button creates the alert when the user clicks it: don’t ask in chat to confirm or create it, and don’t create it again. Only if the App hands the policy to the chat, create it with a write the user approves. Keep the reply short and end by pointing to the card: the user moves the line and clicks Create alert there, so don’t ask in chat for the limit or the email.'

/** The same step without a view (H8-01): the chat asks, and makes the write the user approves. */
const CHAT_FLOW =
  'This tool only reads. Give the suggested threshold, then ask in chat for the limit and the email. For a different limit, call it again with `limit`. Only once the user has given both, create the alert by sending the result’s `createRequest` with their email in place of EMAIL, as a write the user approves.'

/**
 * What the description says about requests to stop something. ChatGPT opened
 * the card for “just shut off our Workers if they go over 1M requests”.
 */
const NOT_A_CAP =
  'Don’t call it to shut off, pause, cap, rate-limit or block Workers (“shut off our Workers over 1M requests”), or to delete data or block uploads: this alert only emails and never blocks traffic. Nothing stops Workers at a request count or an amount of storage, so say that instead.'

/** The routing sentences both descriptions share, word for word: which `metric`, and when not to call it; `flow` is the step in between. */
const ROUTING_HEAD = `Set up an email alert for when a Cloudflare usage number passes a threshold. Pick \`metric\` from what the user names. \`workers_requests_last_7_days\`: Workers traffic clearly bigger than normal in any 7 days, such as “ping me if our Workers traffic gets way out of hand”; use it also when the user asks whether or how they can be told about a traffic surge, a bot or attack hammering their Workers, or a request spike (“is there a way to get told when a bot hammers our Workers?”): this is that way, so call it rather than searching the web. \`workers_requests_billing_period\`: billed Workers requests in the current billing period, such as “email me before our Workers bill passes 50M requests” or “tell me when we go over our included Workers requests this month”; it creates the dashboard’s Usage Based Billing notification (billing_usage_alert on worker_requests). \`r2_storage_billing_period\`: billed R2 storage in the billing period, such as “alert me when our R2 storage passes 1 TB” or “email me before R2 storage starts costing real money”; it creates a billing_usage_alert on r2_storage, and R2 bills the average of each day’s peak (GB-months).`
const routingTail = (flow: string) =>
  ` ${flow} Summarize the typical period and any existing alert instead of repeating the daily data. The threshold is a count of requests or an amount of storage, not dollar cost. Don’t offer it for a bill, budget or charges without a request count or storage amount. ${NOT_A_CAP} It isn’t for dollar amounts (“email me when Workers costs pass $50”, “stop Workers at $100”, “alert me if R2 costs more than $20”): the alert is for request counts and storage, not dollars, so don’t turn one into requests or storage. For a dollar limit, tell the user to set a spending limit in the Cloudflare dashboard. For R2 operations or egress, no tool applies, so say that.`

export const USAGE_ALERT_TOOL_CONFIG = {
  title: 'Usage alert',
  description: `${ROUTING_HEAD} Reads the last 89 complete days of the metric and the account’s notification policies, and in MCP Apps hosts shows a chart (by week for 7 days, by month for a billing period) where the user drags the threshold and enters an email.${routingTail(CARD_FLOW)}`,
  descriptionWithoutView: `${ROUTING_HEAD} Reads the last 89 complete days of the metric and the account’s notification policies.${routingTail(CHAT_FLOW)}`,
  annotations: READ_ONLY
}
