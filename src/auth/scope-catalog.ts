import { z } from 'zod'
import { DERIVED_OAUTH_SCOPES, INTERNAL_OAUTH_SCOPES } from './derived-oauth-scopes'
import type { ScopeDefinition } from './derived-oauth-scopes'
import { ALL_SCOPES, SCOPE_DEFINITIONS } from './scopes'
import { isValidExternalOAuthScope } from '../www-authenticate'

/** KV key storing the latest validated public OAuth scope catalog fetched from Gauss. */
export const SCOPE_CATALOG_KV_KEY = 'oauth-scope-catalog:v1'

/** Isolate-local cache TTL (5 minutes). */
const MEMORY_CACHE_TTL_MS = 5 * 60 * 1000

/** KV cache TTL (1 hour). */
const KV_CACHE_TTL_SECONDS = 3600

/** Minimum interval between outbound `/oauth/scopes` refreshes per isolate (60 seconds). */
const REFRESH_COOLDOWN_MS = 60 * 1000

/** Upper bound on waiting for Gauss `/oauth/scopes` before falling back to the static catalog. */
const FETCH_TIMEOUT_MS = 3000

const GaussOAuthScopeSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string().optional(),
  attributes: z.record(z.string(), z.unknown()).optional()
})

const GaussOAuthScopesResponseSchema = z.object({
  success: z.literal(true),
  result: z.array(GaussOAuthScopeSchema)
})

const CachedKvCatalogSchema = z.object({
  fetchedAt: z.number(),
  scopes: z.record(
    z.string(),
    z.object({
      name: z.string(),
      category: z.string()
    })
  )
})

/** Minimal read-only view consumed by refusal and step-up checks. */
export interface ScopeCatalogView {
  hasCatalogScope(scope: string): boolean
  scopeLabel(scope: string): string
}

/** Resolved OAuth scope catalog combining the bundled static fallback with live Gauss scopes. */
export interface DynamicScopeCatalog extends ScopeCatalogView {
  readonly definitions: Readonly<Record<string, ScopeDefinition>>
  readonly allowedScopes: ReadonlySet<string>
  readonly catalogScopes: ReadonlySet<string>
  readonly version: string
}

const STATIC_CATALOG_SCOPES = new Set<string>([
  ...Object.keys(DERIVED_OAUTH_SCOPES),
  ...Object.keys(INTERNAL_OAUTH_SCOPES)
])

function buildCatalog(
  dynamicScopes: Readonly<Record<string, ScopeDefinition>>
): DynamicScopeCatalog {
  const definitions = { ...SCOPE_DEFINITIONS }
  const catalogScopes = new Set<string>(STATIC_CATALOG_SCOPES)
  const allowedScopes = new Set<string>(ALL_SCOPES)
  const extraIds: Array<string> = []

  for (const [id, def] of Object.entries(dynamicScopes)) {
    if (!isValidExternalOAuthScope(id)) {
      continue
    }
    const name = def.name.trim()
    if (!name) {
      continue
    }
    const category = def.category.trim() || 'Other'
    definitions[id] = { name, category }
    catalogScopes.add(id)
    if (!allowedScopes.has(id)) {
      allowedScopes.add(id)
      extraIds.push(id)
    }
  }

  extraIds.sort()
  const version = extraIds.length === 0 ? 'static' : `dynamic:${extraIds.join(',')}`

  return {
    definitions,
    allowedScopes,
    catalogScopes,
    version,
    hasCatalogScope(scope: string): boolean {
      return catalogScopes.has(scope)
    },
    scopeLabel(scope: string): string {
      const name = definitions[scope]?.name
      return name ? `\`${scope}\` (${name})` : `\`${scope}\``
    }
  }
}

/** Static fallback catalog built from the bundled `derived-oauth-scopes.json` snapshot. */
export const STATIC_SCOPE_CATALOG: DynamicScopeCatalog = buildCatalog({})

interface MemoryCacheEntry {
  readonly catalog: DynamicScopeCatalog
  readonly loadedAtMs: number
}

let memoryCache: MemoryCacheEntry | undefined
let lastFetchAttemptMs = 0
let inFlightRefresh: Promise<DynamicScopeCatalog> | undefined

/**
 * Parse and filter a Gauss `/oauth/scopes` (`/public/oauth_clients/scopes`) response.
 *
 * Keeps only non-deprecated external dot-notation scopes matching
 * {@link isValidExternalOAuthScope}. Returns `undefined` if the payload is malformed
 * or empty so callers keep the previous/static catalog (fail-closed).
 */
export function parseGaussOAuthScopes(
  payload: unknown
): Record<string, ScopeDefinition> | undefined {
  const parsed = GaussOAuthScopesResponseSchema.safeParse(payload)
  if (!parsed.success || parsed.data.result.length === 0) {
    return undefined
  }
  const scopes: Record<string, ScopeDefinition> = {}
  let count = 0
  for (const item of parsed.data.result) {
    if (!isValidExternalOAuthScope(item.id)) {
      continue
    }
    const deprecated = item.attributes?.deprecated
    if (deprecated === 'true' || deprecated === true) {
      continue
    }
    const name = item.name.trim()
    if (!name) {
      continue
    }
    scopes[item.id] = {
      name,
      category: item.category?.trim() || 'Other'
    }
    count++
  }
  return count > 0 ? scopes : undefined
}

/** Return the isolate's currently loaded catalog without I/O, falling back to static. */
export function getCurrentScopeCatalogSync(): DynamicScopeCatalog {
  return memoryCache?.catalog ?? STATIC_SCOPE_CATALOG
}

/**
 * Load the cached dynamic scope catalog from isolate memory or `OAUTH_KV`,
 * falling back cleanly to {@link STATIC_SCOPE_CATALOG} on miss or error.
 */
export async function getCachedScopeCatalog(
  kv: KVNamespace | undefined,
  nowMs: number = Date.now()
): Promise<DynamicScopeCatalog> {
  if (memoryCache && nowMs - memoryCache.loadedAtMs < MEMORY_CACHE_TTL_MS) {
    return memoryCache.catalog
  }
  if (!kv) {
    return memoryCache?.catalog ?? STATIC_SCOPE_CATALOG
  }

  try {
    const raw = await kv.get(SCOPE_CATALOG_KV_KEY, 'json')
    const parsed = CachedKvCatalogSchema.safeParse(raw)
    if (parsed.success) {
      const catalog = buildCatalog(parsed.data.scopes)
      memoryCache = { catalog, loadedAtMs: nowMs }
      return catalog
    }
  } catch {
    // Fall back to existing memory cache or bundled static catalog.
  }

  return memoryCache?.catalog ?? STATIC_SCOPE_CATALOG
}

/** Options for refreshing the live OAuth scope catalog from Cloudflare (`/oauth/scopes`). */
export interface RefreshScopeCatalogOptions {
  readonly apiBase: string
  readonly apiToken: string
  readonly kv?: KVNamespace
  readonly force?: boolean
  readonly nowMs?: number
}

/**
 * Fetch the live public OAuth scope catalog from Cloudflare (`GET ${apiBase}/oauth/scopes`,
 * backed by Gauss `/public/oauth_clients/scopes`), validate and merge it with the bundled
 * static fallback, and persist it in isolate memory and `OAUTH_KV`.
 *
 * Honors a per-isolate cooldown to prevent amplification from unknown or spoofed scopes,
 * deduplicates concurrent fetches, and never throws.
 */
export async function refreshScopeCatalogFromCloudflare(
  options: RefreshScopeCatalogOptions
): Promise<DynamicScopeCatalog> {
  const nowMs = options.nowMs ?? Date.now()
  if (
    !options.force &&
    lastFetchAttemptMs > 0 &&
    nowMs - lastFetchAttemptMs < REFRESH_COOLDOWN_MS
  ) {
    return getCurrentScopeCatalogSync()
  }
  if (inFlightRefresh) {
    return inFlightRefresh
  }

  lastFetchAttemptMs = nowMs
  const run = (async (): Promise<DynamicScopeCatalog> => {
    try {
      const url = `${options.apiBase.replace(/\/$/, '')}/oauth/scopes`
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      if (!response.ok) {
        return getCurrentScopeCatalogSync()
      }
      const scopes = parseGaussOAuthScopes(await response.json())
      if (!scopes) {
        return getCurrentScopeCatalogSync()
      }

      const catalog = buildCatalog(scopes)
      memoryCache = { catalog, loadedAtMs: nowMs }
      if (options.kv) {
        try {
          await options.kv.put(SCOPE_CATALOG_KV_KEY, JSON.stringify({ fetchedAt: nowMs, scopes }), {
            expirationTtl: KV_CACHE_TTL_SECONDS
          })
        } catch {
          // Best-effort KV write; isolate memory cache is already updated.
        }
      }
      return catalog
    } catch {
      return getCurrentScopeCatalogSync()
    }
  })()

  inFlightRefresh = run
  try {
    return await run
  } finally {
    if (inFlightRefresh === run) {
      inFlightRefresh = undefined
    }
  }
}

/**
 * Ensure `scopes` are checked against the freshest available catalog.
 *
 * Zero-I/O fast path when every requested scope is already in isolate memory
 * or the bundled static catalog. Only reads `OAUTH_KV` and refreshes from
 * Gauss `/oauth/scopes` when an unrecognized external scope appears.
 */
export async function ensureScopesKnown(
  scopes: ReadonlyArray<string>,
  options: Omit<RefreshScopeCatalogOptions, 'force'>
): Promise<DynamicScopeCatalog> {
  const current = getCurrentScopeCatalogSync()
  if (scopes.every((scope) => current.hasCatalogScope(scope))) {
    return current
  }

  const fromKv = await getCachedScopeCatalog(options.kv, options.nowMs)
  if (scopes.every((scope) => fromKv.hasCatalogScope(scope))) {
    return fromKv
  }

  return refreshScopeCatalogFromCloudflare(options)
}

/** Reset isolate-local cache and cooldown state (for tests). */
export function resetScopeCatalogCacheForTesting(): void {
  memoryCache = undefined
  lastFetchAttemptMs = 0
  inFlightRefresh = undefined
}
