/**
 * Ties model/CardWrites.tla to the code, then replays its bug paths on the code.
 *
 *   npx tsx .agents/skills/verify-threshold-card-writes/conformance.ts
 *
 * 1. Steps: each answer step of the model (CreateDone, SaveLost, UndoRefused, …)
 *    assumes what form.ts and create.ts do with that answer. Each is checked
 *    here on the real functions.
 * 2. Guards: the clicks' guards live in the React view and the retry rule in
 *    forge-tools.ts, which can't run under Node. The exact lines the model
 *    copies are checked in the source, so a change to them stops this script.
 * 3. Regressions: each path that once broke a rule (SKILL.md, Fixed findings)
 *    is replayed on the real form.ts and create.ts, with
 *    fetchWithRetry against a local HTTP server that drops a connection after
 *    applying the write, and must now end in a true claim. A new finding from
 *    TLC gets a replay here first (see SKILL.md).
 *
 * Exit 0: every step and guard conforms and every regression holds.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import {
  afterCreate,
  afterSave,
  afterUndo,
  buttonLabel,
  hintFor
} from '../../../src/threshold-alert/form'
import type { Phase, Step, WriteContext } from '../../../src/threshold-alert/form'
import { createSetting, deleteSetting, updateSetting } from '../../../src/threshold-alert/create'
import type { CallTool, WriteResult } from '../../../src/threshold-alert/create'
import { WORKERS_REQUESTS_MONITOR } from '../../../src/threshold-alert/presets'
import type {
  SettingRef,
  ThresholdAlertPreset,
  ToolCall
} from '../../../src/threshold-alert/presets'
import { fetchWithRetry } from '../../../src/utils/fetch-retry'
import { resendsAfterNetworkError } from '../../../src/tools/network-retry'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const failures: Array<string> = []

function check(name: string, run: () => void | Promise<void>) {
  return Promise.resolve()
    .then(run)
    .then(
      () => console.log(`ok       ${name}`),
      (error: unknown) => {
        failures.push(name)
        console.log(`MISMATCH ${name}\n         ${String(error).split('\n').join('\n         ')}`)
      }
    )
}

const context = (preset: ThresholdAlertPreset): WriteContext => ({
  preset,
  action: preset.action,
  accountId: ACCOUNT,
  account: 'Usage Co',
  name: preset.name('1M'),
  does: preset.action.does('me@example.com'),
  what: preset.passes(1_000_000)
})
const MONITOR = context(WORKERS_REQUESTS_MONITOR)
const ID = 'f'.repeat(32)
const done = (ref?: SettingRef): WriteResult => (ref ? { status: 'done', ref } : { status: 'done' })
const refused: WriteResult = {
  status: 'refused',
  error: 'Cloudflare API error: … returned HTTP 400.'
}
const unknown: WriteResult = { status: 'unknown', error: 'network connection lost' }
const gone: WriteResult = {
  status: 'refused',
  error: 'Cloudflare API error: … returned HTTP 404.',
  httpStatus: 404
}

// ── 1. The model's answer steps, on form.ts ──

const asStep = (s: Step | 'handoff'): Step => {
  assert.notEqual(s, 'handoff')
  return s as Step
}
const phaseIs = (p: Phase, kind: string, extra: object = {}) =>
  assert.deepEqual(p, { kind, ...extra })

await check('CreateDone: created, made = the new id', () => {
  const s = asStep(afterCreate(done({ id: ID }), MONITOR))
  phaseIs(s.phase, 'created')
  assert.deepEqual(s.made, { id: ID })
})
await check('CreateRefused: failedCreate, made unchanged, model not told', () => {
  const s = asStep(afterCreate(refused, MONITOR))
  assert.equal(s.phase.kind, 'failed')
  assert.equal(s.made, undefined)
  assert.equal(s.tell, undefined)
})
await check(
  'CreateLost*: failedCreateUnknown, made unchanged, model told it may exist (toldMaybe)',
  () => {
    const s = asStep(afterCreate(unknown, MONITOR))
    assert.deepEqual(s.phase, {
      kind: 'failed',
      write: 'create',
      reason: unknown.error,
      unconfirmed: true
    })
    assert.equal(s.made, undefined)
    assert.match(s.tell ?? '', /may have been created/)
  }
)
await check('SaveDone: created, made unchanged', () => {
  const s = afterSave(done({ id: ID }), { id: ID }, MONITOR)
  phaseIs(s.phase, 'created')
  assert.deepEqual(s.made, { id: ID })
})
await check('SaveRefused: failedSave (not unconfirmed), made unchanged', () => {
  const s = afterSave(refused, { id: ID }, MONITOR)
  assert.deepEqual(s.phase, {
    kind: 'failed',
    write: 'save',
    reason: refused.error,
    unconfirmed: false
  })
  assert.equal(s.made, undefined)
})
await check('SaveLost*: failedSaveUnknown, made unchanged', () => {
  const s = afterSave(unknown, { id: ID }, MONITOR)
  assert.deepEqual(s.phase, {
    kind: 'failed',
    write: 'save',
    reason: unknown.error,
    unconfirmed: true
  })
  assert.equal(s.made, undefined)
})
await check('UndoDone: deleted, made = null, model told none from this card exists', () => {
  const s = afterUndo(done(), { id: ID }, MONITOR)
  phaseIs(s.phase, 'editing', { deleted: true })
  assert.equal(s.made, null)
  assert.match(s.tell ?? '', /No alert from this card exists now/)
})
await check('UndoDone, UndoGone after an unanswered Create: deletedMaybeMore', () => {
  for (const r of [done(), gone]) {
    const s = afterUndo(r, { id: ID }, { ...MONITOR, unansweredCreate: true })
    phaseIs(s.phase, 'editing', { deleted: true, maybeOthers: true })
    assert.equal(s.made, null)
    assert.doesNotMatch(s.tell ?? '', /No alert from this card exists now/)
  }
})
await check('UndoGone: a 404 is deleted, made = null', () => {
  const s = afterUndo(gone, { id: ID }, MONITOR)
  phaseIs(s.phase, 'editing', { deleted: true })
  assert.equal(s.made, null)
})
await check('SaveGone: a 404 is gone, made = null, the button creates', () => {
  const s = afterSave(gone, { id: ID }, MONITOR)
  phaseIs(s.phase, 'editing', { gone: true })
  assert.equal(s.made, null)
})
await check(
  'UndoRefused: undoRefused (still on), made unchanged, model told it still exists',
  () => {
    const s = afterUndo(refused, { id: ID }, MONITOR)
    assert.equal(s.phase.kind, 'created')
    assert.equal(
      s.phase.kind === 'created' && typeof s.phase.undo === 'object' && s.phase.undo.unconfirmed,
      false
    )
    assert.equal(s.made, undefined)
    assert.match(s.tell ?? '', /still exists/)
  }
)
await check('UndoLost*: undoUnknown (may still exist), made unchanged', () => {
  const s = afterUndo(unknown, { id: ID }, MONITOR)
  assert.equal(
    s.phase.kind === 'created' && typeof s.phase.undo === 'object' && s.phase.undo.unconfirmed,
    true
  )
  assert.equal(s.made, undefined)
})

// create.ts: which answers are refused and which unknown.
const callReturning =
  (text: string, isError = true): CallTool =>
  async () => ({ isError, content: [{ type: 'text', text }] })
await check(
  'create.ts: a 4xx tool error is refused, with its status (404 gone)',
  async () => {
    for (const status of [400, 404]) {
      const r = await deleteSetting(
        callReturning(
          `Cloudflare API error: DELETE /accounts/x/alerting/v3/policies/y returned HTTP ${status}.`
        ),
        WORKERS_REQUESTS_MONITOR.target,
        ACCOUNT,
        { id: ID }
      )
      assert.deepEqual(
        { status: r.status, httpStatus: r.status === 'refused' && r.httpStatus },
        {
          status: 'refused',
          httpStatus: status
        }
      )
    }
  }
)
await check('create.ts: a thrown call or a 5xx is unknown', async () => {
  const thrown = await createSetting(
    async () => {
      throw new Error('network connection lost')
    },
    WORKERS_REQUESTS_MONITOR.target,
    ACCOUNT,
    WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 1_000_000, 'me@example.com')
  )
  assert.equal(thrown.status, 'unknown')
  const gateway = await createSetting(
    callReturning('Cloudflare API error: POST /accounts/x/alerting/v3/policies returned HTTP 502.'),
    WORKERS_REQUESTS_MONITOR.target,
    ACCOUNT,
    WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 1_000_000, 'me@example.com')
  )
  assert.equal(gateway.status, 'unknown')
})
await check('hintFor: a refused Save says the setting was not changed', () => {
  const phase: Phase = { kind: 'failed', write: 'save', reason: refused.error, unconfirmed: false }
  assert.match(
    hintFor({ phase, noun: 'alert', invalid: false, address: 'a@b.c' })?.say ?? '',
    /wasn’t changed/
  )
})

// ── 2. Guards the model copies from code that can't run under Node ──

const source = (file: string) => readFileSync(`${root}${file}`, 'utf8')
const view = source('src/workers-usage-alert/app/usage-alert-app.tsx')
const guards: ReadonlyArray<[string, string, string]> = [
  ['Unlocked', view, "const busy = phase.kind !== 'editing' && phase.kind !== 'failed'"],
  // The form's writes go through `formLocked` (C-23: usable with no history too), which is `busy` once it is usable.
  ['Unlocked (the form)', view, 'const formLocked = !formReady || busy'],
  ['Unlocked (submit)', view, 'if (formLocked || !app) {'],
  // Enter in the address moves to the button and never writes (C-23j): only the button's onClick calls submit.
  ['Enter in To never writes', view, "if (afterAddressEnter(address) === 'create') {"],
  [
    'Deleted (the view passes an earlier unanswered Create to afterUndo)',
    view,
    "if (next.phase.kind === 'failed' && next.phase.write === 'create' && next.phase.unconfirmed) {"
  ],
  ['Saving', view, "const saving = made !== null && phase.kind !== 'created'"],
  [
    'YouClickUndo (Undo shown on created with a setting)',
    view,
    "{phase.kind === 'created' && policyId && ("
  ],
  ['YouClickEdit (disabled while deleting)', view, 'disabled={undoing}'],
  ['Save* / Undo* (the view applies the Step as given)', view, 'if (next.made !== undefined) {'],
  [
    'no App write resent after a network error (resendsAfterNetworkError, with the App tools)',
    source('src/tools/forge-tools.ts'),
    'retryNetworkErrors: resendsAfterNetworkError(plan.method, name, APP_WRITE_TOOL_NAMES)'
  ],
  [
    'create.ts reads the tool error first line (api-call-result format)',
    source('src/tools/api-call-result.ts'),
    '`Cloudflare API error: ${call.method} ${call.path} returned HTTP ${refusal?.status ?? call.status}.`'
  ]
]
for (const [name, text, line] of guards) {
  await check(`guard: ${name}`, () =>
    assert.ok(text.includes(line), `no longer in the source: ${line}`)
  )
}

// ── 3. Regressions: the paths that once broke a rule ──

/** Cloudflare, as far as the card's writes reach it: policies by id, with how often each was updated. */
class FakeCloudflare {
  policies = new Map<string, number>()
  private next = 1
  /** The next write is applied but its answer is lost. */
  loseNextAnswer = false
  call: CallTool = async ({ name, arguments: args }: ToolCall) => {
    const path = args.path as { policy_id?: string }
    const lose = this.loseNextAnswer
    this.loseNextAnswer = false
    const answer = (status: number, result?: object) => {
      if (lose) {
        throw new Error('network connection lost')
      }
      return status < 300
        ? { content: [{ type: 'text', text: JSON.stringify({ success: true, result }) }] }
        : {
            isError: true,
            content: [
              { type: 'text', text: `Cloudflare API error: ${name} returned HTTP ${status}.` }
            ]
          }
    }
    if (name.endsWith('_create')) {
      const id = `p${this.next++}`
      this.policies.set(id, 0)
      return answer(200, { id })
    }
    const id = path.policy_id ?? ''
    const updates = this.policies.get(id)
    if (updates === undefined) {
      return answer(404)
    }
    if (name.endsWith('_delete')) {
      this.policies.delete(id)
      return answer(200, { id })
    }
    this.policies.set(id, updates + 1)
    return answer(200, { id })
  }
}

/** The view's write glue (usage-alert-app.tsx: submit, onUndo, Edit), on form.ts and create.ts. */
class Card {
  phase: Phase = { kind: 'editing' }
  made: SettingRef | null = null
  told: Array<string> = []
  /** The view's `unansweredCreate`. */
  unanswered = false
  readonly base: WriteContext
  readonly call: CallTool
  constructor(c: WriteContext, call: CallTool) {
    this.base = c
    this.call = call
  }
  get c(): WriteContext {
    return { ...this.base, unansweredCreate: this.unanswered }
  }
  private apply(s: Step) {
    if (s.made !== undefined) {
      this.made = s.made
    }
    if (s.tell) {
      this.told.push(s.tell)
    }
    if (s.phase.kind === 'failed' && s.phase.write === 'create' && s.phase.unconfirmed) {
      this.unanswered = true
    }
    this.phase = s.phase
  }
  private body() {
    return this.c.preset.policy(ACCOUNT, 1_000_000, 'me@example.com')
  }
  async button() {
    const saving = this.made !== null && this.phase.kind !== 'created'
    if (saving && this.made) {
      return this.apply(
        afterSave(
          await updateSetting(this.call, this.c.preset.target, ACCOUNT, this.made, this.body()),
          this.made,
          this.c
        )
      )
    }
    const s = afterCreate(
      await createSetting(this.call, this.c.preset.target, ACCOUNT, this.body()),
      this.c
    )
    assert.notEqual(s, 'handoff')
    this.apply(s as Step)
  }
  async undo() {
    assert.ok(this.made)
    this.apply(
      afterUndo(
        await deleteSetting(this.call, this.c.preset.target, ACCOUNT, this.made),
        this.made,
        this.c
      )
    )
  }
  edit() {
    this.phase = { kind: 'editing' }
  }
}

/**
 * Cloudflare's API over HTTP, for fetchWithRetry: the first request with
 * `method` is applied and its connection dropped before the answer, as when
 * the answer is lost on the way back.
 */
async function droppingServer(cf: FakeCloudflare, method: string) {
  let dropped = false
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', async () => {
      const id = req.url?.split('/').pop() ?? ''
      const name =
        req.method === 'DELETE' ? 'alerting_policies_delete' : 'alerting_policies_update'
      const r = await cf.call({ name, arguments: { path: { policy_id: id }, body: raw } })
      if (req.method === method && !dropped) {
        dropped = true
        req.socket.destroy()
        return
      }
      const status = Number(/HTTP (\d+)/.exec(r.content?.[0]?.text ?? '')?.[1] ?? 200)
      res.writeHead(status, { 'content-type': 'application/json' }).end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** The card's write tools, which callForgeTool's App tool set holds (MCP_APP_GENERATED_TOOLS). */
const CARD_WRITE_TOOLS: ReadonlySet<string> = new Set(WORKERS_REQUESTS_MONITOR.target.tools)

/** callForgeTool's fetch for a planned write, with its retry rule. */
async function forgeFetch(url: string, method: string, tool: string): Promise<number> {
  const response = await fetchWithRetry(
    url,
    { method },
    {
      caller: 'forge_tool_call',
      retryNetworkErrors: resendsAfterNetworkError(method, tool, CARD_WRITE_TOOLS),
      baseDelayMs: 1
    }
  )
  return response.status
}

async function regression(rule: string, run: () => Promise<boolean>) {
  const holds = await run().catch((error: unknown) => {
    console.log(`         replay threw: ${String(error)}`)
    return false
  })
  if (holds) {
    console.log(`ok       ${rule}`)
  } else {
    failures.push(`regression ${rule}`)
    console.log(`BROKEN   ${rule}: the code says something untrue on this path again`)
  }
}

/** A write through forgeFetch and the dropping server, answered as callForgeTool's tool result. */
const throughForge =
  (cf: FakeCloudflare, url: string, method: 'PUT' | 'DELETE'): CallTool =>
  async (call) => {
    if (!call.name.endsWith(method === 'PUT' ? '_update' : '_delete')) {
      return cf.call(call)
    }
    const ref = call.arguments.path as { policy_id: string }
    // A network error that isn't resent throws: create.ts reads that as no answer.
    const status = await forgeFetch(`${url}/${ref.policy_id}`, method, call.name)
    return status < 300
      ? {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                result: { id: ref.policy_id }
              })
            }
          ]
        }
      : {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Cloudflare API error: ${method} /accounts/x/alerting/v3/policies/${ref.policy_id} returned HTTP ${status}.`
            }
          ]
        }
  }

const quiet = console.warn
console.warn = () => {}
console.error = () => {}

await regression(
  'OnMeansOn: Undo lost after it went through says "may still exist", and Undo again says deleted',
  async () => {
    const cf = new FakeCloudflare()
    const { server, url } = await droppingServer(cf, 'DELETE')
    const card = new Card(MONITOR, throughForge(cf, url, 'DELETE'))
    await card.button()
    await card.undo()
    const maybe =
      card.phase.kind === 'created' &&
      typeof card.phase.undo === 'object' &&
      card.phase.undo.unconfirmed
    await card.undo()
    server.close()
    return (
      maybe &&
      card.phase.kind === 'editing' &&
      card.phase.deleted === true &&
      cf.policies.size === 0 &&
      !/still exists/.test(card.told.at(-1) ?? '')
    )
  }
)

await regression(
  'TryAgainCanWork: Save lost after it went through says "may have saved", and Save anyway saves it',
  async () => {
    const cf = new FakeCloudflare()
    const { server, url } = await droppingServer(cf, 'PUT')
    const card = new Card(MONITOR, throughForge(cf, url, 'PUT'))
    await card.button()
    card.edit()
    await card.button()
    const maybe = card.phase.kind === 'failed' && card.phase.unconfirmed
    await card.button() // "Save anyway": no version to be out of date, so it goes through again
    server.close()
    return maybe && card.phase.kind === 'created' && [...cf.policies.values()][0] === 2
  }
)

await regression(
  'DeletedMeansNothingLeft: Create with no answer, Create anyway, Undo says another may exist',
  async () => {
    const cf = new FakeCloudflare()
    const card = new Card(MONITOR, cf.call)
    cf.loseNextAnswer = true
    await card.button()
    await card.button() // "Create anyway"
    await card.undo()
    return (
      card.phase.kind === 'editing' &&
      card.phase.deleted === true &&
      card.phase.maybeOthers === true &&
      cf.policies.size === 1 &&
      !/No alert from this card exists now/.test(card.told.at(-1) ?? '') &&
      /another alert may exist/.test(card.told.at(-1) ?? '')
    )
  }
)

await regression(
  'TryAgainCanWork: Undo with no answer that went through, Edit, Save says already deleted, and Create works',
  async () => {
    const cf = new FakeCloudflare()
    const card = new Card(MONITOR, cf.call)
    await card.button()
    cf.loseNextAnswer = true
    await card.undo()
    card.edit()
    await card.button()
    const gone = card.phase.kind === 'editing' && card.phase.gone === true && card.made === null
    await card.button()
    return gone && card.phase.kind === 'created' && cf.policies.size === 1
  }
)

console.warn = quiet
console.log(
  `\n${failures.length ? `${failures.length} mismatch(es): ${failures.join('; ')}` : 'conforms'}`
)
process.exit(failures.length ? 1 : 0)
