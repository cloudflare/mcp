/**
 * Threshold presets: everything about one "history of one number + a line +
 * what happens at the line" card that the view and the collector share.
 * Pure (no reads, no DOM), so the App's view imports it too.
 *
 * A preset says what the number is (its unit and cadence), what is written
 * when the user clicks (its {@link WriteTarget}: a notification policy, made
 * with the generated tools), and what happens at the line (its
 * {@link PresetAction}s: an email). The server
 * half (the history reader) is in each App's `tool.ts`; see
 * `defineThresholdAlertApp`.
 */
import { CALENDAR_MONTH, ROLLING_7_DAYS } from './model'
import type { Cadence } from './model'
import { policyNumber } from './units'
import type { UnitFormat } from './units'

/** Every registered preset. */
export type PresetId =
  | 'workers-requests-monitor'
  | 'workers-requests-billing'
  | 'r2-storage-billing'

/** How an existing setting is reported: by the preset that would have created it. */
export type ExistingKind = 'monitor' | 'billing'

/** A policy as `GET …/alerting/v3/policies` lists it, as far as recognising one needs. */
export interface ListedPolicy {
  readonly alert_type: string
  readonly filters?: Readonly<Record<string, ReadonlyArray<string>>>
}

/** A setting already on the account, as presets recognise it. */
export type ListedSetting = { readonly target: 'alerting_policy' } & ListedPolicy

/** The notification policy body `alerting_policies_create` sends, exactly as the App shows it. */
export interface AlertingPolicyBody {
  readonly name: string
  readonly alert_type: string
  readonly enabled: true
  readonly filters: Readonly<Record<string, ReadonlyArray<string>>>
  readonly alert_interval?: string
  readonly mechanisms: { readonly email: ReadonlyArray<{ readonly id: string }> }
}

/** What Create sends. */
export type PolicyBody = AlertingPolicyBody

/** What a write needs to change the setting it made: its id and, for a spend policy, its version. */
export interface SettingRef {
  readonly id: string
  /** A spend policy's `version`, which update and delete send as `If-Match`. */
  readonly version?: number
}

/** One call to a generated tool, as `callServerTool` takes it. */
export type ToolCall = {
  name: string
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The generated tool's input schema owns these arguments; the host checks them.
  arguments: Record<string, unknown>
}

/**
 * Where a preset's setting is written, and with which generated tools. The
 * view calls them through the host (`callServerTool`); Code Mode lists them
 * for the App only (`appTools`).
 */
export interface WriteTarget {
  readonly kind: ListedSetting['target']
  /** The generated tools the view calls: create, update, delete. */
  readonly tools: readonly [create: string, update: string, remove: string]
  create(accountId: string, body: PolicyBody): ToolCall
  update(accountId: string, ref: SettingRef, body: PolicyBody): ToolCall
  remove(accountId: string, ref: SettingRef): ToolCall
  /** The request Create would send, for a host that can't call tools. */
  request(accountId: string, body: PolicyBody): string
}

export const ALERTING_POLICY: WriteTarget = {
  kind: 'alerting_policy',
  tools: ['alerting_policies_create', 'alerting_policies_update', 'alerting_policies_delete'],
  create: (accountId, body) => ({
    name: 'alerting_policies_create',
    arguments: { path: { account_id: accountId }, body }
  }),
  update: (accountId, ref, body) => ({
    name: 'alerting_policies_update',
    arguments: { path: { account_id: accountId, policy_id: ref.id }, body }
  }),
  remove: (accountId, ref) => ({
    name: 'alerting_policies_delete',
    arguments: { path: { account_id: accountId, policy_id: ref.id } }
  }),
  request: (accountId, body) =>
    `POST /accounts/${accountId}/alerting/v3/policies\n${JSON.stringify(body, null, 2)}`
}

/** What the threshold counts, for the slider and the sentences that name it. */
export interface Unit {
  /** `'requests'`. Shown after a number: "about 800 million requests". */
  readonly noun: string
  /** How a value is written: a count ("1.35B") or bytes ("1.5 TB"). */
  readonly format: UnitFormat
}

/**
 * What happens when the number passes the line, and the card's words for it.
 * A preset with one action shows no choice; with more, the card asks which.
 */
export interface PresetAction {
  /** `alert`, or a spend policy's `notification` / `usage_block`. */
  readonly id: string
  /** The choice, when there is one: "Email me", "Stop Workers". */
  readonly label: string
  /** Under the choice, what it means in a few words: "Workers keep running". */
  readonly hint: string
  /** The card's title: what the setting does, in the user's words. */
  readonly title: string
  /** The button: "Create alert", "Set limit". */
  readonly create: string
  /** The button on a setting this card made: "Save alert". */
  readonly save: string
  /** The done line: "Alert on", "Limit on". */
  readonly done: string
  /** What the card made, in a sentence: "alert", "spending limit". */
  readonly noun: string
  /** The over-the-line warning: what happens if it is already over. */
  readonly alreadyOver: string
  /**
   * A consequence the user confirms before Create, such as stopping every
   * Worker, naming the account it happens on.
   */
  caution?(account: string): string
  /** What the setting does, for the model: "emails a@b.c", "stops Workers and emails a@b.c". */
  does(email: string): string
}

/** The view's copy. */
export interface PresetCopy {
  /** The setting, in a sentence: "Workers usage alert". */
  readonly label: string
  /** The chart's accessible name. */
  readonly chartLabel: string
  /** The slider's accessible name. */
  readonly sliderLabel: string
  /** The period the threshold is per, after a number: "in 7 days", "in a billing period". */
  readonly per: string
  /** A bucket: "week", "month". */
  readonly bucket: string
  /** The current period: "Last 7 days", "This month". */
  readonly current: string
  /** What didn't answer when the read failed: "Workers analytics". */
  readonly source: string
  /** The card's message when the account can't have the setting: it replaces the chart and the form. */
  readonly unavailable: { readonly title: string; readonly body: string }
  /** The empty card's body when there is no history at all: what will fill the chart. */
  readonly noHistory: string
}

export interface ThresholdAlertPreset {
  readonly id: PresetId
  /** The tool that serves it; also how `updateModelContext` names the App. */
  readonly toolName: string
  /** Where Create writes, and with which generated tools. */
  readonly target: WriteTarget
  /** The notification policy's `alert_type`, which `available_alerts` must list. */
  readonly alertType: string
  readonly cadence: Cadence
  readonly unit: Unit
  readonly copy: PresetCopy
  /** What can happen at the line, the default first. */
  readonly actions: readonly [PresetAction, ...Array<PresetAction>]
  /** What Create sends, for the chosen action. */
  policy(accountId: string, limit: number, email: string, action: string): PolicyBody
  /** The setting's stored name, from the formatted threshold. */
  name(limit: string, action: string): string
  /** What the setting waits for, in a sentence for the model: "Workers requests pass 1,000,000 in 7 days". */
  passes(limit: number): string
  /** Whether a setting on the account is one of this preset's: its kind and threshold. */
  recognise(setting: ListedSetting): { readonly kind: ExistingKind; readonly limit: number } | null
}

/** The action a choice names, or the default. */
export const actionOf = (preset: ThresholdAlertPreset, id?: string): PresetAction =>
  preset.actions.find((a) => a.id === id) ?? preset.actions[0]

/** The one action of a notification-policy preset: an email. */
function emailAction(title: string, alreadyOver: string): PresetAction {
  return {
    id: 'alert',
    label: 'Email me',
    hint: 'Only emails',
    title,
    create: 'Create alert',
    save: 'Save alert',
    done: 'Alert on',
    noun: 'alert',
    alreadyOver,
    does: (email) => `emails ${email}`
  }
}

const first = (policy: ListedPolicy, key: string) => Number(policy.filters?.[key]?.[0])
const asAlerting = (setting: ListedSetting) =>
  setting.target === 'alerting_policy' ? setting : undefined

// ── workers-requests-monitor: an hourly custom_analytics monitor on 7 days ──

/** The SQL the monitor runs every hour. Its daily counts match the GraphQL read. */
export function monitorQuery(accountId: string): string {
  return `SELECT COUNT(*) AS value
FROM events.workersInvocations
WHERE accountTag = '${accountId}'
  AND timestamp >= NOW() - INTERVAL '7' DAY`
}

/** The `custom_analytics` policy the Workers usage alert shows and, on Create alert, creates. */
export function monitorPolicy(
  accountId: string,
  limit: number,
  email: string,
  name: string
): AlertingPolicyBody {
  return {
    name,
    alert_type: 'custom_analytics',
    enabled: true,
    filters: {
      source: ['sql_api'],
      selectors: [monitorQuery(accountId)],
      alert_trigger_preferences: ['threshold'],
      alert_trigger_preferences_operator: ['>='],
      alert_trigger_preferences_value: [String(limit)],
      alert_trigger_preferences_short_window: ['168h'],
      execution_interval: ['1h']
    },
    alert_interval: '168h',
    mechanisms: { email: [{ id: email }] }
  }
}

const WORKERS_REQUESTS: Unit = { noun: 'requests', format: 'count' }

const monitorName = (limit: string) => `Workers requests over ${limit} in 7 days`

export const WORKERS_REQUESTS_MONITOR: ThresholdAlertPreset = {
  id: 'workers-requests-monitor',
  toolName: 'usage_alert',
  target: ALERTING_POLICY,
  alertType: 'custom_analytics',
  cadence: ROLLING_7_DAYS,
  unit: WORKERS_REQUESTS,
  copy: {
    label: 'Workers usage alert',
    chartLabel: 'Workers requests per week, with the 7-day alert threshold',
    sliderLabel: 'Alert threshold, requests in 7 days',
    per: 'in 7 days',
    bucket: 'week',
    current: 'Last 7 days',
    source: 'Workers analytics',
    unavailable: {
      title: 'Usage alerts aren’t on this plan',
      body: 'This account can’t create custom analytics alerts, so there’s nothing to set up here.'
    },
    noHistory:
      'Normal weeks show up here once your Workers get requests. Until then, tell me a number in chat.'
  },
  actions: [
    emailAction(
      'Email me when 7 days of Workers requests pass the line',
      'Already over: emails within the hour'
    )
  ],
  policy: (accountId, limit, email) =>
    monitorPolicy(accountId, limit, email, monitorName(policyNumber(limit, 'count'))),
  name: monitorName,
  passes: (limit) => `Workers requests pass ${limit.toLocaleString('en')} in 7 days`,
  recognise: (setting) => {
    const policy = asAlerting(setting)
    return policy?.alert_type === 'custom_analytics' &&
      policy.filters?.selectors?.some((sql) => /\bevents\.workersInvocations\b/i.test(sql))
      ? { kind: 'monitor', limit: first(policy, 'alert_trigger_preferences_value') }
      : null
  }
}

// ── workers-requests-billing: a billing_usage_alert on worker_requests ──

/** The `billing_usage_alert` product for Workers requests, as the dashboard's Usage Based Billing form sends it. */
export const WORKER_REQUESTS_PRODUCT = 'worker_requests'

/** A `billing_usage_alert` on one Usage Based Billing product, as the dashboard's form sends it. */
export function billingUsagePolicyFor(
  product: string,
  limit: number,
  email: string,
  name: string
): AlertingPolicyBody {
  return {
    name,
    alert_type: 'billing_usage_alert',
    enabled: true,
    filters: { product: [product], limit: [String(limit)] },
    mechanisms: { email: [{ id: email }] }
  }
}

/** Whether a setting is a `billing_usage_alert` on `product`, and its limit. */
const billingUsageOn = (product: string) => (setting: ListedSetting) => {
  const policy = asAlerting(setting)
  return policy?.alert_type === 'billing_usage_alert' && policy.filters?.product?.includes(product)
    ? { kind: 'billing' as const, limit: first(policy, 'limit') }
    : null
}

const billingName = (limit: string) => `Billed Workers requests over ${limit}`

export const WORKERS_REQUESTS_BILLING: ThresholdAlertPreset = {
  id: 'workers-requests-billing',
  toolName: 'usage_alert',
  target: ALERTING_POLICY,
  alertType: 'billing_usage_alert',
  cadence: CALENDAR_MONTH,
  unit: WORKERS_REQUESTS,
  copy: {
    label: 'Workers billing usage alert',
    chartLabel: 'Workers requests per month, with the billing usage threshold',
    sliderLabel: 'Alert threshold, billed requests in a billing period',
    per: 'in a billing period',
    bucket: 'month',
    current: 'This month',
    source: 'Workers analytics',
    unavailable: {
      title: 'Billing alerts aren’t on this plan',
      body: 'This account can’t create usage-based billing alerts, so there’s nothing to set up here.'
    },
    noHistory:
      'Normal months show up here once your Workers get requests. Until then, tell me a number in chat.'
  },
  actions: [
    emailAction(
      'Email me when billed Workers requests pass the line',
      'Likely over: emails once billing counts it'
    )
  ],
  policy: (_accountId, limit, email) =>
    billingUsagePolicyFor(
      WORKER_REQUESTS_PRODUCT,
      limit,
      email,
      billingName(policyNumber(limit, 'count'))
    ),
  name: billingName,
  passes: (limit) => `Workers requests pass ${limit.toLocaleString('en')} in a billing period`,
  recognise: billingUsageOn(WORKER_REQUESTS_PRODUCT)
}

// ── r2-storage-billing: a billing_usage_alert on r2_storage ──

/**
 * The `billing_usage_alert` product for R2 storage, as the dashboard's Usage
 * Based Billing form sends it. Its limit is in bytes ("bytes of storage").
 */
export const R2_STORAGE_PRODUCT = 'r2_storage'

const R2_STORAGE: Unit = { noun: 'of storage', format: 'bytes' }

const r2Name = (limit: string) => `Billed R2 storage over ${limit}`

/**
 * R2 storage bills in GB-months: the average of each day's peak over the
 * billing period. Each day of history is that day's peak ÷ 30, so a month's
 * total is what billing counts, and the monthly cadence is billing's rule.
 */
export const R2_STORAGE_BILLING: ThresholdAlertPreset = {
  id: 'r2-storage-billing',
  toolName: 'usage_alert',
  target: ALERTING_POLICY,
  alertType: 'billing_usage_alert',
  cadence: CALENDAR_MONTH,
  unit: R2_STORAGE,
  copy: {
    label: 'R2 storage billing alert',
    chartLabel:
      'R2 Standard storage by month, averaged as billing counts it, with the alert threshold',
    sliderLabel: 'Alert threshold, average R2 storage in a billing period',
    per: 'averaged over a billing period',
    bucket: 'month',
    current: 'Billed so far',
    source: 'R2 analytics',
    unavailable: {
      title: 'Billing alerts aren’t on this plan',
      body: 'This account can’t create usage-based billing alerts, so there’s nothing to set up here.'
    },
    noHistory:
      'Normal months show up here once your R2 buckets hold data. Until then, tell me a number in chat.'
  },
  actions: [
    emailAction(
      'Email me when billed R2 storage passes the line',
      'Likely over: emails once billing counts it'
    )
  ],
  policy: (_accountId, limit, email) =>
    billingUsagePolicyFor(R2_STORAGE_PRODUCT, limit, email, r2Name(policyNumber(limit, 'bytes'))),
  name: r2Name,
  passes: (limit) =>
    `billed R2 storage passes ${policyNumber(limit, 'bytes')} (${limit.toLocaleString('en')} bytes, averaged over a billing period)`,
  recognise: billingUsageOn(R2_STORAGE_PRODUCT)
}

/** Every registered preset, by id. */
export const PRESETS: Readonly<Record<PresetId, ThresholdAlertPreset>> = {
  'workers-requests-monitor': WORKERS_REQUESTS_MONITOR,
  'workers-requests-billing': WORKERS_REQUESTS_BILLING,
  'r2-storage-billing': R2_STORAGE_BILLING
}

/** Which preset's setting a listed one is, if any, among `presets`. */
export function recogniseAmong(
  presets: ReadonlyArray<ThresholdAlertPreset>,
  setting: ListedSetting
) {
  for (const preset of presets) {
    const hit = preset.recognise(setting)
    if (hit) {
      return hit
    }
  }
  return null
}
