/**
 * Corrects the spec's permissions for D1's SQL endpoints.
 *
 * The pinned spec lists D1 Metadata Read for `POST /accounts/{account_id}/d1/database/{database_id}/raw`
 * and `/query`, as it does for every D1 read. That permission "grants read access to D1 configuration",
 * not to SQL: measured with API tokens (December 2026), one holding only D1 Metadata Read is refused
 * on both endpoints with `403 7403: The given account is not valid or is not authorized to access this
 * service`, while D1 Read runs the same `SELECT`. Counted as accepted, a connection holding only
 * `d1.metadata_read` was told it already had a scope the endpoint accepts, and never stepped up.
 *
 * So for these two endpoints D1 Metadata Read is dropped from what the spec lists; the rest stays.
 */

const D1_SQL = /^\/accounts\/[^/]+\/d1\/database\/[^/]+\/(?:raw|query)\/?$/

/** The D1 permission that doesn't grant SQL (see the module comment). */
const NOT_FOR_SQL = 'D1 Metadata Read'

/**
 * The permissions a request to D1's SQL endpoints accepts, without D1 Metadata Read.
 *
 * @param method - The request method.
 * @param path - The request path below the API base, such as `/accounts/abc/d1/database/db/raw`.
 * @param listed - What the spec lists, or `undefined`.
 * @returns `listed` without D1 Metadata Read for a POST to `/raw` or `/query`, else `listed` as it is.
 */
export function d1QueryPermissions(
  method: string,
  path: string,
  listed: ReadonlyArray<string> | undefined
): ReadonlyArray<string> | undefined {
  if (!listed || method.toUpperCase() !== 'POST' || !D1_SQL.test(path)) {
    return listed
  }
  return listed.filter((permission) => permission !== NOT_FOR_SQL)
}
