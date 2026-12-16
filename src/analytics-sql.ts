const QUERY_PATH = '/accounts/{account_id}/analytics/sql'

/**
 * The account-scoped Analytics SQL query route (`/accounts/{account_id}/analytics/sql`), not
 * introspection. It is distinct from Workers Analytics Engine SQL
 * (`/accounts/{account_id}/analytics_engine/sql`). The account-less route is refused in
 * `src/policy-guards.ts`.
 */
export function isAnalyticsSqlQueryTemplate(path: string): boolean {
  return path === QUERY_PATH
}

/** Concrete API paths for the SELECT-only account-scoped query operations, relative to the API base. */
export const ANALYTICS_SQL_QUERY_PATH = /^\/accounts\/[0-9a-f]{32}\/analytics\/sql\/?$/
