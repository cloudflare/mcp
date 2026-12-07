/**
 * The permissions a Spend Policies API request needs, which the spec doesn't list.
 *
 * `/accounts/{account_id}/billing/spend-policies` and the paths below it (one
 * policy, `/activity`, a policy's `/audit`) have no `x-api-token-group` in the
 * pinned spec, so `authorize()` called them `unlisted`. A refused OAuth request
 * was then told reconnecting wouldn't help, and never stepped up: Billing Read
 * and Billing Write are internal scopes (`INTERNAL_OAUTH_SCOPES`) no consent
 * template includes, so a connection only gets one by stepping up. Measured
 * with API tokens (December 2026): without a Billing permission every request
 * is refused with `10000`; Billing Read reads the list, a policy, `/activity`
 * and `/audit`, but not create or delete; Billing Edit does both.
 *
 * So a GET or HEAD accepts Billing Read or Billing Write, and anything else
 * Billing Write, as every other `/billing/` account endpoint lists them. These
 * fill in only where the spec lists nothing; once it lists permissions for
 * these operations, the spec's are used.
 */

const SPEND_POLICIES = /^\/accounts\/[^/]+\/billing\/spend-policies(?:\/[^/]+(?:\/audit)?)?\/?$/

/**
 * The permissions a Spend Policies API request needs (see the module comment).
 * Any one of them is enough.
 *
 * @param method - The request method.
 * @param path - The request path below the API base, such as
 *   `/accounts/abc/billing/spend-policies`.
 * @returns The permission names, or `undefined` for any other path.
 */
export function spendPolicyPermissions(
  method: string,
  path: string
): ReadonlyArray<string> | undefined {
  if (!SPEND_POLICIES.test(path)) {
    return undefined
  }
  return ['GET', 'HEAD'].includes(method.toUpperCase())
    ? ['Billing Read', 'Billing Write']
    : ['Billing Write']
}
