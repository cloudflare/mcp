/**
 * `spend_policy`: the shared threshold view over a product's usage charges,
 * previewing a Cloudflare spend policy by calendar month. `product` picks the
 * variant (only `workers` today). The card chooses what happens at the line:
 * an email (`notification`) or a spending limit that stops the product
 * (`usage_block`); the model names them `email` and `stop`.
 */
import { defineThresholdAlertApp } from '../threshold-alert/define'
import type { ThresholdVariant } from '../threshold-alert/define'
import { WORKERS_SPEND } from '../threshold-alert/presets'
import {
  SPEND_POLICY_RESOURCE_URI,
  SPEND_POLICY_TOOL_CONFIG,
  SpendPolicyInputSchema,
  WORKERS_SPEND_NEXT_STEP,
  WorkersSpendPreviewSchema
} from './contract'
import type { SpendPolicyInput, WorkersSpendPreview } from './contract'
import { readWorkersSpend } from './read'
// The one view every threshold App shares.
import { appHtml } from '../workers-usage-alert/app-html.generated'

/** Cents as the dollars the model reads and names, to the cent. */
const dollars = (cents: number) => Math.round(cents) / 100

const workersSpend: ThresholdVariant<SpendPolicyInput, WorkersSpendPreview> = {
  preset: WORKERS_SPEND,
  // Only Workers spend policies watch the same number; the request-count alerts are another unit.
  related: [WORKERS_SPEND],
  limitations: [
    'The chart is Workers usage charges from billable usage (requests and CPU time, after included usage) by calendar month. The spend policy counts the subscription billing period, which can start on another day; its count is billing’s.',
    'The Workers Paid subscription fee, Durable Objects, Workers AI, KV and R2 aren’t counted.',
    'Amounts in `limit` and `summary` are US dollars; the policy stores them as cents. A spending limit stops new Worker invocations once billing evaluates it, which takes time, so it doesn’t guarantee a maximum invoice.'
  ],
  readHistory: readWorkersSpend,
  shape: (c, input): WorkersSpendPreview => {
    const preview: WorkersSpendPreview = {
      kind: 'spend_policy:workers',
      nextStep: WORKERS_SPEND_NEXT_STEP,
      checkedAt: c.checkedAt,
      accountId: c.accountId,
      today: c.today,
      days: c.days,
      action: input.action ?? 'email',
      summary: {
        typicalMonth: c.model.typical === null ? null : dollars(c.model.typical),
        thisMonth: dollars(c.model.current),
        busiestMonth: dollars(c.model.peak),
        suggestedLimit: c.suggestedLimit === null ? null : dollars(c.suggestedLimit)
      },
      alertAvailable: c.alertAvailable,
      existingAlerts: c.existingAlerts,
      otherPolicies: c.otherPolicies,
      limitations: c.limitations
    }
    if (c.accountName) {
      preview.accountName = c.accountName
    }
    if (c.userEmail) {
      preview.userEmail = c.userEmail
    }
    return preview
  }
}

/** The `spend_policy` App, served in both tool modes. Its tool only reads; the card's buttons write. */
export const spendPolicyApp = defineThresholdAlertApp({
  name: 'spend_policy',
  ...SPEND_POLICY_TOOL_CONFIG,
  input: SpendPolicyInputSchema,
  output: WorkersSpendPreviewSchema,
  resource: { uri: SPEND_POLICY_RESOURCE_URI, name: 'Spend policy', html: appHtml },
  variants: [workersSpend],
  // One product today: `product` is `workers` or left out.
  variantFor: () => workersSpend
})
