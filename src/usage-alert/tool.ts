/**
 * The `usage_alert` App: one tool over every usage number a threshold alert
 * watches, each a variant with its own preset, history read and result.
 * `metric` picks the variant. Its tool only reads; the card's buttons create,
 * save and delete the notification policy.
 */
import { defineThresholdAlertApp } from '../threshold-alert/define'
import type { ThresholdVariant } from '../threshold-alert/define'
import { workersRequestsBillingPeriod, workersRequestsLast7Days } from '../workers-usage-alert/tool'
import { r2StorageBillingPeriod } from '../r2-storage-alert/tool'
// The one view every threshold App shares.
import { appHtml } from '../workers-usage-alert/app-html.generated'
import {
  USAGE_ALERT_RESOURCE_URI,
  USAGE_ALERT_TOOL_CONFIG,
  UsageAlertInputSchema,
  UsageAlertPreviewSchema
} from './contract'
import type { UsageAlertInput, UsageAlertPreview, UsageMetric } from './contract'

const VARIANTS: Record<UsageMetric, ThresholdVariant<UsageAlertInput, UsageAlertPreview>> = {
  workers_requests_last_7_days: workersRequestsLast7Days,
  workers_requests_billing_period: workersRequestsBillingPeriod,
  r2_storage_billing_period: r2StorageBillingPeriod
}

export const usageAlertApp = defineThresholdAlertApp({
  name: 'usage_alert',
  ...USAGE_ALERT_TOOL_CONFIG,
  input: UsageAlertInputSchema,
  output: UsageAlertPreviewSchema,
  resource: { uri: USAGE_ALERT_RESOURCE_URI, name: 'Usage alert', html: appHtml },
  variants: Object.values(VARIANTS),
  variantFor: (input) => VARIANTS[input.metric]
})
