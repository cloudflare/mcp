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
 * workerd's, whose ICU data can differ in spacing ("1.5 TB", "1.5TB", a no-break space), so the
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
  // A number, then a unit if any, as Intl writes one: no other text, no stray spaces. Only `.` marks
  // decimals: the card formats names in English (policyNumber), so builds differ only in spacing, and
  // "1,500 TB" would read as 1.5 TB to the parser but 1.5 PB to a person.
  if (!/^\d+(?:\.\d+)?(?:[ \u00a0\u202f]?[A-Za-z]{1,5})?$/.test(label)) {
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
  const card = cardThreshold(preset, body)
  // Everything but the name compares exactly; the name is checked by its number.
  const given = NamedBody.safeParse(body)
  if (!card || !given.success) {
    return false
  }
  const { name, ...rest } = given.data
  const { name: _built, ...built } = preset.policy(path.account_id, card.limit, card.email)
  return canonical(built) === canonical(rest) && nameFits(preset, name, card.limit)
}

/** The threshold and recipient a policy or body would have as one of the preset's, or `null`. */
function cardThreshold(
  preset: ThresholdAlertPreset,
  policy: unknown
): { readonly limit: number; readonly email: string } | null {
  const found = settingOf(policy)
  const limit = found ? preset.recognise(found.setting)?.limit : undefined
  return found &&
    limit !== undefined &&
    Number.isFinite(limit) &&
    limit > 0 &&
    EMAIL.test(found.email)
    ? { limit, email: found.email }
    : null
}

/** A notification policy as Cloudflare stores and returns it, as far as a card's policy has it. */
const StoredPolicy = z.looseObject({
  name: z.unknown(),
  alert_type: z.string(),
  alert_interval: z.string().optional(),
  filters: z.record(z.string(), z.array(z.string())).optional(),
  mechanisms: z.record(z.string(), z.array(z.looseObject({ id: z.string() })))
})

/** A record without its empty lists: Cloudflare may return a mechanism or filter a policy doesn't use as `[]`. */
const withoutEmpty = <V>(record: Readonly<Record<string, ReadonlyArray<V>>> = {}) =>
  Object.fromEntries(Object.entries(record).filter(([, list]) => list.length > 0))

/**
 * Whether a policy on the account is one the preset's card made: what
 * `preset.policy` builds for its own threshold and recipient, so one email
 * and nothing else, the card's exact filters (the monitor's exact selector)
 * and a name that reads as its threshold. `recognise` alone only says "an
 * alert on the same number": a hand-made monitor that pages PagerDuty, or a
 * dashboard billing alert routed to a webhook, is one of those but not a
 * card's (#421 review, sam-huckaby). What Cloudflare adds when it stores a
 * policy (its id, times, description, empty lists) and `enabled`, which the
 * dashboard can toggle, aren't compared.
 */
export function isCardPolicy(
  preset: ThresholdAlertPreset,
  accountId: string,
  policy: unknown
): boolean {
  const card = cardThreshold(preset, policy)
  const stored = StoredPolicy.safeParse(policy)
  if (!card || !stored.success) {
    return false
  }
  const {
    name: _name,
    enabled: _enabled,
    ...built
  } = preset.policy(accountId, card.limit, card.email)
  const mechanisms = withoutEmpty(stored.data.mechanisms)
  const seen = {
    alert_type: stored.data.alert_type,
    filters: withoutEmpty(stored.data.filters),
    mechanisms: Object.fromEntries(
      Object.entries(mechanisms).map(([kind, list]) => [kind, list.map(({ id }) => ({ id }))])
    ),
    // Only when the card sets one: otherwise Cloudflare's default is not the card's to judge
    // (`undefined` drops out of the comparison).
    alert_interval: 'alert_interval' in built ? stored.data.alert_interval : undefined
  }
  return canonical(built) === canonical(seen) && nameFits(preset, stored.data.name, card.limit)
}
