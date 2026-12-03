/**
 * Which calls to a preset's write tools Code Mode serves. Code Mode lists
 * the generated policy writes for the App only (`_meta.ui.visibility:
 * ['app']`), which hides them from the model but doesn't limit them: a host
 * that let anything else call them could write any policy. This limits them
 * to what the card makes. Server-only; the view never imports it.
 */
import { z } from 'zod'
import { EMAIL } from './form'
import { parseLimitText } from './limit-text'
import { policyNumber } from './units'
import type { ListedSetting, ThresholdAlertPreset, ToolCall } from './presets'

/** JSON with every object's keys sorted, so two bodies compare by value, not by key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  )
}

/** The arguments every write takes: the account, and the policy for update and delete. No headers. */
export const WriteArgs = z.strictObject({
  path: z.strictObject({ account_id: z.string(), policy_id: z.string().optional() }),
  body: z.unknown().optional()
})

/** A notification policy body, as far as recognising it and finding its recipient need. */
const AlertingBody = z.object({
  alert_type: z.string(),
  filters: z.record(z.string(), z.array(z.string())).optional(),
  mechanisms: z.object({ email: z.array(z.object({ id: z.string() })).min(1) })
})

/** A body's stored name, apart from the rest of it. */
const NamedBody = z.looseObject({ name: z.unknown() })

/** The setting a body would be, as `recognise` reads it, and its recipient. */
function settingOf(body: unknown): { setting: ListedSetting; email: string } | null {
  const alerting = AlertingBody.safeParse(body)
  return alerting.success
    ? {
        setting: { target: 'alerting_policy', ...alerting.data },
        email: alerting.data.mechanisms.email[0].id
      }
    : null
}

/**
 * Whether a policy's stored name is the preset's for this threshold. The card
 * formats the number with the host webview's `Intl` and this runs on
 * workerd's, whose ICU data can differ ("1.5 TB", "1,5 TB", "1.5TB"), so the
 * number is read back, not compared as text, and must equal what the card's
 * own rendering reads as: a name can't claim another threshold.
 */
function nameFits(preset: ThresholdAlertPreset, name: unknown, limit: number): boolean {
  if (typeof name !== 'string' || name.length > 200) {
    return false
  }
  const [head, tail] = preset.name('\u0000').split('\u0000')
  if (!name.startsWith(head) || !name.endsWith(tail) || name.length <= head.length + tail.length) {
    return false
  }
  const label = name.slice(head.length, name.length - tail.length)
  // A number, then a unit if any, as Intl writes one: no other text, no stray spaces.
  if (!/^\d+(?:[.,]\d+)?(?:[ \u00a0\u202f]?[A-Za-z]{1,5})?$/.test(label)) {
    return false
  }
  const shown = parseLimitText(label, preset.unit.format)
  // The same number the card's own rendering reads as: equal at the name's precision, not merely close.
  return (
    shown !== null &&
    shown === parseLimitText(policyNumber(limit, preset.unit.format), preset.unit.format)
  )
}

/**
 * Whether a call to one of the preset's write tools is one its card makes: a
 * create or update whose body is what the card builds for some threshold and
 * an email address (`preset.policy`), its name read as a number, or a delete
 * by id.
 */
export function isPresetWrite(preset: ThresholdAlertPreset, call: ToolCall): boolean {
  const [create, update, remove] = preset.target.tools
  const args = WriteArgs.safeParse(call.arguments)
  if (!args.success || ![create, update, remove].includes(call.name)) {
    return false
  }
  const { path, body } = args.data
  // Create names no policy; update and delete name one.
  if ((call.name === create) !== (path.policy_id === undefined)) {
    return false
  }
  if (call.name === remove) {
    return body === undefined
  }
  const found = settingOf(body)
  const limit = found ? preset.recognise(found.setting)?.limit : undefined
  if (
    !found ||
    limit === undefined ||
    !Number.isFinite(limit) ||
    limit <= 0 ||
    !EMAIL.test(found.email)
  ) {
    return false
  }
  // Everything but the name compares exactly; the name is checked by its number.
  const given = NamedBody.safeParse(body)
  if (!given.success) {
    return false
  }
  const { name, ...rest } = given.data
  const { name: _built, ...built } = preset.policy(path.account_id, limit, found.email)
  return canonical(built) === canonical(rest) && nameFits(preset, name, limit)
}
