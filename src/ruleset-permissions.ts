/**
 * The permissions a zone Rulesets API request needs, where the spec's are wrong.
 *
 * Forge merges endpoints that exist under both accounts and zones into one
 * `/{account_or_zone}/{account_or_zone_id}/…` operation, and keeps only the
 * account variant's `x-api-token-group` (checked against `openapi@5d6f585`:
 * `cloudflare/api-schemas` lists Cache Settings, Zone WAF and the other zone
 * permissions for `/zones/{zone_id}/rulesets/…`, and forge's merged operation
 * lists none of them). The zone paths `processSpec` splits back out therefore
 * claim the account permissions, such as Account Rulesets and Account WAF.
 *
 * And the spec lists one permission set for every phase, when each phase
 * belongs to one product: the Cache Rules entry point needs Cache Settings,
 * not Transform Rules. Since any one listed permission counts as enough, a
 * connection asked for `account-rulesets.read` on a Cache Rules request, and
 * one holding it was told its refusal was the user's role.
 *
 * So for a zone request:
 *
 * - to a phase entry point (`/zones/{zone_id}/rulesets/phases/{phase}/entrypoint`
 *   and its versions) of a phase in {@link ZONE_PHASE_PERMISSIONS}, the phase's
 *   permission replaces the spec's;
 * - to any other zone ruleset endpoint (the phase isn't in the path, or isn't
 *   mapped), the zone permissions ({@link ZONE_RULESET_PERMISSIONS}) replace
 *   the spec's. The spec's are the
 *   account variant's (Account Rulesets, Account WAF, Magic Firewall…), and
 *   keeping them made the step-up ask for `account-rulesets.*` on a zone path,
 *   which matched it by name and didn't help. No single zone permission wins,
 *   so the refusal lists them and asks for none. The cost: since the phase
 *   isn't known, any zone permission counts there (`zone-waf.read` on a Cache
 *   Rules ruleset fetched by ID), so a refusal by a connection holding one is
 *   still explained as something other than a missing scope. And an empty list
 *   from a connection holding only account scopes is refused as unproven.
 *
 * A request the spec has no permissions for keeps none: it is left to the
 * explanation of an unlisted endpoint rather than guessed.
 *
 * Account requests keep the spec's permissions: there forge kept the right
 * list, and some account phases need two permissions at once (Account WAF and
 * Account Rulesets), which "any one is enough" can't express.
 */

/**
 * Each zone phase's permission, without its ` Read` or ` Write`, from the
 * Cloudflare API token permissions reference (each permission names the product
 * it grants) and the Ruleset Engine phases list (each phase names its product).
 * Only phases whose permission `cloudflare/api-schemas` lists for zone rulesets
 * are here. Others, such as `http_request_snippets` and
 * `http_request_cloud_connector`, which are managed through `/snippets` and
 * `/cloud_connector` rather than an entry point, get the zone list.
 */
export const ZONE_PHASE_PERMISSIONS: ReadonlyMap<string, string> = new Map([
  ['http_request_dynamic_redirect', 'Dynamic URL Redirects'],
  ['http_request_sanitize', 'Sanitize'],
  ['http_request_transform', 'Zone Transform Rules'],
  ['http_config_settings', 'Config Settings'],
  ['http_request_origin', 'Origin'],
  ['ddos_l7', 'HTTP DDoS Managed Ruleset'],
  ['http_request_firewall_custom', 'Zone WAF'],
  ['http_ratelimit', 'Zone WAF'],
  ['http_request_firewall_managed', 'Zone WAF'],
  ['http_request_sbfm', 'Bot Management'],
  ['http_request_late_transform', 'Zone Transform Rules'],
  ['http_request_cache_settings', 'Cache Settings'],
  ['http_response_firewall_custom', 'Zone WAF'],
  ['http_response_firewall_managed', 'Zone WAF'],
  ['http_response_cache_settings', 'Cache Settings'],
  ['http_custom_errors', 'Custom Errors'],
  ['http_response_headers_transform', 'Zone Transform Rules'],
  ['http_response_compression', 'Response Compression'],
  ['http_log_custom_fields', 'Logs']
])

/**
 * The zone permissions, without ` Read` or ` Write`, that `cloudflare/api-schemas`
 * lists for every `/zones/{zone_id}/rulesets/…` endpoint, less those it also
 * lists for `/accounts/{account_id}/rulesets/…` (Account Rulesets, Account WAF,
 * Magic Firewall, Select Configuration…). Logs is listed for both, and stays:
 * `http_log_custom_fields` is a zone phase. These are the phases' permissions
 * plus Custom Pages and Managed headers, which no phase in
 * {@link ZONE_PHASE_PERMISSIONS} takes. Snippets and Cloud Connector aren't
 * listed for these endpoints, so they aren't here: their rules are managed
 * through `/snippets` and `/cloud_connector`.
 */
export const ZONE_RULESET_PERMISSIONS: ReadonlySet<string> = new Set([
  ...ZONE_PHASE_PERMISSIONS.values(),
  'Custom Pages',
  'Managed headers'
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
  const phase = ZONE_PHASE_ENTRYPOINT.exec(path)?.[1]
  const product = phase === undefined ? undefined : ZONE_PHASE_PERMISSIONS.get(phase)
  if (product) {
    return withAccess(method, [product])
  }
  if (ZONE_RULESETS.test(path)) {
    return withAccess(method, ZONE_RULESET_PERMISSIONS)
  }
  return permissions
}
