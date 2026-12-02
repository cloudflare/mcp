/**
 * `defineThresholdAlertApp()`: an MCP App that charts the history of one
 * number, previews a setting on it (an alert, or a spending limit) and lets
 * the user create it from the card. One tool serves several numbers, its
 * variants, and its input picks one (`usage_alert`'s `metric`). Each
 * variant's preset (`presets.ts`) says what the setting is and where it is
 * written; the variant says how to read its history and how to name its output.
 *
 * The collector only reads: the history and the settings already on the
 * account (notification policies and `available_alerts`, or spend policies).
 * The view's Create, Save and Undo call the generated tools of the preset's
 * target (`create.ts`), so no App adds a write tool.
 */
import type { ToolAnnotations } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { autoResolvedAccountId, missingAccountMessage } from '../auth/account-access'
import type { AuthProps } from '../auth/types'
import { ScopeChallenge } from '../scope-challenge'
import { ApiReadError, isUnsupportedRead, apiReader } from '../mcp-apps/api-read'
import type { ApiReader } from '../mcp-apps/api-read'
import { APP_TOOL_CALL_REFUSED, defineMcpApp } from '../mcp-apps/define'
import type { AppContext, AppOutcome, McpApp } from '../mcp-apps/define'
import { tools as alertingPolicyTools } from '../generated/forge-mcp/alerting/policies/tools'
import { tools as spendPolicyTools } from '../generated/forge-mcp/billing/spendPolicies/tools'
import { isPresetWrite } from './write-guard'
import { deriveModel } from './model'
import type { Day, Model } from './model'
import { recogniseAmong } from './presets'
import type { ListedSetting, ThresholdAlertPreset } from './presets'
import type { ExistingAlert, ThresholdAlertInput } from './contract'
import { exactNumber } from './units'

export { DaySchema, ExistingAlertSchema, thresholdAlertInput } from './contract'
export type { ExistingAlert, ThresholdAlertInput } from './contract'

/** What every threshold alert's collector established, before the App names it. */
export interface Collected {
  readonly checkedAt: string
  readonly accountId: string
  /** The account's name, when the session knows it: the card names the account it writes to. */
  readonly accountName?: string
  readonly userEmail?: string
  readonly today: string
  readonly days: Array<Day>
  readonly model: Model
  /** The input `limit` (raised to the line's lowest step, never lowered to the chart), or the model's suggestion. `null` with no typical period and no input. */
  readonly suggestedLimit: number | null
  readonly alertAvailable: boolean | null
  readonly existingAlerts: Array<ExistingAlert> | null
  readonly otherPolicies: Record<string, number>
  readonly limitations: Array<string>
}

/** A history read: complete days, oldest first, or a tool error. */
export type HistoryOutcome =
  | { readonly ok: true; readonly days: Array<Day>; readonly limitations?: ReadonlyArray<string> }
  | {
      readonly ok: false
      readonly text: string
      // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The tool error's `_meta`, passed through to the result unchanged.
      readonly meta?: Record<string, unknown>
    }

/** One number a threshold alert tool serves: its preset, its history read and its result. */
export interface ThresholdVariant<In, Out> {
  readonly preset: ThresholdAlertPreset
  /**
   * Presets whose policies count as already on this account, including this
   * one. Other policies are only counted by type.
   */
  readonly related: ReadonlyArray<ThresholdAlertPreset>
  /** Always true of the result: what the numbers are and what the alert doesn't do. */
  readonly limitations: ReadonlyArray<string>
  /** Read the history. A failure is the tool's error: without history there is nothing to preview. */
  readHistory(
    accountId: string,
    today: string,
    reader: ApiReader,
    signal: AbortSignal
  ): Promise<HistoryOutcome>
  /** Name the collected facts in the App's output. `input` is what the tool was called with. */
  shape(collected: Collected, input: In): Out
}

export interface ThresholdAlertAppDefinition<Input extends z.ZodObject, Output extends z.ZodType> {
  /** The tool name, such as `usage_alert`. A permanent contract. */
  readonly name: string
  readonly title: string
  readonly description: string
  readonly annotations: ToolAnnotations
  readonly input: Input
  readonly output: Output
  readonly resource: {
    readonly uri: `ui://${string}`
    readonly name: string
    readonly html: string
  }
  /** Every number the tool serves; their presets' writes are its `appTools`. */
  readonly variants: ReadonlyArray<ThresholdVariant<z.output<Input>, z.output<Output>>>
  /** The variant a call's input picks. */
  variantFor(input: z.output<Input>): ThresholdVariant<z.output<Input>, z.output<Output>>
}

const AvailableAlerts = z.object({
  result: z.record(z.string(), z.array(z.object({ type: z.string() })))
})

const Policies = z.object({
  result: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      alert_type: z.string(),
      filters: z.record(z.string(), z.array(z.string())).optional()
    })
  )
})

const SpendPolicies = z.object({
  result: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      product_id: z.string(),
      action: z.string(),
      threshold_cents: z.number()
    })
  )
})

/** A setting on the account, with what every kind has in common. */
type Listed = ListedSetting & {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
}

/** The generated tools each target's writes use, which Code Mode lists for the App only. */
const TARGET_TOOLS = { alerting_policy: alertingPolicyTools, spend_policy: spendPolicyTools }

/**
 * The result as the model reads it: everything but the daily series, which
 * only the chart draws. The model summarises the history from `summary` (the
 * descriptions ask it not to repeat the daily data), and re-reads the result
 * on every later turn, so 89 days of counts there are ~2 KB it never uses.
 * `days` becomes the range read, in the same place, so the model still knows
 * what the summary covers and that the card has the rest.
 */
export function thresholdAlertModelText(value: { readonly days: ReadonlyArray<Day> }): string {
  const { days } = value
  const first = days.at(0)
  const last = days.at(-1)
  return JSON.stringify({
    ...value,
    days: first && last ? { from: first[0], to: last[0], count: days.length } : { count: 0 }
  })
}

/** The account's name from the session's account list, when the list has it. */
function accountNameOf(props: AuthProps, accountId: string): string | undefined {
  if (props.type === 'account_token') {
    return props.account.id === accountId ? props.account.name : undefined
  }
  return props.accounts.find((account) => account.id === accountId)?.name
}

/**
 * Define a threshold alert App: one tool over its variants, its static view
 * and a read-only collector. The generated write tools of every variant's
 * target are its `appTools`.
 *
 * @returns The App, for `MCP_APPS` in `src/mcp-apps/registry.ts`.
 */
export function defineThresholdAlertApp<Input extends z.ZodObject, Output extends z.ZodType>(
  definition: ThresholdAlertAppDefinition<Input, Output>
): McpApp {
  const toolName = definition.name
  async function collect(
    input: z.output<Input>,
    context: AppContext,
    signal: AbortSignal
  ): Promise<AppOutcome<z.output<Output>>> {
    const variant = definition.variantFor(input)
    const { preset } = variant
    const { account_id, limit: namedLimit, as_of } = input as ThresholdAlertInput
    // The model names an amount in its own unit (dollars); the chart and the policy count the preset's (cents).
    const limit = namedLimit === undefined ? undefined : namedLimit * (preset.unit.modelScale ?? 1)
    const accountId = account_id ?? autoResolvedAccountId(context.props)
    if (!accountId) {
      return { ok: false, text: missingAccountMessage(context.props, 'Use GET /accounts.') }
    }

    const now = new Date()
    const today = as_of ?? now.toISOString().slice(0, 10)
    const reader = apiReader(context, signal, toolName)
    const limitations = [...variant.limitations]

    // Alerting reads only add context. A refusal is noted, not fatal, and
    // never reads as "no alerts exist". They never ask for a scope: a step-up
    // would replace the whole preview with a 403 for clients that take it over
    // HTTP, though the history it needs was read. Create alert asks for the
    // scope it needs when the user clicks it.
    //
    // The three reads are independent, so they go out together: the call takes
    // the slowest of them, not their sum (about 370 ms against 545 ms measured).
    // A failed history ends the call, so it stops the alerting reads too.
    const stopAlerting = new AbortController()
    const alertingSignal = AbortSignal.any([signal, stopAlerting.signal])
    const contextReader = apiReader(
      { ...context, scopeChallenge: new ScopeChallenge(undefined) },
      alertingSignal,
      toolName
    )
    // Kept apart until the history is read, so the history's notes come first as before.
    const alertingNotes: Array<string> = []
    const optional = async <T>(read: () => Promise<T>, what: string): Promise<T | null> => {
      try {
        return await read()
      } catch (error) {
        if (alertingSignal.aborted) {
          throw error
        }
        if (error instanceof ApiReadError) {
          alertingNotes.push(`${what} could not be read: ${error.text}`)
        } else if (isUnsupportedRead(error)) {
          alertingNotes.push(
            `${what} could not be read: Cloudflare returned an unsupported response.`
          )
        } else {
          throw error
        }
        return null
      }
    }
    const prefix = `/accounts/${accountId}`
    const alerting: Promise<[boolean | null, Array<Listed> | null]> =
      preset.target.kind === 'spend_policy'
        ? optional(
            () => contextReader.get(`${prefix}/billing/spend-policies`, SpendPolicies),
            'Existing spend policies'
          ).then((spend) => [
            // A spend policy needs no `available_alerts` type: an account that lists its
            // policies can have them. One that can't read them is not known either way.
            spend ? true : null,
            spend?.result.map((policy): Listed => ({ target: 'spend_policy', ...policy })) ?? null
          ])
        : Promise.all([
            optional(
              () => contextReader.get(`${prefix}/alerting/v3/available_alerts`, AvailableAlerts),
              'Available alert types'
            ),
            optional(
              () => contextReader.get(`${prefix}/alerting/v3/policies`, Policies),
              'Existing notification policies'
            )
          ]).then(([available, policies]) => [
            available
              ? Object.values(available.result).some((types) =>
                  types.some((type) => type.type === preset.alertType)
                )
              : null,
            policies?.result.map((policy): Listed => ({ target: 'alerting_policy', ...policy })) ??
              null
          ])
    // Handled now, so an early return below leaves no rejection unhandled; the await rethrows.
    alerting.catch(() => {})
    const history = await variant
      .readHistory(accountId, today, reader, signal)
      .catch((error: unknown) => {
        stopAlerting.abort()
        throw error
      })
    if (!history.ok) {
      stopAlerting.abort()
      return history
    }
    const [alertAvailable, settings] = await alerting
    limitations.push(...(history.limitations ?? []), ...alertingNotes)

    const otherPolicies: Record<string, number> = {}
    const existingAlerts = settings
      ? settings.flatMap((setting): Array<ExistingAlert> => {
          const watch = recogniseAmong(variant.related, setting)
          if (!watch) {
            // Other settings are only counted: a notification policy by type, a spend policy by product.
            const type =
              setting.target === 'spend_policy'
                ? `spend_policy:${setting.product_id}`
                : setting.alert_type
            otherPolicies[type] = (otherPolicies[type] ?? 0) + 1
            return []
          }
          const existing: ExistingAlert = {
            id: setting.id,
            name: setting.name,
            enabled: setting.enabled,
            kind: watch.kind
          }
          return [Number.isFinite(watch.limit) ? { ...existing, limit: watch.limit } : existing]
        })
      : null

    const days = history.days
    const model = deriveModel(days, today, preset.cadence)
    if (days.length && days.length < 7) {
      limitations.push(
        `Only ${days.length} days of history: under a week, so there is no typical ${preset.copy.bucket} to compare against.`
      )
    }
    // The line starts a tenth over the busiest period. On a rolling monitor, a number the user named
    // moves it only when it is above that period: one below would already have emailed, so it can't
    // be what they meant by "clearly bigger", and the card would open over the bars with the alert
    // firing. A monthly alert starts over each billing period, and crossing a number most months
    // (the included requests) is the point, so a named number is kept and the overlap is said.
    const monthly = preset.cadence.kind === 'month'
    const n = (value: number) => exactNumber(value, preset.unit.format)
    const named = limit !== undefined && (monthly || limit > model.peak)
    if (limit !== undefined && monthly && limit <= model.peak) {
      limitations.push(
        `The busiest ${preset.copy.bucket} charted (${n(model.peak)}, counting this ${preset.copy.bucket} projected to its end) is at or above ${n(limit)}, so this alert would email in a ${preset.copy.bucket} like it. Say so in one sentence.`
      )
    }
    if (limit !== undefined && !named) {
      limitations.push(
        `The line starts a tenth above the busiest ${preset.copy.bucket}, not at the number named (${n(limit)}): that number is at or below the busiest ${preset.copy.bucket} (${n(model.peak)}), so it would already have emailed. Lead with this in one sentence and point to the card, where the user drags the line; don't ask for a number in chat.`
      )
    }
    // A number above the line's range is kept: the card shows it above the chart (R1-03), so the reply leads with
    // it, not with a correction. Only one under the lowest gridline step moves.
    const clamped = named ? Math.max(limit, model.minLimit) : null
    if (clamped !== null && limit !== undefined && clamped !== limit) {
      limitations.push(
        `The line starts at ${n(clamped)}, not at the number named (${n(limit)}): that is the lowest the card's line reaches for this history. Say so in one sentence.`
      )
    }
    const suggested = clamped ?? model.suggested
    const value = variant.shape(
      {
        checkedAt: now.toISOString(),
        accountId,
        accountName: accountNameOf(context.props, accountId),
        userEmail: context.props.type === 'user_token' ? context.props.user.email : undefined,
        today,
        days,
        model,
        suggestedLimit: model.typical === null && !named ? null : suggested,
        alertAvailable,
        existingAlerts,
        otherPolicies,
        limitations
      },
      input
    )
    return { ok: true, value }
  }

  const presets = definition.variants.map((v) => v.preset)
  const targetTools = [...new Set(presets.map((p) => p.target))].flatMap((target) =>
    TARGET_TOOLS[target.kind].filter((tool) => target.tools.includes(tool.name))
  )
  return defineMcpApp({
    name: toolName,
    title: definition.title,
    description: definition.description,
    annotations: definition.annotations,
    input: definition.input,
    output: definition.output,
    resource: definition.resource,
    // Create, Save and Undo call the targets' generated tools; see `create.ts`.
    appTools: targetTools,
    // Only the bodies one of its cards builds, and deletes by id: see `isPresetWrite`.
    appToolCallRefusal: (name, args) =>
      presets.some((preset) => isPresetWrite(preset, { name, arguments: args }))
        ? undefined
        : APP_TOOL_CALL_REFUSED(name),
    modelText: thresholdAlertModelText,
    run: collect
  })
}
