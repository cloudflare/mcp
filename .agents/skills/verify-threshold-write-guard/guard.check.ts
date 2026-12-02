/**
 * The write guard (src/threshold-alert/write-guard.ts) on generated calls,
 * against an oracle written from its promise, not from its code.
 *
 *   npx tsx .agents/skills/verify-threshold-write-guard/guard.check.ts [--seed N] [--cases N]
 *
 * G1 complete: every call a card makes (create, Save, Undo) is accepted, for
 *    every preset, action, limit the card can hold and address it can send.
 * G2 sound: a call is accepted only if it is a delete by id, or a create or
 *    update whose body equals preset.policy(account, limit, email, action) for
 *    some limit > 0, email and action of that preset. The oracle searches the
 *    body's own numbers and strings for such a triple.
 * G3 recognised: a card's body, as listed back from Cloudflare, is recognised
 *    by its own preset with the card's threshold and the right kind, and by no
 *    preset of another unit among the App's related presets.
 *
 * Exit 0 when every case agrees with the oracle.
 */
import { isPresetWrite } from '../../../src/threshold-alert/write-guard'
import {
  PRESETS,
  R2_STORAGE_BILLING,
  WORKERS_REQUESTS_BILLING,
  WORKERS_REQUESTS_MONITOR,
  WORKERS_SPEND,
  recogniseAmong
} from '../../../src/threshold-alert/presets'
import type {
  ListedSetting,
  PolicyBody,
  ThresholdAlertPreset,
  ToolCall
} from '../../../src/threshold-alert/presets'
import { clamp, snapTo, stepOf } from '../../../src/threshold-alert/model'

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? Number(process.argv[i + 1]) : fallback
}
const SEED = arg('--seed', 20261127)
const CASES = arg('--cases', 4000)

// A small seeded PRNG (mulberry32), so a failure reproduces with its seed.
let state = SEED >>> 0
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(rand() * xs.length)]!

const ACCOUNTS = ['023e105f4ecef8ad9ca31a8372d0c353', 'a'.repeat(32)]
const EMAILS = [
  'me@example.com',
  'Ops+alerts@Example.co.uk',
  'ünïcødé@exämple.de',
  "o'brien@example.com",
  ' spaced@example.com'
]
const ALL = Object.values(PRESETS)
/** Each App's related presets, as its tool.ts passes them. */
const RELATED: ReadonlyMap<ThresholdAlertPreset, ReadonlyArray<ThresholdAlertPreset>> = new Map([
  [WORKERS_REQUESTS_MONITOR, [WORKERS_REQUESTS_MONITOR, WORKERS_REQUESTS_BILLING]],
  [WORKERS_REQUESTS_BILLING, [WORKERS_REQUESTS_MONITOR, WORKERS_REQUESTS_BILLING]],
  [R2_STORAGE_BILLING, [R2_STORAGE_BILLING]],
  [WORKERS_SPEND, [WORKERS_SPEND]]
])

/**
 * A limit the card can hold (usage-alert-app.tsx): the opening value,
 * `summary.suggestedLimit × unit.modelScale` (dollars × 100 carries float
 * noise), or a value the slider snapped (`snapTo(v, stepOf(top))`), clamped
 * to the chart.
 */
function cardLimit(preset: ThresholdAlertPreset): number {
  const scale = preset.unit.modelScale ?? 1
  const magnitude = 10 ** Math.floor(rand() * (preset.unit.format === 'bytes' ? 15 : 11))
  const raw = Math.max(1, Math.round(rand() * 9 * magnitude))
  switch (Math.floor(rand() * 3)) {
    case 0:
      // The opening line: the summary rounds cents to dollars, the card multiplies back.
      return (Math.round(raw) / scale) * scale
    case 1: {
      const top = raw * (1 + rand())
      return clamp(snapTo(raw, stepOf(top)), stepOf(10), Number.MAX_SAFE_INTEGER)
    }
    default:
      return raw
  }
}

const canonical = (v: unknown) =>
  JSON.stringify(v, (_k, x: unknown) =>
    typeof x === 'object' && x !== null && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x
  )

/** Every number, numeric string and string in a value: the oracle's candidates. */
function leaves(
  v: unknown,
  out: { nums: Set<number>; strs: Set<string> } = { nums: new Set(), strs: new Set() }
) {
  if (typeof v === 'number') out.nums.add(v)
  else if (typeof v === 'string') {
    out.strs.add(v)
    if (v.trim() !== '' && Number.isFinite(Number(v))) out.nums.add(Number(v))
  } else if (v && typeof v === 'object') for (const x of Object.values(v)) leaves(x, out)
  return out
}

/** G2's oracle: is this call one the preset's card could have made? */
function oracle(preset: ThresholdAlertPreset, call: ToolCall): boolean {
  const [create, update, remove] = preset.target.tools
  const args = call.arguments as Record<string, any>
  const keys = Object.keys(args)
  if (!keys.every((k) => ['path', 'headers', 'body'].includes(k))) return false
  const path = args.path
  if (!path || typeof path !== 'object' || typeof path.account_id !== 'string') return false
  if (
    !Object.keys(path).every(
      (k) => k === 'account_id' || (k === 'policy_id' && typeof path.policy_id === 'string')
    )
  )
    return false
  if (![create, update, remove].includes(call.name)) return false
  if ((call.name === create) !== (path.policy_id === undefined)) return false
  if (args.headers !== undefined) {
    const h = args.headers
    const ok =
      preset.target.kind === 'spend_policy' &&
      call.name !== create &&
      h &&
      typeof h === 'object' &&
      Object.keys(h).length === 1 &&
      typeof h['if-match'] === 'string'
    if (!ok) return false
  }
  if (call.name === remove) return args.body === undefined
  const { nums, strs } = leaves(args.body)
  const want = canonical(args.body)
  for (const limit of nums) {
    if (!(limit > 0) || !Number.isFinite(limit)) continue
    for (const email of strs)
      for (const action of preset.actions)
        if (canonical(preset.policy(path.account_id, limit, email, action.id)) === want) return true
  }
  return false
}

const failures: Array<string> = []
const fail = (rule: string, what: string) => {
  if (failures.length < 20) console.log(`FAIL ${rule}: ${what}`)
  failures.push(rule)
}
let accepted = 0
let refused = 0

/** One mutation of a JSON value: change, drop or add a field, anywhere. */
function mutate(v: any): any {
  if (Array.isArray(v)) {
    if (v.length && rand() < 0.7) {
      const i = Math.floor(rand() * v.length)
      const copy = [...v]
      copy[i] = mutate(copy[i])
      return copy
    }
    return rand() < 0.5 ? [...v, mutate(v[0] ?? 'x')] : v.slice(1)
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v)
    const r = rand()
    if (keys.length && r < 0.6) {
      const k = pick(keys)
      return { ...v, [k]: mutate(v[k]) }
    }
    if (keys.length && r < 0.8) {
      const { [pick(keys)]: _dropped, ...rest } = v
      return rest
    }
    return {
      ...v,
      [pick(['extra', 'enabled', 'alert_interval', 'description', 'filters'])]: mutate('x')
    }
  }
  if (typeof v === 'number')
    return pick([v + 1, v - 1, -v, 0, v * 10, v + 0.5, Number.NaN, String(v)])
  if (typeof v === 'string')
    return pick([`${v}x`, '', v.toUpperCase(), String(Number(v) + 1), `${v} `, 'workers'])
  if (typeof v === 'boolean') return !v
  return pick([1, 'x', null, {}])
}

for (let n = 0; n < CASES; n++) {
  const preset = pick(ALL)
  const action = pick(preset.actions)
  const account = pick(ACCOUNTS)
  const email = pick(EMAILS).trim() // the card sends `email.trim()`
  const limit = cardLimit(preset)
  const body: PolicyBody = preset.policy(account, limit, email, action.id)
  const ref =
    preset.target.kind === 'spend_policy'
      ? { id: 'p'.repeat(32), version: 1 + Math.floor(rand() * 9) }
      : { id: 'p'.repeat(32) }
  const calls = {
    create: preset.target.create(account, body),
    update: preset.target.update(account, ref, body),
    remove: preset.target.remove(account, ref)
  }

  // G1: everything the card sends is accepted.
  for (const [kind, call] of Object.entries(calls)) {
    if (!isPresetWrite(preset, call))
      fail('G1', `${preset.id} ${action.id} ${kind} refused at limit ${limit} for ${email}`)
  }

  // G3: listed back, the body is recognised by its preset with the card's threshold and kind.
  const listed = (
    preset.target.kind === 'spend_policy'
      ? { target: 'spend_policy', ...body }
      : { target: 'alerting_policy', ...body }
  ) as ListedSetting
  const own = preset.recognise(listed)
  const expectedLimit = preset.target.kind === 'spend_policy' ? Math.round(limit) : limit
  const kind =
    preset.target.kind === 'spend_policy'
      ? action.id === 'usage_block'
        ? 'spend_limit'
        : 'spend_alert'
      : preset.alertType === 'custom_analytics'
        ? 'monitor'
        : 'billing'
  if (!own || own.limit !== expectedLimit || own.kind !== kind)
    fail('G3', `${preset.id} ${action.id} at ${limit} recognised as ${JSON.stringify(own)}`)
  const among = recogniseAmong(RELATED.get(preset)!, listed)
  if (!among || among.kind !== kind)
    fail('G3', `${preset.id} ${action.id} among related recognised as ${JSON.stringify(among)}`)
  for (const other of ALL) {
    if (other !== preset && other.unit.format !== preset.unit.format && other.recognise(listed))
      fail('G3', `${preset.id}'s body recognised by ${other.id}`)
  }

  // G2, shapes: every card's calls with If-Match, policy_id, a body or the tool swapped.
  const [createTool, updateTool, removeTool] = preset.target.tools
  const a = (c: ToolCall) => c.arguments as Record<string, any>
  const shapes: Array<ToolCall> = [
    { name: createTool, arguments: { ...a(calls.create), headers: { 'if-match': '1' } } },
    {
      name: createTool,
      arguments: { ...a(calls.create), path: { ...a(calls.create).path, policy_id: ref.id } }
    },
    { name: updateTool, arguments: { ...a(calls.update), headers: { 'if-match': '1' } } },
    { name: updateTool, arguments: { ...a(calls.update), path: { account_id: account } } },
    { name: removeTool, arguments: { ...a(calls.remove), body } },
    { name: removeTool, arguments: { ...a(calls.remove), headers: { 'if-match': '1' } } },
    { name: removeTool, arguments: { path: { account_id: account } } },
    { name: updateTool, arguments: { ...a(calls.update), extra: true } },
    {
      name: pick(ALL.filter((p) => p.target !== preset.target)).target.tools[0],
      arguments: a(calls.create)
    }
  ]
  for (const call of shapes) {
    const got = isPresetWrite(preset, call)
    if (got !== oracle(preset, call))
      fail(
        'G2',
        `${preset.id}: guard ${got ? 'accepts' : 'refuses'} shape ${JSON.stringify(call).slice(0, 300)}`
      )
  }

  // G2: a mutated call is accepted exactly when the oracle finds it a card's.
  for (const base of Object.values(calls)) {
    let call: ToolCall = { name: base.name, arguments: base.arguments }
    const r = rand()
    if (r < 0.15)
      call = {
        ...call,
        name: pick([...preset.target.tools, 'alerting_policies_list', ...pick(ALL).target.tools])
      }
    else if (r < 0.3) call = { ...call, arguments: mutate(call.arguments) }
    else
      call = {
        ...call,
        arguments: { ...call.arguments, body: mutate((call.arguments as any).body ?? {}) }
      }
    if (rand() < 0.3) call = { ...call, arguments: mutate(call.arguments) }
    const got = isPresetWrite(preset, call)
    const want = oracle(preset, call)
    got ? accepted++ : refused++
    if (got !== want)
      fail(
        'G2',
        `${preset.id}: guard ${got ? 'accepts' : 'refuses'}, oracle ${want ? 'accepts' : 'refuses'}: ${JSON.stringify(call).slice(0, 400)}`
      )
  }
}

console.log(
  `${CASES} cards (seed ${SEED}); ${accepted} mutated calls accepted, ${refused} refused; ${failures.length ? `${failures.length} failure(s): ${[...new Set(failures)].join(', ')}` : 'G1, G2, G3 hold'}`
)
process.exit(failures.length ? 1 : 0)
