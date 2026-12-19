/**
 * The permissions D1's export and import endpoints need, which the spec doesn't list.
 *
 * `POST /accounts/{account_id}/d1/database/{database_id}/export` and `/import`
 * have no `x-api-token-group` in the pinned spec, so `authorize()` called them
 * `unlisted`. An OAuth connection then got no step-up challenge for `d1.write`
 * and Cloudflare refused the request with `10000`, even though both endpoints
 * require D1 Write.
 *
 * So these two endpoints accept D1 Write (the permission the API docs list for
 * both). They fill in only where the spec lists nothing; once it lists
 * permissions for them, the spec's are used.
 */

const D1_TRANSFER = /^\/accounts\/[^/]+\/d1\/database\/[^/]+\/(?:export|import)\/?$/

/**
 * The permissions a D1 database export or import needs (see the module comment).
 *
 * @param method - The request method.
 * @param path - The request path below the API base, such as
 *   `/accounts/abc/d1/database/db/export`.
 * @param listed - What the spec lists, or `undefined`.
 * @returns `['D1 Write']` for a POST to `/export` or `/import` when `listed` is
 *   `undefined`, otherwise `listed` as it is.
 */
export function d1WritePermissions(
  method: string,
  path: string,
  listed: ReadonlyArray<string> | undefined
): ReadonlyArray<string> | undefined {
  if (listed || method.toUpperCase() !== 'POST' || !D1_TRANSFER.test(path)) {
    return listed
  }
  return ['D1 Write']
}
