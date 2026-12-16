import { d1QueryPermissions } from './d1-query-permissions'
import { permissionsToAskFor, requestPermissions } from './ruleset-permissions'
import { spendPolicyPermissions } from './spend-policy-permissions'

/** What a request to an endpoint accepts, after the corrections to the spec. */
export interface EndpointPermissions {
  /** The permissions the request accepts, any one enough, or `undefined` when there are none to go by. */
  readonly permissions: ReadonlyArray<string> | undefined
  /** The permissions a step-up should ask for, when narrower than `permissions`. */
  readonly askFor: ReadonlyArray<string> | undefined
}

const TELEMETRY_QUERY = /^\/accounts\/[^/]+\/workers\/observability\/telemetry\/query\/?$/

/**
 * cloudflare/api-schemas@eaab757 includes the three reads missing from the pinned
 * query endpoint. Only correct the old pair; defer to the spec once it changes.
 */
function telemetryQueryPermissions(
  method: string,
  path: string,
  listed: ReadonlyArray<string> | undefined
) {
  if (
    method.toUpperCase() === 'POST' &&
    TELEMETRY_QUERY.test(path) &&
    listed?.length === 2 &&
    listed.includes('Observability Write') &&
    listed.includes('Workers Observability Write')
  ) {
    return [
      'Observability Read',
      'Workers Metadata Read-Only',
      'Workers Observability Read',
      ...listed
    ]
  }
  return listed
}

/**
 * The permissions a request needs, from what the spec lists and the local
 * corrections, in the one order every tool surface uses: `execute`'s
 * `reviewResponse`, the direct tools, and App reads (`src/mcp-apps/api-read.ts`):
 *
 * 1. the spec's `x-api-token-group`;
 * 2. where it lists none, the Spend Policies permissions
 *    (`src/spend-policy-permissions.ts`);
 * 3. the read permissions for Workers telemetry queries;
 * 4. D1's SQL endpoints without D1 Metadata Read (`src/d1-query-permissions.ts`);
 * 5. then the zone Rulesets correction (`src/ruleset-permissions.ts`), which
 *    leaves a request with no permissions unlisted, so it must come last.
 *
 * @param method - The request method.
 * @param path - The request path below the API base.
 * @param listed - What the spec lists, from `acceptedPermissions`.
 * @returns The permissions for `authorize()` and the ones a step-up asks for.
 */
export function endpointPermissions(
  method: string,
  path: string,
  listed: ReadonlyArray<string> | undefined
): EndpointPermissions {
  let permissions = listed ?? spendPolicyPermissions(method, path)
  permissions = telemetryQueryPermissions(method, path, permissions)
  permissions = d1QueryPermissions(method, path, permissions)
  return {
    permissions: requestPermissions(method, path, permissions),
    askFor: permissionsToAskFor(method, path)
  }
}
