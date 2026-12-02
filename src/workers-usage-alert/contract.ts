import { z } from 'zod'
import {
  DaySchema,
  ExistingAlertSchema,
  previewHead,
  previewTail
} from '../threshold-alert/contract'
import { R2StorageAlertPreviewSchema } from '../r2-storage-alert/contract'
import { WorkersSpendPreviewSchema } from '../spend-policy/contract'
import { HISTORY_DAYS } from './history'

export { HISTORY_DAYS }
export { ExistingAlertSchema }

/** One complete UTC day's Workers requests, from the GraphQL Analytics API. */
export const DailyRequestsSchema = DaySchema

/**
 * What the model does next, in the result it reads. ChatGPT asked in chat for
 * the limit and email with this guidance only in the tool description.
 */
export const USAGE_ALERT_NEXT_STEP =
  'Reply bottom line first (BLUF): the first sentence is the suggested threshold and whether it would have emailed in the history, such as “I’d alert at about 1.35B requests in 7 days; that never happened in the last 89 days.” If a limitation says the number the user named was replaced, that is the first sentence instead. Then one sentence at most of context, such as the typical period or an existing alert. Where the App shows, the user sets the threshold and email on the card and clicks Create alert, which creates it: end by pointing to the card, without a question. Where no App shows, ask for the limit and email.'

/** The fields every Workers threshold alert's result starts and ends with. */
const head = previewHead
const tail = previewTail

export const WorkersWeekPreviewSchema = z.object({
  kind: z.literal('usage_alert:workers_requests_last_7_days'),
  ...head,
  /** Requests in 7 days: the alert's unit. `null` with under a week of history. */
  summary: z.object({
    /** The median 7-day total in `days`. */
    typicalWeek: z.number().nullable(),
    /** The last 7 complete days. */
    last7Days: z.number(),
    /** The busiest 7 days in `days`. */
    busiestWeek: z.number(),
    /** Where the threshold starts: the input `limit`, or a tenth above the busiest week. */
    suggestedLimit: z.number().nullable()
  }),
  /** Whether the account can create the `custom_analytics` monitor, from `available_alerts`. `null`: not read. */
  alertAvailable: z.boolean().nullable(),
  ...tail
})
export type WorkersWeekPreview = z.infer<typeof WorkersWeekPreviewSchema>

export const WorkersMonthPreviewSchema = z.object({
  kind: z.literal('usage_alert:workers_requests_billing_period'),
  ...head,
  /** Requests in a month: the alert's unit. `null` with under a week of history. */
  summary: z.object({
    /** The median 7-day total scaled to an average month, at most the busiest month. */
    typicalMonth: z.number().nullable(),
    /** This calendar month so far, to yesterday. */
    thisMonth: z.number(),
    /** The busiest whole month in `days`, or the most any month reached. */
    busiestMonth: z.number(),
    /** Where the threshold starts: the input `limit`, or a tenth above the busiest month. */
    suggestedLimit: z.number().nullable()
  }),
  /** Whether the account can create `billing_usage_alert`, from `available_alerts`. `null`: not read. */
  alertAvailable: z.boolean().nullable(),
  ...tail
})
export type WorkersMonthPreview = z.infer<typeof WorkersMonthPreviewSchema>

/** What the shared view renders: any threshold preset's result. */
export const WorkersThresholdPreviewSchema = z.discriminatedUnion('kind', [
  WorkersWeekPreviewSchema,
  WorkersMonthPreviewSchema,
  R2StorageAlertPreviewSchema,
  WorkersSpendPreviewSchema
])
export type WorkersThresholdPreview = z.infer<typeof WorkersThresholdPreviewSchema>
