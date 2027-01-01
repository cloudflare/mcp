import { DERIVED_OAUTH_SCOPES, INTERNAL_OAUTH_SCOPES } from './derived-oauth-scopes'
import type { ScopeDefinition } from './derived-oauth-scopes'

const CORE_SCOPE_DEFINITIONS = {
  offline_access: {
    name: 'Offline access',
    category: 'Core'
  },
  'user:read': {
    name: 'User Read',
    category: 'Core'
  },
  'account:read': {
    name: 'Account Read',
    category: 'Core'
  }
} as const satisfies Record<string, ScopeDefinition>

export type ScopeName =
  | keyof typeof CORE_SCOPE_DEFINITIONS
  | keyof typeof DERIVED_OAUTH_SCOPES
  | keyof typeof INTERNAL_OAUTH_SCOPES

/** A preset set of scopes offered on the consent page. */
export interface ScopeTemplate {
  name: string
  scopes: ReadonlyArray<ScopeName>
}

/** Scopes required for identity, account discovery, and refresh tokens. */
export const REQUIRED_SCOPES = [
  'user:read',
  'offline_access',
  'account:read'
] as const satisfies ReadonlyArray<ScopeName>

/** The built-in permission presets. */
export type TemplateName = 'minimal' | 'read-only' | 'full-access'

/**
 * Default template: the least access. Clients that support step-up ask for
 * each further scope the first time a tool needs it.
 */
export const DEFAULT_TEMPLATE: TemplateName = 'minimal'

function isReadOnlyScope(scope: string): boolean {
  const action = scope.split(/[:.]/).at(-1)
  return (
    action === 'read' ||
    action === 'metadata_read' ||
    action === 'monitoring' ||
    action === 'report'
  )
}

/** Canonical production catalog plus required OAuth bootstrap scopes and the internal scopes. */
// oxlint-disable-next-line quality/no-known-value-widening -- Scope definitions are looked up by dynamic scope names.
export const SCOPE_DEFINITIONS: Record<string, ScopeDefinition> = {
  ...CORE_SCOPE_DEFINITIONS,
  ...DERIVED_OAUTH_SCOPES,
  ...INTERNAL_OAUTH_SCOPES
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The keys come from the scope table declared immediately above.
const scopeNames = Object.keys(SCOPE_DEFINITIONS) as Array<ScopeName>

/**
 * The scopes a template may ask for. The internal scopes cover billing, so no
 * template includes them: a connection gets one by stepping up when a call needs it.
 */
const templateScopeNames = scopeNames.filter((scope) => !(scope in INTERNAL_OAUTH_SCOPES))

/**
 * Every scope this server can grant: advertised as the authorization server's
 * `scopes_supported` and enforced at /authorize. The consent page picks the scopes.
 */
export const ALL_SCOPES: ReadonlyArray<ScopeName> = scopeNames
/**
 * Every scope a token for the MCP resource may carry: published as the resource's
 * `scopes_supported` (RFC 9728). ChatGPT refuses to request a scope the resource doesn't
 * list ("Requested scopes are not allowed for connector"), so a step-up can only ask for
 * scopes listed here. `offline_access` is a grant property, not a resource scope.
 */
export const RESOURCE_SCOPES: ReadonlyArray<ScopeName> = scopeNames.filter(
  (scope) => scope !== 'offline_access'
)
/**
 * Every read scope, the internal billing ones included, plus the required bootstrap scopes: the
 * most a client's request may preselect on the consent page. A billing:read step-up is a read.
 */
export const READ_SCOPES: ReadonlyArray<ScopeName> = Array.from(
  new Set<ScopeName>([...REQUIRED_SCOPES, ...scopeNames.filter(isReadOnlyScope)])
)
const readOnlyScopes = Array.from(
  new Set<ScopeName>([...REQUIRED_SCOPES, ...templateScopeNames.filter(isReadOnlyScope)])
)
export const SCOPE_TEMPLATES: Record<TemplateName, ScopeTemplate> = {
  // Identity and accounts only. A client that supports step-up asks for more when a
  // refused call needs it (insufficient_scope), so users can start from almost nothing.
  minimal: {
    name: 'Minimal',
    scopes: REQUIRED_SCOPES
  },
  'read-only': {
    name: 'Read only',
    scopes: readOnlyScopes
  },
  'full-access': {
    name: 'Full access',
    scopes: templateScopeNames
  }
}
