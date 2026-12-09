/**
 * The threshold card's form, as data: what each write's answer does to the
 * form, what the card says about it, and what the model is told. Pure (no
 * DOM, no host), so every state the card can reach after a click is tested
 * without rendering it (`tests/threshold-alert-form.test.ts`).
 *
 * The rule throughout: a write with no answer from Cloudflare may have been
 * made, so the card and the model never say it wasn't.
 */
import type { WriteResult } from './create'
import type { TypedLimit } from './limit-text'
import type { PresetAction, SettingRef, ThresholdAlertPreset } from './presets'

/** Which write a failed or unanswered click was. */
export type Write = 'create' | 'save'

/**
 * Where the form is, with what only that step knows. The click is the user's
 * confirmation, so the App writes the setting itself with a tool this server
 * already lists: `created`. A host that can't call server tools gets the
 * setting handed to the chat (`sent`), or else the request to send (`review`).
 */
export type Phase =
  /**
   * `deleted`: Undo just deleted the setting this card made. `gone`: Save found
   * it already deleted. Either way the field says so until the next edit.
   * `maybeOthers`: an earlier Create got no answer, so a setting the card
   * doesn't hold may exist.
   */
  | {
      readonly kind: 'editing'
      readonly deleted?: true
      readonly gone?: true
      readonly maybeOthers?: true
    }
  | { readonly kind: 'sending' }
  /** `undo`: Undo is deleting it, or it didn't: refused with Cloudflare's reason, or unanswered. */
  | { readonly kind: 'created'; readonly undo?: 'deleting' | UndoFailure }
  /**
   * A refused write, with Cloudflare's reason, or one that got no answer
   * (`unconfirmed`): that write may have been made, so the card never says nothing changed.
   */
  | {
      readonly kind: 'failed'
      readonly write: Write
      readonly reason: string
      readonly unconfirmed: boolean
    }
  | { readonly kind: 'sent' }
  | { readonly kind: 'review' }

/** An Undo that didn't delete: Cloudflare's reason, and whether it answered at all. */
export interface UndoFailure {
  readonly failed: string
  readonly unconfirmed: boolean
}

/** An email address, as the card's To field and the write guard accept one. */
export const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

export const EDITING: Phase = { kind: 'editing' }

/**
 * Where Enter in the address field goes: to the Create button once the address reads as one, else it stays and
 * says why. It never writes: a stray Return made a real write on staging (C-23j), so every write takes a click,
 * or Space or Enter on the button itself.
 */
export function afterAddressEnter(address: string): 'create' | 'address' {
  return EMAIL.test(address.trim()) ? 'create' : 'address'
}

/** What Create sends as the limit: the line's, the number in the field, or nothing yet and why. */
export type LimitToSend =
  | { readonly send: 'line' }
  | { readonly send: 'typed'; readonly value: number }
  | { readonly send: 'none'; readonly why: 'empty' | 'unplaceable' }

/**
 * What Create sends as the limit, from the limit field's text (`null` while it shows the line's value). Create
 * sends what the field says, never a number it no longer shows (C-23b): a field left empty or blank asks for a
 * number, as a card with no history does before one is given, whatever the line held before. A number the field
 * reads is sent as typed, even before typing pauses long enough to move the line. Text it can't place is kept,
 * and says why.
 */
export function limitToSend(
  text: string | null,
  needsNumber: boolean,
  place: (text: string) => TypedLimit
): LimitToSend {
  if (text === null) {
    return needsNumber ? { send: 'none', why: 'empty' } : { send: 'line' }
  }
  if (text.trim() === '') {
    return { send: 'none', why: 'empty' }
  }
  const placed = place(text)
  return placed.ok ? { send: 'typed', value: placed.value } : { send: 'none', why: 'unplaceable' }
}

/**
 * Whether the card's form (the limit, the address and its button) can be used, and whether it still waits for a
 * number, from what the card shows and whether the user gave the limit (C-23). With a chart the line always holds
 * one. With no history there's no suggestion, and the card says "tell me a number in chat": a number named there, or
 * typed, is created as given, and until there is one the button asks for it instead of doing nothing. A card that
 * is loading, failed or can't create has no form to use.
 */
export function limitForm(
  view: string,
  userSet: boolean
): { usable: boolean; needsNumber: boolean } {
  return view === 'chart'
    ? { usable: true, needsNumber: false }
    : view === 'empty'
      ? { usable: true, needsNumber: !userSet }
      : { usable: false, needsNumber: false }
}

/**
 * How Create reaches Cloudflare in this host: the App writes it (`server`),
 * hands it to the chat (`chat`), or shows the request to send (`request`).
 * The button says which, so it never reads "Create alert" when the click only
 * sends a message.
 */
export type Handoff = 'server' | 'chat' | 'request'

/** The host's capabilities, as far as the hand-off needs them. */
export function handoffOf(
  caps: { readonly serverTools?: unknown; readonly message?: unknown } | undefined
): Handoff {
  return caps?.serverTools ? 'server' : caps?.message ? 'chat' : 'request'
}

/** What a write was about: the card's preset and action, and the account it writes to. */
export interface WriteContext {
  readonly preset: ThresholdAlertPreset
  readonly action: PresetAction
  readonly accountId: string
  /** The account's name, or its id when the session doesn't know the name. */
  readonly account: string
  /** The setting's stored name, for the model to look it up. */
  readonly name: string
  /** What the setting does, for the model: "emails a@b.c". */
  readonly does: string
  /** What it waits for, for the model: "Workers requests pass 1,000,000 in 7 days". */
  readonly what: string
  /**
   * A Create from this card got no answer earlier, so it may have made a
   * setting the card doesn't hold: Undo can't say none is left.
   */
  readonly unansweredCreate?: boolean
}

/** Where a write leaves the form, and what the model is told, if anything. */
export interface Step {
  readonly phase: Phase
  /** The setting the card made, which Undo deletes and Save updates; `undefined` leaves it as it was. */
  readonly made?: SettingRef | null
  readonly tell?: string
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * A refused write's reason in the card's words (H4-02): a refusal of the
 * credential (401/403, or the refusal explanation) is the plain sentence, not
 * Cloudflare's "Authentication error"; anything else is Cloudflare's message.
 */
export function writeFailureReason(text: string): string {
  return readFailure(text).refused ? 'this sign-in can’t change notifications' : failureReason(text)
}

/** Cloudflare's reason for a refused write, short enough for one line: its message, not the whole tool error. */
export function failureReason(text: string): string {
  const message = /"message"\s*:\s*"([^"]+)"/.exec(text)?.[1]
  return (message ?? (text.split('\n').find(Boolean) || 'try again')).slice(0, 120)
}

/** How `explainRefusal` (src/api-permissions.ts) starts the paragraph it adds to a refused read's tool error. */
const REFUSAL_EXPLANATION =
  /^(This connection was not granted|This connection already has|No OAuth scope covers|This endpoint needs one of|Cloudflare did not accept|The API spec lists no permissions)/

/** A read the card failed on: whether Cloudflare refused it, and Cloudflare's own words, for a line of their own. */
export interface ReadFailure {
  /** Cloudflare refused the credential (401, 403, or GraphQL's permission message): trying again won't help. */
  readonly refused: boolean
  /**
   * Cloudflare's message, when it sent one: an error's `message`, or the GraphQL errors' paragraph. Never the
   * request line or a host's exception, which say nothing the card's own sentence doesn't.
   */
  readonly cloudflare?: string
}

/**
 * Read a tool error from the card's history read: the first line names the
 * request, a refusal ends with the explanation `explainRefusal` adds, and
 * Cloudflare's messages sit between.
 */
export function readFailure(text: string): ReadFailure {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
  const explained = paragraphs.some((p) => REFUSAL_EXPLANATION.test(p))
  const refused = explained || /returned HTTP (401|403)\b/.test(paragraphs[0] ?? '')
  const message = /"message"\s*:\s*"([^"]+)"/.exec(text)?.[1]
  const fromApi = (paragraphs[0] ?? '').startsWith('Cloudflare API error:')
  const between = fromApi
    ? paragraphs.slice(1).find((p) => !REFUSAL_EXPLANATION.test(p))
    : undefined
  const cloudflare = (message ?? between)?.slice(0, 160)
  return cloudflare ? { refused, cloudflare } : { refused }
}

const listOf = (_c: WriteContext) => 'notification policies'

/** What the model is told is left after the card's setting is deleted: none, or maybe one an unanswered Create made. */
const leftAfterDelete = (c: WriteContext) =>
  c.unansweredCreate
    ? `An earlier ${c.action.create} from this card got no answer, so another ${c.action.noun} may exist: list the account's ${listOf(c)} and check for "${c.name}" before saying none is left.`
    : `No ${c.action.noun} from this card exists now.`

/** Cloudflare's status for a refused write: `404` no such setting. */
const refusedWith = (r: WriteResult) => (r.status === 'refused' ? r.httpStatus : undefined)

/** Create, with the host's `callServerTool`. `unavailable`: the connection lists no such tool, so hand it off. */
export function afterCreate(result: WriteResult, c: WriteContext): Step | 'handoff' {
  const { noun } = c.action
  switch (result.status) {
    case 'done':
      return {
        phase: { kind: 'created' },
        made: result.ref ?? null,
        // Tell the model, so it doesn't offer to create it again.
        tell: `${capital(noun)} created${result.ref ? ` (${result.ref.id})` : ''} on account ${c.account}: it ${c.does} when ${c.what}. The user clicked ${c.action.create} in the ${c.preset.toolName} App. It's done: don't create it again or ask to confirm it.`
      }
    case 'refused':
      return {
        phase: { kind: 'failed', write: 'create', reason: result.error, unconfirmed: false }
      }
    case 'unknown':
      return {
        phase: { kind: 'failed', write: 'create', reason: result.error, unconfirmed: true },
        tell: `${c.action.create} got no answer from Cloudflare (${failureReason(result.error)}): the ${noun} may have been created on account ${c.account} (${c.accountId}). Before creating it again, list the account's ${listOf(c)} and check for "${c.name}".`
      }
    case 'unavailable':
      return 'handoff'
  }
}

/** Save, on the setting the card made: update it to what the card now shows. */
export function afterSave(result: WriteResult, made: SettingRef, c: WriteContext): Step {
  const { noun } = c.action
  if (result.status === 'refused' && result.httpStatus === 404) {
    // Deleted outside the card, or by an Undo that got no answer: nothing to save, and nothing to Undo.
    return {
      phase: c.unansweredCreate
        ? { kind: 'editing', gone: true, maybeOthers: true }
        : { kind: 'editing', gone: true },
      made: null,
      tell: `${c.action.save} in the ${c.preset.toolName} App found ${noun} ${made.id} already deleted on account ${c.account}, so nothing was saved. ${leftAfterDelete(c)} Don't recreate it unless the user asks.`
    }
  }
  switch (result.status) {
    case 'done':
      return {
        phase: { kind: 'created' },
        made,
        tell: `${capital(noun)} ${made.id} updated on account ${c.account}: it ${c.does} when ${c.what}. The user clicked ${c.action.save} in the ${c.preset.toolName} App. It's done: don't change it again or ask to confirm it.`
      }
    case 'refused':
      return { phase: { kind: 'failed', write: 'save', reason: result.error, unconfirmed: false } }
    case 'unavailable':
      return {
        phase: {
          kind: 'failed',
          write: 'save',
          reason: `this connection can’t update the ${noun}`,
          unconfirmed: false
        }
      }
    case 'unknown':
      return {
        phase: { kind: 'failed', write: 'save', reason: result.error, unconfirmed: true },
        tell: `${c.action.save} got no answer from Cloudflare (${failureReason(result.error)}): ${noun} ${made.id} on account ${c.account} may or may not have been updated. Before changing it again, get it and check its threshold. It still exists either way.`
      }
  }
}

/**
 * Undo: delete the setting the card made. Done, the form returns as it was.
 * Not done, the setting still exists (or may), and the model is told, since
 * it may have read the card's Undo as done.
 */
export function afterUndo(result: WriteResult, made: SettingRef, c: WriteContext): Step {
  const { noun } = c.action
  // A 404: it's already deleted, by an earlier Undo that got no answer or outside the card.
  if (result.status === 'done' || refusedWith(result) === 404) {
    return {
      phase: c.unansweredCreate
        ? { kind: 'editing', deleted: true, maybeOthers: true }
        : { kind: 'editing', deleted: true },
      made: null,
      tell: `${capital(noun)} ${made.id} ${result.status === 'done' ? 'deleted' : 'was already deleted'} on account ${c.account}. ${leftAfterDelete(c)} The user clicked Undo in the ${c.preset.toolName} App. Don't recreate it unless the user asks.`
    }
  }
  const unconfirmed = result.status === 'unknown'
  const failed =
    result.status === 'unavailable'
      ? `this connection can’t delete the ${noun}`
      : unconfirmed
        ? failureReason(result.error)
        : writeFailureReason(result.error)
  return {
    phase: { kind: 'created', undo: { failed, unconfirmed } },
    tell: unconfirmed
      ? `The user clicked Undo in the ${c.preset.toolName} App, but Cloudflare didn't answer (${failed}): ${noun} ${made.id} on account ${c.account} may still exist. Check before saying it's gone.`
      : `The user clicked Undo in the ${c.preset.toolName} App, but Cloudflare didn't delete ${noun} ${made.id} (${result.status === 'refused' ? failureReason(result.error) : failed}): it still exists on account ${c.account} and still ${c.does} when ${c.what}.`
  }
}

/** The field's trailing message: a short phrase that never crowds the address, and the sentence a screen reader hears. */
export interface Hint {
  readonly tone: '' | 'bad'
  readonly text: string
  readonly say: string
}

/** What the form says next to the address, if anything. */
export function hintFor(f: {
  readonly phase: Phase
  readonly noun: string
  /** The address was checked and isn't one. */
  readonly invalid: boolean
  readonly address: string
}): Hint | null {
  const { phase, noun } = f
  if (f.invalid) {
    return f.address
      ? {
          tone: 'bad',
          text: 'Invalid email',
          say: 'Enter a full email address, like name@example.com.'
        }
      : { tone: 'bad', text: 'Required', say: `Enter the email address to send ${noun} emails to.` }
  }
  if (phase.kind === 'failed') {
    const saving = phase.write === 'save'
    if (phase.unconfirmed) {
      return saving
        ? {
            tone: 'bad',
            text: 'May have saved',
            say: `No answer from Cloudflare: the ${noun} may have been updated. It still exists either way.`
          }
        : {
            tone: 'bad',
            text: 'May have saved',
            say: `No answer from Cloudflare: the ${noun} may have been created. Check this account before trying again.`
          }
    }
    return {
      tone: 'bad',
      text: 'Didn’t save',
      // A refusal isn't an outage: sending the same write again gets the same answer, so no "Try again" (H4-02b).
      say: readFailure(phase.reason).refused
        ? 'Didn’t save: this sign-in can’t change notifications. Nothing was changed.'
        : `Didn’t save: ${failureReason(phase.reason)}. ${saving ? `The ${noun} wasn’t changed` : 'Nothing was created'}.`
    }
  }
  if (phase.kind === 'editing' && phase.gone) {
    return {
      tone: 'bad',
      text: 'Already deleted',
      say: `The ${noun} was already deleted, so nothing was saved.${phase.maybeOthers ? ` An earlier attempt got no answer, so another ${noun} may exist.` : ''}`
    }
  }
  if (phase.kind === 'editing' && phase.deleted) {
    return phase.maybeOthers
      ? {
          tone: '',
          text: 'Deleted',
          say: `This ${noun} was deleted. An earlier attempt got no answer, so another ${noun} may exist.`
        }
      : {
          tone: '',
          text: 'Deleted',
          say: `The ${noun} was deleted. Nothing will happen at the line.`
        }
  }
  return null
}

/** The primary button's label. */
export function buttonLabel(f: {
  readonly phase: Phase
  readonly action: PresetAction
  /** The card made a setting, so the button updates it. */
  readonly saving: boolean
  readonly handoff: Handoff
}): string {
  const { phase, action } = f
  if (phase.kind === 'failed') {
    if (phase.unconfirmed) {
      return phase.write === 'save' ? 'Save anyway' : 'Create anyway'
    }
    // Refused: the button keeps its own name, not "Try again", which would promise another try helps (H4-02b).
    return phase.write === 'save' ? action.save : action.create
  }
  if (f.saving) {
    return action.save
  }
  return f.handoff === 'server'
    ? action.create
    : f.handoff === 'chat'
      ? 'Send to chat'
      : 'Show request'
}

/** The note under the chart after a write with no answer: where everyone sees it, before the button. */
export function unconfirmedNote(phase: Phase, noun: string): string | null {
  if (phase.kind === 'editing' && phase.maybeOthers) {
    return `An earlier attempt got no answer from Cloudflare, so another ${noun} may exist. Check this account.`
  }
  if (phase.kind !== 'failed' || !phase.unconfirmed) {
    return null
  }
  return phase.write === 'save'
    ? `No answer from Cloudflare, so this ${noun} may already have the new threshold. Check it before saving again.`
    : `No answer from Cloudflare, so this ${noun} may already exist. Check this account before creating it again.`
}

/**
 * The account line's warning when the account's existing settings couldn't be
 * read (`existingAlerts: null`): without it the card reads as an account with
 * none, and Create could add a second one on the same number.
 */
export function unreadExistingNote(
  existing: ReadonlyArray<unknown> | null,
  label: string
): string | null {
  return existing === null
    ? `Couldn’t check for an existing ${label}, so one may already be set.`
    : null
}

/** The done line's second half after an Undo that didn't delete. */
export function undoFailureLine(undo: UndoFailure, noun: string): string {
  return undo.unconfirmed
    ? `No answer: the ${noun} may still exist`
    : `Didn’t delete: ${undo.failed}. The ${noun} is still on.`
}
