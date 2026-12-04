import type { EndpointAccess } from './api-permissions'

/**
 * The permissions a zone Rulesets API request needs, where the spec's are too broad.
 *
 * In `cloudflare/api-schemas`, `/zones/{zone_id}/rulesets/…` lists 48 OAuth
 * scopes (including `account-rulesets.*`, `magic-firewall.*`, and
 * `l4-ddos-managed-ruleset.*`) across every phase, while the Rulesets service
 * checks each phase's own permission downstream. Each phase belongs to one
 * product: the Cache Rules entry point needs Cache Settings, not Transform
 * Rules. Since any one listed scope counts as enough, a connection asked for
 * `account-rulesets.read` on a Cache Rules request, and one holding it was told
 * its refusal was the user's role.
 *
 * Each phase is granted by its own API token permissions (and the OAuth scopes
 * of the same names), and a ruleset fetched by ID needs the permission for its
 * phase.
 *
 * So for a zone request:
 *
 * - to a phase entry point (`/zones/{zone_id}/rulesets/phases/{phase}/entrypoint`
 *   and its versions) of a phase in {@link ZONE_PHASE_PERMISSIONS}, the
 *   permissions that grant the phase replace the spec's;
 * - to any other zone ruleset endpoint (the phase isn't in the path, or isn't
 *   mapped), the permissions that grant zone rulesets in general
 *   ({@link ZONE_RULESET_PERMISSIONS}) replace the spec's. The spec's are the
 *   account variant's (Account Rulesets, Magic Firewall…), and keeping them
 *   made the step-up ask for `account-rulesets.*` on a zone path, which matched
 *   it by name and didn't help. No single permission wins, so the refusal lists
 *   them and asks for none. The cost: since the phase isn't known, any of them
 *   counts there (`zone-waf.read` on a Cache Rules ruleset fetched by ID), so a
 *   refusal by a connection holding one is still explained as something other
 *   than a missing scope. And an empty list from a connection holding none is
 *   refused as unproven.
 *
 * A request the spec has no permissions for keeps none: it is left to the
 * explanation of an unlisted endpoint rather than guessed.
 *
 * Account requests keep the spec's permissions: there forge kept the right
 * list, and some account phases need two permissions at once (Account WAF and
 * Account Rulesets), which "any one is enough" can't express.
 */

/**
 * The permissions, without ` Read` or ` Write`, that grant each zone phase. The
 * first is the phase's own product, the one a step-up asks for; the others also
 * grant it. Account WAF and Transform Rules are account permissions, but they
 * cover the zone phases of every zone in the account. Phases whose Write
 * permission doesn't grant writes (`http_request_trust_and_safety`, read-only
 * under Zone WAF Write) and those no API token permission grants aren't here,
 * and get the zone list.
 */
export const ZONE_PHASE_PERMISSIONS: ReadonlyMap<string, readonly [string, ...Array<string>]> =
  new Map<string, readonly [string, ...Array<string>]>([
    ['ddos_l7', ['HTTP DDoS Managed Ruleset']],
    ['http_config_settings', ['Config Settings']],
    ['http_custom_errors', ['Custom Errors', 'Custom Pages']],
    ['http_log_custom_fields', ['Logs']],
    ['http_ratelimit', ['Zone WAF', 'Account WAF']],
    ['http_request_cache_settings', ['Cache Settings']],
    ['http_request_cloud_connector', ['Cloud Connector']],
    ['http_request_detection_leaked_credentials', ['Zone WAF', 'Account WAF']],
    ['http_request_dynamic_redirect', ['Dynamic URL Redirects']],
    ['http_request_firewall_custom', ['Zone WAF', 'Account WAF']],
    ['http_request_firewall_managed', ['Zone WAF', 'Account WAF']],
    ['http_request_firewall_scan_file', ['Zone WAF', 'Account WAF']],
    ['http_request_late_transform', ['Zone Transform Rules', 'Transform Rules']],
    ['http_request_late_transform_managed', ['Managed headers']],
    ['http_request_origin', ['Origin']],
    ['http_request_payment_required', ['Payments Gateway']],
    ['http_request_sanitize', ['Sanitize']],
    ['http_request_sbfm', ['Bot Management']],
    ['http_request_snippets', ['Snippets']],
    ['http_request_transform', ['Zone Transform Rules', 'Transform Rules']],
    ['http_response_cache_settings', ['Cache Settings']],
    ['http_response_compression', ['Response Compression']],
    ['http_response_firewall_custom', ['Zone WAF', 'Account WAF']],
    ['http_response_firewall_managed', ['Zone WAF', 'Account WAF']],
    ['http_response_headers_transform', ['Zone Transform Rules', 'Transform Rules']],
    ['http_response_headers_transform_managed', ['Managed headers']]
  ])

/**
 * The permissions, without ` Read` or ` Write`, that grant zone rulesets in
 * general, such as listing them. Snippets, Cloud Connector and Payments Gateway
 * grant only their own phase.
 */
export const ZONE_RULESET_PERMISSIONS: ReadonlySet<string> = new Set([
  'Account WAF',
  'Bot Management',
  'Cache Settings',
  'Config Settings',
  'Custom Errors',
  'Custom Pages',
  'Dynamic URL Redirects',
  'HTTP DDoS Managed Ruleset',
  'Logs',
  'Managed headers',
  'Origin',
  'Response Compression',
  'Sanitize',
  'Transform Rules',
  'Zone Transform Rules',
  'Zone WAF'
])

const ZONE_PHASE_ENTRYPOINT =
  /^\/zones\/[^/]+\/rulesets\/phases\/([^/]+)\/entrypoint(?:\/versions(?:\/[^/]+)?)?\/?$/
const ZONE_RULESETS = /^\/zones\/[^/]+\/rulesets(?:\/|$)/

/** `Read` and `Write` for GET and HEAD, `Write` otherwise, as the spec lists them. */
function withAccess(method: string, products: Iterable<string>): Array<string> {
  const read = ['GET', 'HEAD'].includes(method.toUpperCase())
  return [...products].flatMap((product) =>
    read ? [`${product} Read`, `${product} Write`] : [`${product} Write`]
  )
}

function zonePhaseProducts(path: string): readonly [string, ...Array<string>] | undefined {
  const phase = ZONE_PHASE_ENTRYPOINT.exec(path)?.[1]
  return phase === undefined ? undefined : ZONE_PHASE_PERMISSIONS.get(phase)
}

/**
 * The permissions a request needs: the spec's, corrected for zone Rulesets API
 * requests (see the module comment). Any one of them is enough.
 *
 * @param method - The request method.
 * @param path - The request path below the API base, such as
 *   `/zones/abc/rulesets/phases/http_request_cache_settings/entrypoint`.
 * @param permissions - What the spec lists, from `acceptedPermissions`.
 * @returns The permission names, or `undefined` when there are none to go by.
 */
export function requestPermissions(
  method: string,
  path: string,
  permissions: ReadonlyArray<string> | undefined
): ReadonlyArray<string> | undefined {
  if (permissions === undefined) {
    return undefined
  }
  const products = zonePhaseProducts(path)
  if (products) {
    return withAccess(method, products)
  }
  if (ZONE_RULESETS.test(path)) {
    return withAccess(method, ZONE_RULESET_PERMISSIONS)
  }
  return permissions
}

/**
 * The access a request accepts: the spec's `x-api-token-group` and
 * `x-forge-oauth-scopes`, replaced on zone Rulesets API paths so the spec's
 * cross-phase and account-implied scopes do not leak onto zone requests.
 */
export function requestAccess(
  method: string,
  path: string,
  access: EndpointAccess | undefined
): EndpointAccess | undefined {
  if (!access || (!access.permissions?.length && !access.scopes?.length)) {
    return undefined
  }
  const products = zonePhaseProducts(path)
  if (products) {
    return { permissions: withAccess(method, products) }
  }
  if (ZONE_RULESETS.test(path)) {
    return { permissions: withAccess(method, ZONE_RULESET_PERMISSIONS) }
  }
  return access
}

/**
 * The permissions a step-up should ask for, when that is narrower than every
 * permission the request accepts: a zone phase's own product, not the
 * account-wide one that also grants it (Zone WAF, not Account WAF).
 *
 * @param method - The request method.
 * @param path - The request path below the API base.
 * @returns The permission names, or `undefined` to choose among all accepted.
 */
export function permissionsToAskFor(
  method: string,
  path: string
): ReadonlyArray<string> | undefined {
  const products = zonePhaseProducts(path)
  return products && withAccess(method, [products[0]])
}
