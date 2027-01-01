import { waitUntil } from 'cloudflare:workers'
import { z } from 'zod'
import { credentialSubject } from '../auth/types'
import type { AuthProps } from '../auth/types'
import { USER_AGENT } from '../constants'
import { isolate } from '../lib/isolate'
import { fetchWithRetry } from '../utils/fetch-retry'
import {
  EventApi,
  EventApiError,
  AUTOMATIONS,
  AUTOMATIONS_LISTING,
  POLICIES,
  WEBHOOKS
} from './api'
import {
  CallbackUrl,
  AlertArguments,
  ISSUE_EVENT,
  ISSUE_TYPE,
  canonicalArguments,
  catalogEvents,
  SubscribeParams,
  UnsubscribeParams,
  alertEventDefinitions,
  isSupportedEventName,
  readJson,
  subscriptionExpiration,
  subscriptionId,
  verifyCallback
} from './ans-bridge'
import type { CallbackFailureReason } from './ans-bridge'
import {
  credentialInfo,
  decryptState,
  deleteSubscriptionRecord,
  encryptState,
  hashSecret,
  parsePolicyState,
  readSubscriptionRecord,
  sealDeliverySecret,
  writeSubscriptionRecord
} from './state'
import type { EventEnvironment, PolicyState } from './state'

export const ManagedPolicy = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().default(''),
  enabled: z.boolean(),
  alert_type: z.string(),
  // Sent back on the disable PUT: a null or empty value is left out rather than echoed.
  filters: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((filters) => (filters && Object.keys(filters).length ? filters : undefined)),
  mechanisms: z.object({ webhooks: z.array(z.object({ id: z.string() })).default([]) })
})
export type ManagedPolicy = z.infer<typeof ManagedPolicy>

export const SWEEP_GRACE_MS = 15 * 60_000
export const MOST_REMOVED_PER_SWEEP = 10
export const SWEEP_COOLDOWN_MS = 30 * 60_000
const MOST_SWEEP_COOLDOWNS = 10_000
const MANAGED_SUBSCRIPTION_NAME = /^MCP Events (sub_[a-f0-9]{64})$/

const mutations = new Map<string, Promise<unknown>>()
const lastSweepAt = isolate.map<string, number>({ maxEntries: MOST_SWEEP_COOLDOWNS })

/** One listing per sweep. A failed Vega listing must not prevent ANS-only teardown. */
async function listManagedResources(api: EventApi) {
  let automations: ReturnType<EventApi['idsByName']> | undefined
  return {
    webhooks: await api.idsByName(WEBHOOKS),
    automations: () => (automations ??= api.idsByName(AUTOMATIONS, AUTOMATIONS_LISTING))
  }
}
type ManagedResources = Awaited<ReturnType<typeof listManagedResources>>

const CATALOG = '/alerting/v3/available_alerts?destination_type=generic'
/** events/list reads this many accounts' catalogs at once. */
const ACCOUNTS_LISTED_AT_ONCE = 5

function inaccessible(error: unknown) {
  return error instanceof EventApiError && [401, 403, 404].includes(error.status)
}

export class InvalidEventArguments extends Error {}

async function subscriptionPlan(api: EventApi, params: z.infer<typeof SubscribeParams>) {
  const entry = catalogEvents(await api.result(CATALOG)).find(
    ({ alert }) => `cloudflare.alert.${alert.type}` === params.name
  )
  if (!entry) {
    throw new EventNotFound(params.name)
  }
  const parsed = entry.argumentsSchema.safeParse(params.arguments)
  if (!parsed.success) {
    throw new InvalidEventArguments(
      'Arguments do not match the event inputSchema. Check events/list for supported filters.'
    )
  }
  if (entry.alert.type !== ISSUE_TYPE) {
    const args = canonicalArguments(params.arguments)
    return { kind: 'policy' as const, filters: 'filters' in args ? args.filters : undefined }
  }
  await api.result(AUTOMATIONS)
  const { account_id: _accountId, ...options } = AlertArguments.parse(parsed.data)
  const trigger =
    options.afterInactivitySeconds === undefined
      ? { ...options, afterOccurrences: options.afterOccurrences ?? 1 }
      : options
  return { kind: 'issue' as const, trigger }
}

/** Only a definitive rejection lets us undo this attempt's webhook creation. */
async function createPolicy(api: EventApi, body: unknown, createdWebhookId?: string) {
  try {
    return await api.create(POLICIES, body)
  } catch (error) {
    if (createdWebhookId && error instanceof EventApiError && error.status === 400) {
      try {
        await api.remove(`${WEBHOOKS}/${encodeURIComponent(createdWebhookId)}`)
      } catch (error_) {
        console.warn(
          JSON.stringify({
            event: 'mcp_events_webhook_rollback_failed',
            error: errorWithoutMessage(error_)
          })
        )
      }
    }
    throw error
  }
}

async function serialized<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const pending = (mutations.get(id) ?? Promise.resolve()).catch(() => {}).then(operation)
  mutations.set(id, pending)
  try {
    return await pending
  } finally {
    if (mutations.get(id) === pending) {
      mutations.delete(id)
    }
  }
}

/** The callback endpoint failed the verification handshake. */
export class CallbackError extends Error {
  readonly _tag = 'CallbackError' as const

  constructor(readonly reason: CallbackFailureReason) {
    super('Callback endpoint verification failed')
  }
}

/** The event is not offered to this principal, or not offered at all. */
export class EventNotFound extends Error {
  readonly _tag = 'EventNotFound' as const

  constructor(readonly eventName: string) {
    super(`Unknown event: ${eventName}`)
  }
}

/** The subscription key belongs to a different principal. */
export class SubscriptionForbidden extends Error {
  readonly _tag = 'SubscriptionForbidden' as const

  constructor() {
    super('This subscription belongs to a different principal')
  }
}

/**
 * Fetch for client callback URLs: re-checks the URL, never follows redirects,
 * and identifies this server with the shared `User-Agent`.
 */
export const publicWebhookFetch: typeof fetch = async (input, init) => {
  // oxlint-disable-next-line @nkzw/no-instanceof -- A Request input supplies its URL through the url property.
  const url = input instanceof Request ? input.url : String(input)
  CallbackUrl.parse(url)
  const headers = new Headers(init?.headers)
  headers.set('User-Agent', USER_AGENT)
  return fetch(url, { ...init, headers, redirect: 'manual' })
}

export async function readPolicyState(
  env: EventEnvironment,
  policy: ManagedPolicy,
  id: string
): Promise<PolicyState> {
  const state = parsePolicyState(await decryptState(env, `policy:${id}`, policy.description))
  if (
    state.id !== id ||
    policy.name !== managedName(id) ||
    policy.alert_type !== state.params.name.slice('cloudflare.alert.'.length)
  ) {
    throw new Error('Policy subscription identity mismatch')
  }
  return state
}

function errorWithoutMessage(error: unknown) {
  if (error instanceof EventApiError) {
    return `EventApiError ${error.status}`
  }
  return error instanceof Error ? error.name : 'unknown'
}

export function managedName(id: string) {
  return `MCP Events ${id}`
}

export class EventService {
  private readonly principal: string

  constructor(
    private readonly env: EventEnvironment,
    private readonly props: AuthProps,
    private readonly bearer: string
  ) {
    this.principal = credentialSubject(props)
  }

  private api(accountId: string) {
    if (this.props.type === 'account_token' && this.props.account.id !== accountId) {
      throw new EventApiError(403)
    }
    return new EventApi(this.env.CLOUDFLARE_API_BASE, this.props.accessToken, accountId)
  }

  async list(cursor?: string) {
    let accounts: Array<{ id: string }>
    let nextCursor: string | undefined
    if (this.props.type === 'account_token') {
      accounts = [this.props.account]
    } else {
      const page = Number(cursor ?? '1')
      const response = await fetchWithRetry(
        `${this.env.CLOUDFLARE_API_BASE}/accounts?page=${page}&per_page=20`,
        {
          headers: { Authorization: `Bearer ${this.props.accessToken}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000)
        },
        { maxRetries: 0, caller: 'mcp_events_account_discovery' }
      )
      if (!response.ok) {
        throw new EventApiError(response.status)
      }
      const value = z
        .object({
          success: z.literal(true),
          result: z.array(z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) })),
          result_info: z.object({ total_pages: z.number() })
        })
        .parse(await readJson(response))
      accounts = value.result
      if (page < value.result_info.total_pages) {
        nextCursor = String(page + 1)
      }
    }
    const events: ReturnType<typeof alertEventDefinitions> = []
    const seen = new Set<string>()
    const failures: Array<unknown> = []
    for (let start = 0; start < accounts.length; start += ACCOUNTS_LISTED_AT_ONCE) {
      const batch = accounts.slice(start, start + ACCOUNTS_LISTED_AT_ONCE)
      const settled = await Promise.allSettled(
        batch.map((account) => this.accessibleEvents(account.id, seen))
      )
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          failures.push(outcome.reason)
          continue
        }
        for (const event of outcome.value) {
          const type = event.name.slice('cloudflare.alert.'.length)
          if (!seen.has(type)) {
            events.push(event)
            seen.add(type)
          }
        }
      }
    }
    // One account's 5xx or timeout leaves out only the types no other account offers.
    if (failures.length && !events.length) {
      throw failures[0]
    }
    if (failures.length) {
      console.warn(
        JSON.stringify({
          event: 'mcp_events_list_partial',
          accounts: accounts.length,
          failed: failures.length,
          error: errorWithoutMessage(failures[0])
        })
      )
    }
    // The first page of accounts that offers anything ends the listing, so no type is listed twice.
    return events.length || !nextCursor ? { events } : { events, nextCursor }
  }

  /** The account's events not yet in `seen` that this credential can subscribe to there. */
  private async accessibleEvents(accountId: string, seen: ReadonlySet<string>) {
    const api = this.api(accountId)
    let available: ReturnType<typeof alertEventDefinitions>
    try {
      available = alertEventDefinitions(await api.result(CATALOG)).filter(
        (event) => !seen.has(event.name.slice('cloudflare.alert.'.length))
      )
    } catch (error) {
      if (inaccessible(error)) {
        return []
      }
      throw error
    }
    if (!available.some((event) => event.name === ISSUE_EVENT)) {
      return available
    }
    try {
      await api.result(AUTOMATIONS)
      return available
    } catch (error) {
      const withoutIssues = available.filter((event) => event.name !== ISSUE_EVENT)
      if (inaccessible(error)) {
        return withoutIssues
      }
      if (!withoutIssues.length) {
        throw error
      }
      console.warn(
        JSON.stringify({
          event: 'mcp_events_list_partial',
          omitted: ISSUE_EVENT,
          error: errorWithoutMessage(error)
        })
      )
      return withoutIssues
    }
  }

  async subscribe(input: unknown) {
    const params = SubscribeParams.parse(input)
    if (!isSupportedEventName(params.name)) {
      throw new EventNotFound(params.name)
    }
    const id = await subscriptionId(`${this.env.MCP_RESOURCE}:${this.principal}`, params)
    const result = await serialized(id, async () => {
      const api = this.api(params.arguments.account_id)
      const plan = await subscriptionPlan(api, params)
      const name = managedName(id)
      const policyId = await api.find(POLICIES, name)
      const previousPolicy = policyId
        ? ManagedPolicy.parse(await api.result(`${POLICIES}/${encodeURIComponent(policyId)}`))
        : undefined
      const previous = previousPolicy
        ? await readPolicyState(this.env, previousPolicy, id)
        : undefined
      if (previous && previous.principal !== this.principal) {
        throw new SubscriptionForbidden()
      }
      const credential = await credentialInfo(this.env, this.bearer)
      const now = Date.now()
      const expiresAt = Math.min(
        subscriptionExpiration(now, params.ttlMs),
        credential.expiresAt - 60_000
      )
      if (expiresAt <= now) {
        throw new Error('Refresh authentication before subscribing')
      }
      const signingSecretHash = await hashSecret(params.delivery.secret)
      const { secret: signingSecret, ...delivery } = params.delivery
      const state: PolicyState = {
        version: 2,
        id,
        principal: this.principal,
        params: { name: params.name, arguments: canonicalArguments(params.arguments), delivery },
        signingSecretHash,
        webhookId: previous?.webhookId ?? '',
        expiresAt,
        verifiedUntil: previous?.verifiedUntil ?? 0
      }
      const secretChanged = previous?.signingSecretHash !== signingSecretHash
      if (secretChanged || state.verifiedUntil <= now) {
        const verification = await verifyCallback(
          {
            id,
            accountId: params.arguments.account_id,
            policyId: '',
            alertType: params.name.slice('cloudflare.alert.'.length),
            callbackUrl: params.delivery.url,
            signingSecret
          },
          publicWebhookFetch,
          now
        )
        if (verification._tag === 'failed') {
          throw new CallbackError(verification.reason)
        }
        state.verifiedUntil = now + 5 * 60_000
      }
      const url = new URL(`/events/ans/${id}`, this.env.MCP_RESOURCE).href
      CallbackUrl.parse(url)
      // The signing secret lives only in the ANS destination's secret, sealed
      // with the callback URL. ANS can't change a destination's secret, so a
      // new signing secret (or a half-finished subscribe) gets a new
      // destination; the old ones are
      // deleted once the policy points at the new one. ANS checks a new
      // destination on creation, and the callback answers the check without
      // reading KV. A new subscription doesn't read its record either: KV
      // would cache the miss where it was read, for a minute or more.
      const record = previous ? await readSubscriptionRecord(this.env, id) : null
      const destinations = await api.findAll(WEBHOOKS, name)
      const reusable =
        !secretChanged &&
        record?.signingSecretHash === signingSecretHash &&
        record.webhookId === state.webhookId &&
        destinations.includes(state.webhookId)
      const sealedAt = reusable ? record.sealedAt : now
      const createdWebhookId = reusable
        ? undefined
        : await api.create(WEBHOOKS, {
            name,
            url,
            secret: await sealDeliverySecret(this.env, {
              id,
              callbackUrl: params.delivery.url,
              signingSecret,
              sealedAt
            })
          })
      state.webhookId = createdWebhookId ?? state.webhookId
      const policyBody = {
        name,
        filters: plan.kind === 'policy' ? plan.filters : undefined,
        enabled: false,
        alert_type: params.name.slice('cloudflare.alert.'.length),
        description: await encryptState(this.env, `policy:${id}`, state),
        mechanisms: { webhooks: [{ id: state.webhookId }] }
      }
      const resolvedPolicyId = policyId ?? (await createPolicy(api, policyBody, createdWebhookId))
      const policyPath = `${POLICIES}/${encodeURIComponent(resolvedPolicyId)}`
      const saveRecord = () =>
        writeSubscriptionRecord(
          this.env,
          {
            id,
            accountId: params.arguments.account_id,
            policyId: resolvedPolicyId,
            alertType: policyBody.alert_type,
            webhookId: state.webhookId,
            signingSecretHash,
            sealedAt,
            expiresAt
          },
          now
        )
      const enablePolicy = () => api.result(policyPath, 'PUT', { ...policyBody, enabled: true })
      if (plan.kind === 'issue') {
        const automationBody = { ...plan.trigger, name, policyId: resolvedPolicyId, enabled: false }
        const automationId =
          (await api.find(AUTOMATIONS, name, AUTOMATIONS_LISTING)) ??
          (await api.create(AUTOMATIONS, automationBody, 'automation'))
        await enablePolicy()
        await saveRecord()
        await api.result(`${AUTOMATIONS}/${encodeURIComponent(automationId)}`, 'PUT', {
          ...automationBody,
          enabled: true
        })
      } else if (!policyId) {
        // The disabled create proved write access. There is no automation to hold back the first delivery.
        await saveRecord()
        await enablePolicy()
      } else {
        // Never extend an existing lease until ANS accepts this caller's write.
        await enablePolicy()
        await saveRecord()
      }
      for (const stale of destinations.filter((destination) => destination !== state.webhookId)) {
        await api.remove(`${WEBHOOKS}/${encodeURIComponent(stale)}`)
      }
      return {
        id,
        refreshBefore: new Date(expiresAt).toISOString(),
        cursor: null,
        truncated: false
      }
    })
    this.sweepInBackground(params.arguments.account_id, id)
    return result
  }

  async unsubscribe(input: unknown) {
    const params = UnsubscribeParams.parse(input)
    // No isSupportedEventName check: teardown works from the stored policy, so a type
    // withheld after it was subscribed can still be removed.
    const id = await subscriptionId(`${this.env.MCP_RESOURCE}:${this.principal}`, params)
    const result = await serialized(id, async () => {
      const api = this.api(params.arguments.account_id)
      const policyId = await api.find(POLICIES, managedName(id))
      let policy: ManagedPolicy | undefined
      if (policyId) {
        policy = ManagedPolicy.parse(
          await api.result(`${POLICIES}/${encodeURIComponent(policyId)}`)
        )
        const state = await readPolicyState(this.env, policy, id)
        if (state.principal !== this.principal) {
          throw new SubscriptionForbidden()
        }
      }
      await this.teardown(api, id, policy, await listManagedResources(api), params.name)
      return {}
    })
    this.sweepInBackground(params.arguments.account_id, id)
    return result
  }

  private sweepInBackground(accountId: string, currentSubscriptionId: string) {
    const key = `${this.principal} ${accountId}`
    const now = Date.now()
    if (now - (lastSweepAt.get(key) ?? -Infinity) < SWEEP_COOLDOWN_MS) {
      return
    }
    lastSweepAt.set(key, now)
    try {
      waitUntil(this.sweepExpired(this.api(accountId), currentSubscriptionId))
    } catch (error) {
      console.warn(
        JSON.stringify({ event: 'mcp_events_sweep_failed', error: errorWithoutMessage(error) })
      )
    }
  }

  private async sweepExpired(api: EventApi, currentSubscriptionId: string) {
    const counts = { candidates: 0, expired: 0, removed: 0, failed: 0, unreadable: 0, foreign: 0 }
    try {
      const found: Array<{ id: string; policyId: string; expiresAt: number }> = []
      const cutoff = Date.now() - SWEEP_GRACE_MS
      for (const item of await api.list(POLICIES)) {
        const policy = ManagedPolicy.safeParse(item)
        const id = policy.success
          ? MANAGED_SUBSCRIPTION_NAME.exec(policy.data.name)?.[1]
          : undefined
        if (!policy.success || !id || id === currentSubscriptionId) {
          continue
        }
        counts.candidates++
        let state: PolicyState
        try {
          state = await readPolicyState(this.env, policy.data, id)
        } catch {
          counts.unreadable++
          continue
        }
        if (state.principal !== this.principal) {
          counts.foreign++
        } else if (state.expiresAt <= cutoff) {
          found.push({ id, policyId: policy.data.id, expiresAt: state.expiresAt })
        }
      }
      counts.expired = found.length
      found.sort((a, b) => a.expiresAt - b.expiresAt)
      if (found.length > 0) {
        const managed = await listManagedResources(api)
        for (const { id, policyId } of found.slice(0, MOST_REMOVED_PER_SWEEP)) {
          try {
            if (await serialized(id, () => this.removeIfStillExpired(api, id, policyId, managed))) {
              counts.removed++
            }
          } catch {
            counts.failed++
          }
        }
      }
    } catch (error) {
      console.warn(
        JSON.stringify({ event: 'mcp_events_sweep_failed', error: errorWithoutMessage(error) })
      )
    }
    if (counts.candidates > 0) {
      console.log(JSON.stringify({ event: 'mcp_events_sweep', ...counts }))
    }
  }

  private async removeIfStillExpired(
    api: EventApi,
    id: string,
    policyId: string,
    managed: ManagedResources
  ) {
    let policy: ManagedPolicy
    try {
      policy = ManagedPolicy.parse(await api.result(`${POLICIES}/${encodeURIComponent(policyId)}`))
    } catch (error) {
      if (error instanceof EventApiError && error.status === 404) {
        return false
      }
      throw error
    }
    const state = await readPolicyState(this.env, policy, id)
    if (state.principal !== this.principal || state.expiresAt > Date.now() - SWEEP_GRACE_MS) {
      return false
    }
    await this.teardown(api, id, policy, managed, state.params.name)
    return true
  }

  private async teardown(
    api: EventApi,
    id: string,
    policy: ManagedPolicy | undefined,
    managed: ManagedResources,
    eventName: string
  ) {
    const name = managedName(id)
    const automationIds =
      eventName === ISSUE_EVENT ? (await managed.automations()).get(name) : undefined
    if (policy) {
      const { id: policyId, ...body } = policy
      await api.result(`${POLICIES}/${encodeURIComponent(policyId)}`, 'PUT', {
        ...body,
        enabled: false
      })
      // Stop forwarding before the rest of the cleanup, so delivery ends even
      // if it fails. Not earlier: every token for an account shares its
      // principal, so only Cloudflare accepting this change shows the caller
      // may manage the subscription. With no policy, nothing delivers to the
      // record, and it expires on its own.
      await deleteSubscriptionRecord(this.env, id)
    }
    for (const automationId of automationIds ?? []) {
      await api.remove(`${AUTOMATIONS}/${encodeURIComponent(automationId)}`)
    }
    for (const webhookId of managed.webhooks.get(name) ?? []) {
      await api.remove(`${WEBHOOKS}/${encodeURIComponent(webhookId)}`)
    }
    // Last, because the sweep finds a subscription by its policy: a teardown
    // cut short leaves the policy, and the next sweep finishes it.
    if (policy) {
      await api.remove(`${POLICIES}/${encodeURIComponent(policy.id)}`)
    }
  }
}
