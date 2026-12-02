import { z } from 'zod'
import {
  ExistingAlertSchema,
  previewHead,
  previewTail,
  READ_ONLY,
  thresholdAlertInput
} from '../threshold-alert/contract'
import { HISTORY_DAYS } from '../threshold-alert/history'

export { ExistingAlertSchema }

/** The shared threshold view, at the tool's own URI so a host that caches by URI never mixes cards. */
export const SPEND_POLICY_RESOURCE_URI = 'ui://cloudflare/spend-policy.html'

/** The products `spend_policy` serves. Cloudflare's spend policies also take `durable_objects`. */
export const SPEND_PRODUCTS = ['workers'] as const
/** What happens at the amount, as the model names it: Cloudflare's `notification` and `usage_block`. */
export const SPEND_ACTIONS = ['email', 'stop'] as const
export type SpendPolicyAction = (typeof SPEND_ACTIONS)[number]

const base = thresholdAlertInput(
  'Usage charges in a billing period to start the amount at, in whole US dollars ($50 is 50), when the user named one. Otherwise the App suggests one.',
  HISTORY_DAYS
)
export const SpendPolicyInputSchema = z.strictObject({
  product: z
    .enum(SPEND_PRODUCTS)
    .optional()
    .describe(
      'The product whose usage charges the policy counts. `workers` (the default): Workers requests and CPU time after included usage.'
    ),
  action: z
    .enum(SPEND_ACTIONS)
    .optional()
    .describe(
      'What the card starts on. `email` (the default): email at 80% and 100% of the amount. `stop`: also stop the product taking new requests at the amount until the next billing period; pass it only when the user explicitly asked to stop, shut off or block it. For “cap” or “never pay more than” alone, keep `email`: the user can switch to stop on the card, which then asks for a tick naming the account.'
    ),
  ...base.shape
})
export type SpendPolicyInput = z.infer<typeof SpendPolicyInputSchema>

/** What the model does next, in the result it reads. */
export const WORKERS_SPEND_NEXT_STEP =
  'Reply bottom line first (BLUF): the first sentence is the suggested amount in dollars and whether a month in the history would have reached it, such as “I’d set it at $60 a month; no month in the last 89 days reached that.” If a limitation says the amount the user named was replaced, that is the first sentence instead. If the card starts on a spending limit, say in one sentence that at the amount every Worker on the account stops taking new requests until the next billing period. Then one sentence at most of context, such as the typical month or an existing spend policy. Where the App shows, the user picks Email me or Stop Workers, sets the amount and email on the card and clicks Create, which creates it: end by pointing to the card, without a question. Where no App shows, ask for the amount, the email and whether to stop Workers or only email.'

export const WorkersSpendPreviewSchema = z.object({
  kind: z.literal('spend_policy:workers'),
  ...previewHead,
  /** The action the card starts on: what the user asked for, or `email`. */
  action: z.enum(SPEND_ACTIONS),
  /**
   * US dollars in a month, to the cent, as `limit` takes them; the days and
   * the policy are in cents. `null` with under a week of history.
   */
  summary: z.object({
    /** The median 7-day total scaled to an average month, at most the busiest month, in dollars. */
    typicalMonth: z.number().nullable(),
    /** This calendar month so far, to yesterday, in dollars. */
    thisMonth: z.number(),
    /** The busiest whole month charted, this month projected to its end, in dollars. */
    busiestMonth: z.number(),
    /** Where the threshold starts, in dollars: the input `limit`, or a tenth above the busiest month. */
    suggestedLimit: z.number().nullable()
  }),
  /** Whether the account's spend policies could be read, so it can have one. `null`: not read. */
  alertAvailable: z.boolean().nullable(),
  ...previewTail
})
export type WorkersSpendPreview = z.infer<typeof WorkersSpendPreviewSchema>

export const SPEND_POLICY_TOOL_CONFIG = {
  title: 'Spend policy',
  description:
    'Set a Cloudflare spend policy on a product’s usage charges in the current billing period: an email at 80% and 100% of a dollar amount, or a spending limit that also stops the product at the amount until the next billing period. `product` is `workers` today: Workers requests and CPU time after included usage, not the Workers Paid fee, Durable Objects, Workers AI, KV or R2. Use it for “warn me if Workers is going to cost more than $50 this month”, “cap our Workers so we never pay more than $20”, or “just shut off our Workers if they cost more than $100”. Pass `action: stop` only when the user explicitly asked to stop, shut off or block Workers; otherwise leave the default, email, and for “cap” or “never pay more than” say the card can switch to Stop Workers. Reads the last 89 complete days of the product’s usage charges from billable usage and the account’s spend policies, and in MCP Apps hosts shows a monthly chart where the user picks Email me or Stop Workers, drags the amount and enters an email. Stopping needs a tick naming the account. This tool only reads. Where the App shows, its Create button creates the policy when the user clicks it: don’t ask in chat to confirm or create it, and don’t create it again. Only if the App hands the policy to the chat, create it with a write the user approves. Where the App shows, keep the reply short and end by pointing to the card, without asking in chat for the amount or the email. In a host that shows no App, such as a terminal, don’t mention a chart: give the suggested amount and ask in chat for the amount, the email and whether to stop Workers. Summarize the typical month and any existing spend policy instead of repeating the daily data. A limit doesn’t guarantee a maximum invoice: stopping takes time. For a request count or an amount of storage rather than dollars, use usage_alert; for R2 charges or an account-wide dollar budget, neither tool applies.',
  annotations: READ_ONLY
}
