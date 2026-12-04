/**
 * The two Workers request variants of `usage_alert`. They share one history
 * read (89 days of Workers requests) and differ only in their preset: the
 * hourly `custom_analytics` monitor on a rolling 7 days, and the dashboard's
 * `billing_usage_alert` on billed requests in a billing period.
 */
import type { Collected, ThresholdVariant } from '../threshold-alert/define'
import { WORKERS_REQUESTS_BILLING, WORKERS_REQUESTS_MONITOR } from '../threshold-alert/presets'
import type { UsageAlertInput, UsageAlertPreview } from '../usage-alert/contract'
import { USAGE_ALERT_NEXT_STEP } from './contract'
import { readWorkersRequests } from './read'

/** Both Workers presets: each recognises the other's policies as already watching Workers requests. */
const WORKERS_PRESETS = [WORKERS_REQUESTS_BILLING, WORKERS_REQUESTS_MONITOR]

const common = (c: Collected) => ({
  nextStep: USAGE_ALERT_NEXT_STEP,
  checkedAt: c.checkedAt,
  accountId: c.accountId,
  accountName: c.accountName,
  userEmail: c.userEmail,
  today: c.today,
  days: c.days,
  limitNamed: c.limitNamed
})
const round = (n: number | null) => (n === null ? null : Math.round(n))

/** `metric: workers_requests_last_7_days`: an hourly monitor on a rolling week. */
export const workersRequestsLast7Days: ThresholdVariant<UsageAlertInput, UsageAlertPreview> = {
  kind: 'usage_alert:workers_requests_last_7_days',
  preset: WORKERS_REQUESTS_MONITOR,
  related: WORKERS_PRESETS,
  limitations: [
    'Request counts come from Workers analytics, not billing. They are not dollar cost.',
    'Workers analytics keep 89 complete days; older traffic cannot be read.'
  ],
  readHistory: readWorkersRequests,
  shape: (c) => ({
    kind: 'usage_alert:workers_requests_last_7_days',
    ...common(c),
    summary: {
      typicalWeek: round(c.model.typical),
      last7Days: Math.round(c.model.current),
      busiestWeek: Math.round(c.model.peak),
      suggestedLimit: c.suggestedLimit
    },
    alertAvailable: c.alertAvailable,
    existingAlerts: c.existingAlerts,
    otherPolicies: c.otherPolicies,
    limitations: c.limitations
  })
}

/** `metric: workers_requests_billing_period`: a `billing_usage_alert` on `worker_requests` by calendar month. */
export const workersRequestsBillingPeriod: ThresholdVariant<UsageAlertInput, UsageAlertPreview> = {
  kind: 'usage_alert:workers_requests_billing_period',
  preset: WORKERS_REQUESTS_BILLING,
  related: WORKERS_PRESETS,
  limitations: [
    'The history is Workers analytics by calendar month. Billing counts requests in the billing period, which can start on another day, and its free allowance applies there; the alert’s count is billing’s.',
    'Workers analytics keep 89 complete days, so it holds at most two whole months.',
    'The threshold is a request count, not dollar cost. The alert sends email; it isn’t a spending limit and never blocks traffic.'
  ],
  readHistory: readWorkersRequests,
  shape: (c) => ({
    kind: 'usage_alert:workers_requests_billing_period',
    ...common(c),
    summary: {
      typicalMonth: round(c.model.typical),
      thisMonth: Math.round(c.model.current),
      busiestMonth: Math.round(c.model.peak),
      suggestedLimit: c.suggestedLimit
    },
    alertAvailable: c.alertAvailable,
    existingAlerts: c.existingAlerts,
    otherPolicies: c.otherPolicies,
    limitations: c.limitations
  })
}
