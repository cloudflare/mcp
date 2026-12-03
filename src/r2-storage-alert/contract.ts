import { z } from 'zod'
import { ExistingAlertSchema, previewHead, previewTail } from '../threshold-alert/contract'

export { ExistingAlertSchema }

/** What the model does next, in the result it reads. */
export const R2_STORAGE_ALERT_NEXT_STEP =
  'Reply bottom line first (BLUF): the first sentence is the suggested threshold in TB or GB and whether a month in the history would have passed it, such as “I’d alert at about 1.5 TB of billed storage; no month in the last 89 days reached it.” If a limitation says the amount the user named was replaced, that is the first sentence instead. Then one sentence at most of context, such as the typical month or an existing alert. Name each amount as the card does: summary.thisMonth is “billed so far” this month (each day’s peak ÷ 30, summed, so it grows through the month) and summary.storedNow is “stored now”; never give either as just “storage”. Where the App shows, the user sets the threshold and email on the card and clicks Create alert, which creates it: end by pointing to the card, without a question. Where no App shows, ask for the amount and email.'

export const R2StorageAlertPreviewSchema = z.object({
  kind: z.literal('usage_alert:r2_storage_billing_period'),
  ...previewHead,
  /** Storage in bytes averaged over a month: the alert's unit (GB-months × 10⁹). `null` with under a week of history. */
  summary: z.object({
    /** The median 7 days of daily peaks ÷ 30, scaled to a month, in bytes: what a typical billing period averages to. */
    typicalMonth: z.number().nullable(),
    /** This calendar month so far: each day's peak ÷ 30, summed, in bytes. */
    thisMonth: z.number(),
    /** The busiest whole month charted, this month projected to its end, in bytes. */
    busiestMonth: z.number(),
    /** Yesterday's peak storage across every bucket, in bytes. */
    storedNow: z.number(),
    /** Where the threshold starts, in bytes: the input `limit`, or a tenth above the busiest month. */
    suggestedLimit: z.number().nullable()
  }),
  /** Whether the account can create `billing_usage_alert`, from `available_alerts`. `null`: not read. */
  alertAvailable: z.boolean().nullable(),
  ...previewTail
})
export type R2StorageAlertPreview = z.infer<typeof R2StorageAlertPreviewSchema>
