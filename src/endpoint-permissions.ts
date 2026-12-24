import { d1QueryPermissions } from './d1-query-permissions'
import { d1TransferPermissions } from './d1-transfer-permissions'
import { permissionsToAskFor, requestPermissions } from './ruleset-permissions'
import { spendPolicyPermissions } from './spend-policy-permissions'

/** What a request to an endpoint accepts, after the corrections to the spec. */
export interface EndpointPermissions {
  /** The permissions the request accepts, any one enough, or `undefined` when there are none to go by. */
  readonly permissions: ReadonlyArray<string> | undefined
  /** The permissions a step-up should ask for, when narrower than `permissions`. */
  readonly askFor: ReadonlyArray<string> | undefined
}

/**
 * The permissions a request needs, from what the spec lists and the local
 * corrections, in the one order every tool surface uses: `execute`'s
 * `reviewResponse`, the direct tools, and App reads (`src/mcp-apps/api-read.ts`):
 *
 * 1. the spec's `x-api-token-group`;
 * 2. where it lists none, the Spend Policies permissions
 *    (`src/spend-policy-permissions.ts`);
 * 3. where it lists none, D1's export and import permissions
 *    (`src/d1-transfer-permissions.ts`);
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
  return {
    permissions: requestPermissions(
      method,
      path,
      d1QueryPermissions(
        method,
        path,
        listed ?? spendPolicyPermissions(method, path) ?? d1TransferPermissions(method, path)
      )
    ),
    askFor: permissionsToAskFor(method, path)
  }
}
