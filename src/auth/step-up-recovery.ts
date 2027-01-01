import { z } from 'zod'
import { identifyClient } from '../clients'
import type { ClientBehavior } from '../clients'
import { REQUIRED_SCOPES, SCOPE_TEMPLATES } from './scopes'

/** How long a missing-scope refusal stays linkable to a subsequent OAuth grant. */
export const REFUSAL_WINDOW_MS = 15 * 60 * 1000

const REFUSAL_KV_TTL_SECONDS = Math.ceil(REFUSAL_WINDOW_MS / 1000)
const REFUSAL_KV_PREFIX = 'step-up-refusal:v1:'
const MAX_TRACKED_REFUSALS = 5
const MAX_BLOB_CHARS = 128

/** Which preset template a completed OAuth grant matches, if any. */
export type AuthGrantKind = 'minimal' | 'read-only' | 'full-access' | 'custom'

/** Whether a completed OAuth grant resolved a recent missing-scope refusal. */
export type StepUpRecoveryOutcome = 'none' | 'recovered' | 'not_recovered'

/** How the linked step-up challenge was delivered to the MCP client. */
export type ChallengeDelivery = ClientBehavior['scopeChallenge']

/** Grant-level telemetry attached to a successful `auth_user` Analytics Engine event. */
export interface AuthUserGrant {
  /** Known client ID (`chatgpt`, `codex`) or sanitized OAuth client name; never raw `clientId`. */
  readonly client?: string
  /** Preset matched by the granted scopes (`minimal`, `read-only`, `full-access`, `custom`). */
  readonly grantKind: AuthGrantKind
  /** Comma-joined sorted scopes added by this grant (vs refused grant when linked, else vs baseline). */
  readonly addedScopes?: string
  /** Whether this grant satisfied a recent missing-scope refusal for the user. */
  readonly recovery: StepUpRecoveryOutcome
  /** The `tool_call` client name (`blob5`) from the linked refusal, when linked. */
  readonly refusalClient?: string
  /** The missing scope(s) from the linked refusal, when linked. */
  readonly refusalScope?: string
  /** How the linked refusal's step-up challenge was delivered (`http` or `tool`), when linked. */
  readonly challengeDelivery?: ChallengeDelivery
  /** Total scopes granted (excluding `offline_access`). */
  readonly grantedScopeCount: number
  /** Count of scopes added (vs refused grant when linked, else vs baseline). */
  readonly addedScopeCount: number
  /** Seconds elapsed since the linked refusal, or 0 when unlinked. */
  readonly recoverySeconds: number
}

const RecentRefusalSchema = z.object({
  at: z.number().int().nonnegative(),
  client: z.string().min(1).max(MAX_BLOB_CHARS).optional(),
  knownClient: z.string().min(1).max(MAX_BLOB_CHARS).optional(),
  clientIdHash: z.string().min(1),
  missingScopes: z.array(z.string().min(1)).min(1),
  heldScopes: z.array(z.string().min(1)),
  delivery: z.enum(['http', 'tool'])
})

const StoredRefusalsSchema = z.object({
  v: z.literal(1),
  refusals: z.array(RecentRefusalSchema)
})

export type RecentRefusal = z.infer<typeof RecentRefusalSchema>

function resourceScopesOf(scopes: ReadonlyArray<string>): Array<string> {
  return [...new Set(scopes.filter((scope) => scope !== 'offline_access'))].sort()
}

function sameScopeSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) {
    return false
  }
  const setB = new Set(b)
  return a.every((scope) => setB.has(scope))
}

const MINIMAL_RESOURCE_SCOPES = resourceScopesOf(SCOPE_TEMPLATES.minimal.scopes)
const READ_ONLY_RESOURCE_SCOPES = resourceScopesOf(SCOPE_TEMPLATES['read-only'].scopes)
const FULL_ACCESS_RESOURCE_SCOPES = resourceScopesOf(SCOPE_TEMPLATES['full-access'].scopes)
const REQUIRED_RESOURCE_SCOPES = resourceScopesOf(REQUIRED_SCOPES)

/** Classify a grant's scopes against the built-in consent templates. */
export function classifyGrantKind(grantedScopes: ReadonlyArray<string>): AuthGrantKind {
  const scopes = resourceScopesOf(grantedScopes)
  if (sameScopeSet(scopes, MINIMAL_RESOURCE_SCOPES)) {
    return 'minimal'
  }
  if (sameScopeSet(scopes, READ_ONLY_RESOURCE_SCOPES)) {
    return 'read-only'
  }
  if (sameScopeSet(scopes, FULL_ACCESS_RESOURCE_SCOPES)) {
    return 'full-access'
  }
  return 'custom'
}

/**
 * Sorted unique resource scopes in `grantedScopes` that are absent from `baselineScopes`.
 * `offline_access` is a grant property rather than a resource scope and is excluded.
 */
export function computeAddedScopes(
  grantedScopes: ReadonlyArray<string>,
  baselineScopes: ReadonlyArray<string>
): Array<string> {
  const baseline = new Set(resourceScopesOf(baselineScopes))
  return resourceScopesOf(grantedScopes).filter((scope) => !baseline.has(scope))
}

/**
 * Format a scope list for an Analytics Engine blob within `maxChars`.
 * Keeps whole scope names and appends `,+N` when truncated.
 */
export function formatScopeSummary(
  scopes: ReadonlyArray<string>,
  maxChars = MAX_BLOB_CHARS
): string | undefined {
  const unique = resourceScopesOf(scopes)
  if (unique.length === 0) {
    return undefined
  }
  const joined = unique.join(',')
  if (joined.length <= maxChars) {
    return joined
  }
  const kept: Array<string> = []
  for (let i = 0; i < unique.length; i++) {
    const remaining = unique.length - (i + 1)
    const suffix = remaining > 0 ? `,+${remaining}` : ''
    const next = kept.length === 0 ? unique[i] : `${kept.join(',')},${unique[i]}`
    if (next.length + suffix.length <= maxChars) {
      kept.push(unique[i])
    } else {
      break
    }
  }
  if (kept.length === 0) {
    return unique[0].slice(0, maxChars)
  }
  const omitted = unique.length - kept.length
  return omitted > 0 ? `${kept.join(',')},+${omitted}` : kept.join(',')
}

function normalizeClientName(name: string | undefined): string | undefined {
  if (!name) {
    return undefined
  }
  const normalized = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '')
  return normalized || undefined
}

/**
 * Map known client naming variants between MCP `tool_call` (`clientInfo.name` / User-Agent) and
 * OAuth `clientName` into one family so e.g. `Anthropic/ClaudeAI` matches `Claude`, without ever
 * matching unrelated clients.
 */
function clientFamily(name: string | undefined): string | undefined {
  const trimmed = name?.trim()
  if (!trimmed) {
    return undefined
  }
  if (/codex/i.test(trimmed)) {
    return 'codex'
  }
  if (/^openai-mcp(?:\s*\(chatgpt\))?$|^chatgpt$/i.test(trimmed)) {
    return 'chatgpt'
  }
  if (/^claude(?:$|[\s/-])|^anthropic\/claude/i.test(trimmed)) {
    return 'claude'
  }
  return undefined
}

function sanitizeClientLabel(name: string | undefined): string | undefined {
  const trimmed = name?.trim()
  return trimmed ? trimmed.slice(0, MAX_BLOB_CHARS) : undefined
}

/**
 * Pick the recent refusal that belongs to this OAuth callback, if any.
 *
 * Requires affirmative client identity evidence so unrelated clients for the same user never
 * consume each other's pending refusals:
 * 1. Exact OAuth client ID hash (same client stepping up).
 * 2. Same known client (`chatgpt`, `codex`), covering per-connection CIMD or re-added connectors.
 * 3. Same normalized client name (e.g. `Claude Code` and `claude-code` after DCR re-registration).
 * 4. Same recognized client family (e.g. `Anthropic/ClaudeAI` refusal and `Claude` callback).
 */
export function matchRecentRefusal(
  refusals: ReadonlyArray<RecentRefusal>,
  candidate: {
    readonly clientIdHash: string
    readonly knownClient?: string
    readonly oauthClientName?: string
    readonly now: number
  }
): { readonly match: RecentRefusal; readonly index: number } | undefined {
  const candidateFamily = candidate.knownClient ?? clientFamily(candidate.oauthClientName)
  const eligible: Array<{ readonly entry: RecentRefusal; readonly index: number }> = []
  for (let index = 0; index < refusals.length; index++) {
    const entry = refusals[index]
    const age = candidate.now - entry.at
    if (age < 0 || age > REFUSAL_WINDOW_MS) {
      continue
    }
    const entryFamily = entry.knownClient ?? clientFamily(entry.client)
    if (candidateFamily && entryFamily && candidateFamily !== entryFamily) {
      continue
    }
    eligible.push({ entry, index })
  }
  if (eligible.length === 0) {
    return undefined
  }

  const byHash = eligible.find(({ entry }) => entry.clientIdHash === candidate.clientIdHash)
  if (byHash) {
    return { match: byHash.entry, index: byHash.index }
  }
  if (candidate.knownClient) {
    const byKnown = eligible.find(({ entry }) => entry.knownClient === candidate.knownClient)
    if (byKnown) {
      return { match: byKnown.entry, index: byKnown.index }
    }
  }
  const normalizedOAuth = normalizeClientName(candidate.oauthClientName)
  if (normalizedOAuth) {
    const byName = eligible.find(
      ({ entry }) => normalizeClientName(entry.client) === normalizedOAuth
    )
    if (byName) {
      return { match: byName.entry, index: byName.index }
    }
  }
  if (candidateFamily) {
    const byFamily = eligible.find(
      ({ entry }) => (entry.knownClient ?? clientFamily(entry.client)) === candidateFamily
    )
    if (byFamily) {
      return { match: byFamily.entry, index: byFamily.index }
    }
  }
  return undefined
}

/** Compute the grant's telemetry fields from the granted scopes and optional linked refusal. */
export function buildAuthUserGrant(params: {
  readonly oauthClient?: string
  readonly grantedScopes: ReadonlyArray<string>
  readonly refusal?: RecentRefusal
  readonly now: number
}): AuthUserGrant {
  const { oauthClient, grantedScopes, refusal, now } = params
  const grantedResourceScopes = resourceScopesOf(grantedScopes)
  const grantKind = classifyGrantKind(grantedScopes)

  if (!refusal) {
    const added = computeAddedScopes(grantedResourceScopes, REQUIRED_RESOURCE_SCOPES)
    return {
      client: sanitizeClientLabel(oauthClient),
      grantKind,
      addedScopes: formatScopeSummary(added),
      recovery: 'none',
      grantedScopeCount: grantedResourceScopes.length,
      addedScopeCount: added.length,
      recoverySeconds: 0
    }
  }

  const grantedSet = new Set(grantedResourceScopes)
  const recovered = refusal.missingScopes.every((scope) => grantedSet.has(scope))
  const added = computeAddedScopes(grantedResourceScopes, refusal.heldScopes)
  return {
    client: sanitizeClientLabel(oauthClient),
    grantKind,
    addedScopes: formatScopeSummary(added),
    recovery: recovered ? 'recovered' : 'not_recovered',
    refusalClient: refusal.client,
    refusalScope: formatScopeSummary(refusal.missingScopes),
    challengeDelivery: refusal.delivery,
    grantedScopeCount: grantedResourceScopes.length,
    addedScopeCount: added.length,
    recoverySeconds: Math.max(0, Math.round((now - refusal.at) / 1000))
  }
}

/** First 16 bytes of SHA-256 hex of `clientId` so raw OAuth client IDs are never stored here. */
export async function hashClientId(clientId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientId))
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
}

async function readStoredRefusals(kv: KVNamespace, userId: string): Promise<Array<RecentRefusal>> {
  const raw = await kv.get(`${REFUSAL_KV_PREFIX}${userId}`, 'json')
  const parsed = StoredRefusalsSchema.safeParse(raw)
  return parsed.success ? parsed.data.refusals : []
}

/**
 * Record a recent missing-scope challenge for `userId` in `OAUTH_KV` so the next OAuth grant
 * within {@link REFUSAL_WINDOW_MS} can measure whether the user recovered.
 *
 * Swallows errors: telemetry must never fail a tool call.
 */
export async function recordRecentRefusal(
  kv: KVNamespace,
  params: {
    readonly userId: string
    readonly clientId: string
    readonly client?: string
    readonly knownClient?: string
    readonly missingScopes: ReadonlyArray<string>
    readonly heldScopes: ReadonlyArray<string>
    readonly delivery: ChallengeDelivery
    readonly now?: number
  }
): Promise<void> {
  const missing = resourceScopesOf(params.missingScopes)
  if (missing.length === 0) {
    return
  }
  const now = params.now ?? Date.now()
  try {
    const clientIdHash = await hashClientId(params.clientId)
    const entry: RecentRefusal = {
      at: now,
      client: sanitizeClientLabel(params.client),
      knownClient: sanitizeClientLabel(params.knownClient),
      clientIdHash,
      missingScopes: missing,
      heldScopes: resourceScopesOf(params.heldScopes),
      delivery: params.delivery
    }
    const existing = await readStoredRefusals(kv, params.userId)
    const fresh = existing.filter(
      (item) =>
        now - item.at >= 0 &&
        now - item.at <= REFUSAL_WINDOW_MS &&
        item.clientIdHash !== clientIdHash &&
        !(entry.knownClient && item.knownClient === entry.knownClient)
    )
    const next = [entry, ...fresh].slice(0, MAX_TRACKED_REFUSALS)
    await kv.put(`${REFUSAL_KV_PREFIX}${params.userId}`, JSON.stringify({ v: 1, refusals: next }), {
      expirationTtl: REFUSAL_KV_TTL_SECONDS
    })
  } catch (error) {
    console.error(`Failed to record step-up refusal, ${String(error)}`)
  }
}

/**
 * Resolve the grant-level and step-up recovery fields for a completed OAuth callback.
 *
 * When the new grant satisfies a linked refusal (`recovery === 'recovered'`), that refusal entry
 * is removed so a later unrelated sign-in isn't counted as a second recovery. A `not_recovered`
 * grant leaves the refusal in place so an immediate retry that succeeds still measures recovery.
 *
 * Swallows KV and lookup errors: telemetry must never fail sign-in.
 */
export async function resolveGrantMetrics(params: {
  readonly kv: KVNamespace
  readonly userId: string
  readonly clientId: string
  readonly redirectUri: string
  readonly grantedScopes: ReadonlyArray<string>
  readonly lookupClient: (clientId: string) => Promise<{
    readonly clientName?: string
    readonly redirectUris?: ReadonlyArray<string>
  } | null>
  readonly now?: number
}): Promise<AuthUserGrant> {
  const now = params.now ?? Date.now()
  let knownClient: string | undefined
  let oauthClientName: string | undefined

  try {
    const clientInfo = await params.lookupClient(params.clientId)
    oauthClientName = sanitizeClientLabel(clientInfo?.clientName)
    const redirectUris = clientInfo?.redirectUris?.length
      ? clientInfo.redirectUris
      : [params.redirectUri]
    const identified = await identifyClient({
      clientId: params.clientId,
      redirectUris: async () => redirectUris
    })
    knownClient = identified.id
  } catch {
    // Still try identifying CIMD or redirect URI without lookupClient.
    try {
      const identified = await identifyClient({
        clientId: params.clientId,
        redirectUris: async () => [params.redirectUri]
      })
      knownClient = identified.id
    } catch {
      // Ignore: proceed without client label.
    }
  }

  const oauthClient = knownClient ?? oauthClientName
  try {
    const refusals = await readStoredRefusals(params.kv, params.userId)
    const clientIdHash = await hashClientId(params.clientId)
    const matched = matchRecentRefusal(refusals, {
      clientIdHash,
      knownClient,
      oauthClientName,
      now
    })
    const grant = buildAuthUserGrant({
      oauthClient,
      grantedScopes: params.grantedScopes,
      refusal: matched?.match,
      now
    })
    if (matched && grant.recovery === 'recovered') {
      const remaining = refusals.filter((_, index) => index !== matched.index)
      const key = `${REFUSAL_KV_PREFIX}${params.userId}`
      if (remaining.length === 0) {
        await params.kv.delete(key)
      } else {
        await params.kv.put(key, JSON.stringify({ v: 1, refusals: remaining }), {
          expirationTtl: REFUSAL_KV_TTL_SECONDS
        })
      }
    }
    return grant
  } catch (error) {
    console.error(`Failed to resolve step-up recovery metrics, ${String(error)}`)
    return buildAuthUserGrant({
      oauthClient,
      grantedScopes: params.grantedScopes,
      now
    })
  }
}
