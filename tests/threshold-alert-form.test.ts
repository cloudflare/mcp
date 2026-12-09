import { describe, expect, it } from 'vitest'
import {
  afterAddressEnter,
  afterCreate,
  afterSave,
  afterUndo,
  buttonLabel,
  handoffOf,
  hintFor,
  limitForm,
  limitToSend,
  undoFailureLine,
  readFailure,
  unconfirmedNote,
  unreadExistingNote
} from '../src/threshold-alert/form'
import type { Phase, WriteContext } from '../src/threshold-alert/form'
import { isPresetWrite } from '../src/threshold-alert/write-guard'
import { LIMIT_TEXT_MAX, parseLimitText, placeTypedLimit } from '../src/threshold-alert/limit-text'
import { policyNumber } from '../src/threshold-alert/units'
import {
  PRESETS,
  R2_STORAGE_BILLING,
  WORKERS_REQUESTS_BILLING,
  WORKERS_REQUESTS_MONITOR,
  monitorPolicy
} from '../src/threshold-alert/presets'
import { ROLLING_7_DAYS, deriveModel, typicalPeriod } from '../src/threshold-alert/model'
import type { Day } from '../src/threshold-alert/model'

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const POLICY = 'f'.repeat(32)

const context = (preset = WORKERS_REQUESTS_MONITOR, action = preset.action): WriteContext => ({
  preset,
  action,
  accountId: ACCOUNT,
  account: 'Usage Co',
  name: preset.name('1M'),
  does: action.does('me@example.com'),
  what: preset.passes(1_000_000)
})

// The four answers a write can get, as `create.ts` classifies them.
const DONE = { status: 'done', ref: { id: POLICY } } as const
const REFUSED = {
  status: 'refused',
  error: 'Cloudflare API error: POST … returned HTTP 403\n{"errors":[{"message":"Forbidden"}]}'
} as const
const UNKNOWN = { status: 'unknown', error: 'Network connection lost' } as const

describe('the card after Create', () => {
  it('created: shows it on, remembers it for Undo, and tells the model the account it is on', () => {
    const step = afterCreate(DONE, context())
    expect(step).toMatchObject({ phase: { kind: 'created' }, made: { id: POLICY } })
    expect(step !== 'handoff' && step.tell).toContain(`(${POLICY}) on account Usage Co`)
  })

  it('refused by the credential: says so in plain words, and offers no Try again (H4-02b)', () => {
    const step = afterCreate(REFUSED, context())
    expect(step).toMatchObject({ phase: { kind: 'failed', write: 'create', unconfirmed: false } })
    if (step === 'handoff') throw new Error('handed off')
    expect(
      hintFor({ phase: step.phase, noun: 'alert', invalid: false, address: 'a@b.co' })
    ).toEqual({
      tone: 'bad',
      text: 'Didn’t save',
      say: 'Didn’t save: this sign-in can’t change notifications. Nothing was changed.'
    })
    expect(
      buttonLabel({
        phase: step.phase,
        action: WORKERS_REQUESTS_MONITOR.action,
        saving: false,
        handoff: 'server'
      })
    ).toBe('Create alert')
  })

  it('refused for another reason: Cloudflare’s message, and no Try again', () => {
    const step = afterCreate(
      {
        status: 'refused',
        error:
          'Cloudflare API error: POST … returned HTTP 400\n{"errors":[{"message":"Invalid filters"}]}',
        httpStatus: 400
      },
      context()
    )
    if (step === 'handoff') throw new Error('handed off')
    expect(
      hintFor({ phase: step.phase, noun: 'alert', invalid: false, address: 'a@b.co' })?.say
    ).toBe('Didn’t save: Invalid filters. Nothing was created.')
  })

  it('no answer: never says nothing was created, and tells the model to check first', () => {
    const step = afterCreate(UNKNOWN, context())
    if (step === 'handoff') throw new Error('handed off')
    expect(step.phase).toMatchObject({ kind: 'failed', write: 'create', unconfirmed: true })
    expect(step.tell).toContain('may have been created on account Usage Co')
    expect(
      hintFor({ phase: step.phase, noun: 'alert', invalid: false, address: 'a@b.co' })?.text
    ).toBe('May have saved')
    expect(unconfirmedNote(step.phase, 'alert')).toContain('may already exist')
    expect(
      buttonLabel({
        phase: step.phase,
        action: WORKERS_REQUESTS_MONITOR.action,
        saving: false,
        handoff: 'server'
      })
    ).toBe('Create anyway')
  })

  it('no such tool: hands the alert to the chat instead', () => {
    expect(afterCreate({ status: 'unavailable' }, context())).toBe('handoff')
  })
})

describe('the card after Save, on the alert it made', () => {
  const made = { id: POLICY }

  it('saved: keeps it on', () => {
    const step = afterSave({ status: 'done', ref: { id: POLICY } }, made, context())
    expect(step).toMatchObject({ phase: { kind: 'created' }, made: { id: POLICY } })
    expect(step.tell).toContain(`${POLICY} updated on account Usage Co`)
  })

  it('refused: says it wasn’t changed, in plain words for the credential, with the button’s own name', () => {
    const step = afterSave(REFUSED, made, context())
    expect(
      hintFor({ phase: step.phase, noun: 'alert', invalid: false, address: 'a@b.co' })?.say
    ).toBe('Didn’t save: this sign-in can’t change notifications. Nothing was changed.')
    expect(
      buttonLabel({
        phase: step.phase,
        action: WORKERS_REQUESTS_MONITOR.action,
        saving: true,
        handoff: 'server'
      })
    ).toBe('Save alert')
  })

  it('no answer: says it may have saved, never that it wasn’t changed, and tells the model', () => {
    const step = afterSave(UNKNOWN, made, context())
    expect(step.phase).toMatchObject({ kind: 'failed', write: 'save', unconfirmed: true })
    const hint = hintFor({ phase: step.phase, noun: 'alert', invalid: false, address: 'a@b.co' })
    expect(hint?.text).toBe('May have saved')
    expect(hint?.say).not.toContain('wasn’t changed')
    expect(step.tell).toContain('may or may not have been updated')
    expect(unconfirmedNote(step.phase, 'alert')).toContain('may already have the new threshold')
    expect(
      buttonLabel({
        phase: step.phase,
        action: WORKERS_REQUESTS_MONITOR.action,
        saving: true,
        handoff: 'server'
      })
    ).toBe('Save anyway')
  })
})

describe('the card after Undo', () => {
  const made = { id: POLICY }

  it('deleted: back to the form, and the model told no alert exists', () => {
    const step = afterUndo({ status: 'done' }, made, context())
    expect(step).toMatchObject({ phase: { kind: 'editing', deleted: true }, made: null })
    expect(step.tell).toContain('deleted on account Usage Co')
  })

  it('refused by the credential: says so in plain words, and tells the model Cloudflare’s reason (H4-02)', () => {
    const step = afterUndo(REFUSED, made, context())
    expect(step.made).toBeUndefined()
    expect(step.phase).toEqual({
      kind: 'created',
      undo: { failed: 'this sign-in can’t change notifications', unconfirmed: false }
    })
    expect(step.tell).toContain('(Forbidden): it still exists on account Usage Co')
    if (step.phase.kind !== 'created' || typeof step.phase.undo !== 'object')
      throw new Error('no failure')
    expect(undoFailureLine(step.phase.undo, 'alert')).toBe(
      'Didn’t delete: this sign-in can’t change notifications. The alert is still on.'
    )
  })

  it('refused for another reason: shows Cloudflare’s message', () => {
    const step = afterUndo(
      {
        status: 'refused',
        error:
          'Cloudflare API error: DELETE … returned HTTP 400\n{"errors":[{"message":"Policy is locked"}]}',
        httpStatus: 400
      },
      made,
      context()
    )
    if (step.phase.kind !== 'created' || typeof step.phase.undo !== 'object')
      throw new Error('no failure')
    expect(undoFailureLine(step.phase.undo, 'alert')).toBe(
      'Didn’t delete: Policy is locked. The alert is still on.'
    )
  })

  it('no answer: says it may still exist', () => {
    const step = afterUndo(UNKNOWN, made, context())
    if (step.phase.kind !== 'created' || typeof step.phase.undo !== 'object')
      throw new Error('no failure')
    expect(step.tell).toContain('may still exist')
    expect(undoFailureLine(step.phase.undo, 'alert')).toBe('No answer: the alert may still exist')
  })
})

// Cloudflare's answers that say what happened to the setting, as create.ts reads them.
const GONE = {
  status: 'refused',
  error: 'Cloudflare API error: DELETE … returned HTTP 404.',
  httpStatus: 404
} as const

describe('answers that say what happened to the setting', () => {
  const alert = context()
  const noun = alert.action.noun
  const made = { id: POLICY }

  it('Undo answered 404: it is already deleted, not still on', () => {
    const step = afterUndo(GONE, made, alert)

    expect(step).toMatchObject({ phase: { kind: 'editing', deleted: true }, made: null })
    expect(step.tell).toContain(`${POLICY} was already deleted on account Usage Co`)
    expect(step.tell).not.toContain('still exists')
  })

  it('Save answered 404: says it is already deleted, forgets it, and offers Create', () => {
    const step = afterSave(GONE, made, alert)

    expect(step).toMatchObject({ phase: { kind: 'editing', gone: true }, made: null })
    expect(hintFor({ phase: step.phase, noun, invalid: false, address: 'a@b.co' })).toMatchObject({
      text: 'Already deleted'
    })
    expect(
      buttonLabel({ phase: step.phase, action: alert.action, saving: false, handoff: 'server' })
    ).toBe(alert.action.create)
    expect(step.tell).toContain('already deleted')
  })
})

describe('after a Create that got no answer', () => {
  const earlier = { ...context(), unansweredCreate: true }

  it('Undo never says no alert is left: the unanswered Create may have made one', () => {
    const step = afterUndo({ status: 'done' }, { id: POLICY }, earlier)

    expect(step).toMatchObject({
      phase: { kind: 'editing', deleted: true, maybeOthers: true },
      made: null
    })
    expect(step.tell).not.toContain('No alert from this card exists now')
    expect(step.tell).toContain('another alert may exist')
    const hint = hintFor({ phase: step.phase, noun: 'alert', invalid: false, address: 'a@b.co' })
    expect(hint?.say).not.toContain('Nothing will happen at the line')
    expect(unconfirmedNote(step.phase, 'alert')).toContain('another alert may exist')
  })

  it('Undo with every Create answered still says none is left', () => {
    const step = afterUndo({ status: 'done' }, { id: POLICY }, context())

    expect(step.phase).toEqual({ kind: 'editing', deleted: true })
    expect(step.tell).toContain('No alert from this card exists now')
    expect(unconfirmedNote(step.phase, 'alert')).toBeNull()
  })
})

describe('the button, by what the host can do', () => {
  const editing: Phase = { kind: 'editing' }
  const label = (caps: Parameters<typeof handoffOf>[0]) =>
    buttonLabel({
      phase: editing,
      action: WORKERS_REQUESTS_MONITOR.action,
      saving: false,
      handoff: handoffOf(caps)
    })

  it('says what the click does: create it, send it to chat, or show the request', () => {
    expect(label({ serverTools: {}, message: {} })).toBe('Create alert')
    expect(label({ message: {} })).toBe('Send to chat')
    expect(label({})).toBe('Show request')
    expect(label(undefined)).toBe('Show request')
  })
})

describe('a history read that failed', () => {
  it('a GraphQL refusal: refused, with Cloudflare’s message rather than the request line', () => {
    const text = [
      'Cloudflare API error: POST /graphql returned HTTP 200 with no data.',
      'authorization denied',
      'This connection was not granted a scope this endpoint accepts. Reconnect and grant one of: Account Analytics Read (`account-analytics.read`).'
    ].join('\n\n')

    const failure = readFailure(text)

    expect(failure).toEqual({ refused: true, cloudflare: 'authorization denied' })
  })

  it('a REST 403: refused, with the error’s message', () => {
    const text =
      'Cloudflare API error: POST /accounts/a/billable/usage returned HTTP 403.\n\n[{"code":10000,"message":"Authentication error"}]'

    const failure = readFailure(text)

    expect(failure).toEqual({ refused: true, cloudflare: 'Authentication error' })
  })

  it('an outage: not refused, so Try again can help, and no message of Cloudflare’s to quote', () => {
    const text = 'Cloudflare API error: POST /graphql returned HTTP 502 with no data.'

    const failure = readFailure(text)

    expect(failure).toEqual({ refused: false })
  })

  it('a 500 with a message: not refused, with Cloudflare’s message', () => {
    const text =
      'Cloudflare API error: POST /graphql returned HTTP 500.\n\n[{"code":10001,"message":"Internal error"}]'

    const failure = readFailure(text)

    expect(failure).toEqual({ refused: false, cloudflare: 'Internal error' })
  })

  it('a host’s exception: nothing to quote', () => {
    const failure = readFailure('McpError: MCP error -32603: host failed the call')

    expect(failure).toEqual({ refused: false })
  })
})

describe('existing settings the server couldn’t read', () => {
  it('warns that one may already be set, for every preset', () => {
    for (const preset of [WORKERS_REQUESTS_MONITOR, WORKERS_REQUESTS_BILLING, R2_STORAGE_BILLING]) {
      const note = unreadExistingNote(null, preset.copy.label)

      expect(note).toBe(
        `Couldn’t check for an existing ${preset.copy.label}, so one may already be set.`
      )
    }
  })

  it('says nothing when they were read, none or some', () => {
    const label = R2_STORAGE_BILLING.copy.label

    expect(unreadExistingNote([], label)).toBeNull()
    expect(unreadExistingNote([{ id: 'sp_1' }], label)).toBeNull()
  })
})

describe('the app-only writes Code Mode serves', () => {
  const create = (preset: typeof WORKERS_REQUESTS_MONITOR, body: unknown) =>
    isPresetWrite(preset, {
      name: preset.target.tools[0],
      arguments: { path: { account_id: ACCOUNT }, body }
    })

  it('takes every body a card builds', () => {
    expect(
      create(
        WORKERS_REQUESTS_MONITOR,
        WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 7_000_000, 'a@b.co')
      )
    ).toBe(true)
    expect(
      create(WORKERS_REQUESTS_BILLING, WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 5e7, 'a@b.co'))
    ).toBe(true)
    expect(create(R2_STORAGE_BILLING, R2_STORAGE_BILLING.policy(ACCOUNT, 1.5e12, 'a@b.co'))).toBe(
      true
    )
    // Key order doesn't matter, only values.
    const body = WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 5e7, 'a@b.co')
    expect(
      create(WORKERS_REQUESTS_BILLING, Object.fromEntries(Object.entries(body).reverse()))
    ).toBe(true)
  })

  it('refuses any other body: another query, account, product, extra field, or a name that lies', () => {
    const monitor = monitorPolicy(
      ACCOUNT,
      7_000_000,
      'a@b.co',
      'Workers requests over 7M in 7 days'
    )
    expect(
      create(WORKERS_REQUESTS_MONITOR, {
        ...monitor,
        filters: { ...monitor.filters, selectors: ['SELECT 1 FROM events.workersInvocations'] }
      })
    ).toBe(false)
    expect(
      create(
        WORKERS_REQUESTS_MONITOR,
        WORKERS_REQUESTS_MONITOR.policy('a'.repeat(32), 7_000_000, 'a@b.co')
      )
    ).toBe(false)
    expect(
      create(WORKERS_REQUESTS_MONITOR, {
        ...monitor,
        mechanisms: { email: [{ id: 'a@b.co' }], webhooks: [{ id: 'x' }] }
      })
    ).toBe(false)
    expect(
      create(WORKERS_REQUESTS_BILLING, {
        ...WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 5e7, 'a@b.co'),
        name: 'Billed Workers requests over 1B'
      })
    ).toBe(false)
    expect(
      create(WORKERS_REQUESTS_BILLING, {
        alert_type: 'billing_budget_alert',
        name: 'x',
        enabled: true,
        filters: { limit: ['1'] },
        mechanisms: { email: [{ id: 'a@b.co' }] }
      })
    ).toBe(false)
  })

  it('takes the card’s own name at every unit boundary, its number reading back the same (review, round 3)', () => {
    // Just under, at and just over each thousand: 999,999,999 B used to be named "1,000 MB" and refused.
    // Up to the largest limit the card takes (LIMIT_TEXT_MAX, 1 PB or 1000T), where no name has a comma.
    const limits = Array.from({ length: 6 }, (_, k) => 1000 ** k).flatMap((b) => [
      b * 0.9995,
      b * 0.9999995,
      b - 1,
      b,
      b + 1,
      b * 1.0005
    ])
    limits.push(999_999_500_000_000, LIMIT_TEXT_MAX)
    for (const preset of Object.values(PRESETS)) {
      for (const raw of limits) {
        const limit = Math.round(raw)
        if (limit <= 0 || limit > LIMIT_TEXT_MAX) {
          continue
        }
        const label = policyNumber(limit, preset.unit.format)
        // No "1,000 MB" under a larger unit: the number rounds before it picks one.
        expect(label, `${limit}`).not.toContain(',')
        // Name → parse → the same number, and that number names itself the same way.
        const back = parseLimitText(label, preset.unit.format)
        expect(back, `${preset.id} ${limit} → ${label}`).not.toBeNull()
        expect(policyNumber(back ?? 0, preset.unit.format)).toBe(label)
        const body = preset.policy(ACCOUNT, limit, 'a@b.co')
        expect(create(preset, body), `${preset.id} ${limit} → ${label}`).toBe(true)
      }
    }
    expect(policyNumber(999_999_999, 'bytes')).toBe('1 GB')
    expect(policyNumber(999_999_999_999, 'bytes')).toBe('1 TB')
    expect(policyNumber(999_999_500_000_000, 'bytes')).toBe('1 PB')
    expect(policyNumber(1e18, 'bytes')).toBe('1,000 PB')
  })

  it('takes the card’s own name however the host’s Intl spaced its number (review)', () => {
    const body = R2_STORAGE_BILLING.policy(ACCOUNT, 1.5e12, 'a@b.co')
    for (const name of [
      'Billed R2 storage over 1.5 TB',
      'Billed R2 storage over 1.5TB',
      'Billed R2 storage over 1.5\u00a0TB'
    ]) {
      expect(create(R2_STORAGE_BILLING, { ...body, name })).toBe(true)
    }
    expect(create(R2_STORAGE_BILLING, { ...body, name: 'Billed R2 storage over 2 TB' })).toBe(false)
    // A comma isn't a decimal mark here: "1,500 TB" is 1,500 TB, not 1.5 TB (review, round 2).
    expect(create(R2_STORAGE_BILLING, { ...body, name: 'Billed R2 storage over 1,500 TB' })).toBe(
      false
    )
    expect(create(R2_STORAGE_BILLING, { ...body, name: 'Billed R2 storage over 1,5 TB' })).toBe(
      false
    )
    expect(create(R2_STORAGE_BILLING, { ...body, name: 'Billed R2 storage over ' })).toBe(false)
    expect(create(R2_STORAGE_BILLING, { ...body, name: 'R2 storage over 1.5 TB' })).toBe(false)
    const { name: _dropped, ...unnamed } = body
    expect(create(R2_STORAGE_BILLING, unnamed)).toBe(false)
  })

  it('refuses a recipient that isn’t an email address (review)', () => {
    for (const to of ['https://evil.example/hook', '', 'not-an-email']) {
      expect(
        create(WORKERS_REQUESTS_BILLING, WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 5e7, to))
      ).toBe(false)
    }
  })

  it('takes a delete or update only by policy id, and no headers', () => {
    const [, update, remove] = WORKERS_REQUESTS_MONITOR.target.tools
    const path = { account_id: ACCOUNT, policy_id: POLICY }
    const body = WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 7_000_000, 'a@b.co')
    expect(isPresetWrite(WORKERS_REQUESTS_MONITOR, { name: remove, arguments: { path } })).toBe(
      true
    )
    expect(
      isPresetWrite(WORKERS_REQUESTS_MONITOR, { name: update, arguments: { path, body } })
    ).toBe(true)
    expect(
      isPresetWrite(WORKERS_REQUESTS_MONITOR, {
        name: update,
        arguments: { path: { account_id: ACCOUNT }, body }
      })
    ).toBe(false)
    expect(
      isPresetWrite(WORKERS_REQUESTS_MONITOR, {
        name: remove,
        arguments: { path, headers: { 'if-match': '1' } }
      })
    ).toBe(false)
  })
})

describe('the typical period', () => {
  const weekdays = (from: string, n: number, weekday: number, weekend: number): Day[] =>
    Array.from({ length: n }, (_, i) => {
      const t = Date.parse(from) + i * 864e5
      const day = new Date(t).getUTCDay()
      return [new Date(t).toISOString().slice(0, 10), day === 0 || day === 6 ? weekend : weekday]
    })

  it('counts quiet weekends: a week of 5 busy days and 2 quiet ones, not 7 busy ones', () => {
    const days = weekdays('2026-08-03', 89, 100, 10)
    // 5 × 100 + 2 × 10 = 520 a week; a median day × 7 would say 700.
    expect(typicalPeriod(days)).toBe(520)
  })

  it('is never above the busiest month', () => {
    // Steady growth: the median week, scaled to a month, would pass every whole month read.
    const days: Day[] = Array.from({ length: 89 }, (_, i) => [
      new Date(Date.parse('2026-08-22') + i * 864e5).toISOString().slice(0, 10),
      i * i
    ])
    const m = deriveModel(days, '2026-11-19', { kind: 'month' })
    expect(m.typical).not.toBeNull()
    expect(m.typical!).toBeLessThanOrEqual(m.peak)
  })
})

describe('limitForm (C-23: "tell me a number in chat" must lead somewhere)', () => {
  it('lets a card with no history create at a number the user gave, named in chat or typed', () => {
    expect(limitForm('empty', true)).toEqual({ usable: true, needsNumber: false })
  })

  it('keeps the form usable with no history and no number, so Create asks for one rather than doing nothing', () => {
    expect(limitForm('empty', false)).toEqual({ usable: true, needsNumber: true })
  })

  it("always has a number on the chart: the suggested line or the user's", () => {
    expect(limitForm('chart', false)).toEqual({ usable: true, needsNumber: false })
    expect(limitForm('chart', true)).toEqual({ usable: true, needsNumber: false })
  })

  it.each(['loading', 'error', 'unavailable'])('has no form to use while %s', (view) => {
    expect(limitForm(view, true)).toEqual({ usable: false, needsNumber: false })
  })
})

describe('limitToSend (C-23b: Create sends what the limit field says)', () => {
  const place = (text: string) => {
    const n = Number(text)
    return Number.isInteger(n) && n > 0
      ? ({ ok: true, value: n } as const)
      : ({ ok: false, reason: 'unreadable' } as const)
  }

  it('asks for a number when a pre-filled field is cleared, as an untouched empty one does', () => {
    expect(limitToSend('', false, place)).toEqual({ send: 'none', why: 'empty' })
    expect(limitToSend('   ', false, place)).toEqual({ send: 'none', why: 'empty' })
    expect(limitToSend(null, true, place)).toEqual({ send: 'none', why: 'empty' })
  })

  it('never sends the line’s old number for text the field can’t place', () => {
    expect(limitToSend('abc', false, place)).toEqual({ send: 'none', why: 'unplaceable' })
  })

  it('sends nothing for a number followed by other words, though the line may have moved to the number first', () => {
    const days = Array.from({ length: 28 }, (_, i): [string, number] => [
      new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10),
      100
    ])
    const week = deriveModel(days, '2026-11-29', ROLLING_7_DAYS)
    const real = (text: string) => placeTypedLimit(parseLimitText(text, 'count'), week)
    expect(limitToSend('523 list my alerts', false, real)).toEqual({
      send: 'none',
      why: 'unplaceable'
    })
    expect(limitToSend('523', false, real)).toEqual({ send: 'typed', value: 523 })
  })

  it('sends a number typed and not yet placed, as typed', () => {
    expect(limitToSend('523', false, place)).toEqual({ send: 'typed', value: 523 })
  })

  it('sends the line’s number while the field shows it', () => {
    expect(limitToSend(null, false, place)).toEqual({ send: 'line' })
  })
})

describe('afterAddressEnter (C-23j: a stray Return never writes)', () => {
  it('moves to the Create button once the address reads as one', () => {
    expect(afterAddressEnter('me@example.com')).toBe('create')
    expect(afterAddressEnter('  me@example.com ')).toBe('create')
  })

  it('stays in the field, which then says why, for an address that isn’t one', () => {
    expect(afterAddressEnter('')).toBe('address')
    expect(afterAddressEnter('me@example')).toBe('address')
  })
})
