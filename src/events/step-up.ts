import { acceptedPermissions, authorize, findOperation } from '../api-permissions'
import type { Connection } from '../api-permissions'
import { refusalFor } from '../api-refusals'
import { endpointPermissions } from '../endpoint-permissions'
import { getPermissionPaths } from '../isolate-cache'
import type { EventsMethod } from '../metrics'
import type { ScopeChallenge } from '../scope-challenge'
import { AUTOMATIONS, POLICIES, WEBHOOKS } from './api'
import { PAGES_DEPLOYMENTS_TEMPLATE } from './pages-poll'
import { ISSUES } from './poll'
import type { RefusedRequest } from './api'

const ACCOUNT = '/accounts/{account_id}'
const AVAILABLE_ALERTS = `${ACCOUNT}/alerting/v3/available_alerts`
const POLICY = `${ACCOUNT}${POLICIES}/{policy_id}`
const WEBHOOK = `${ACCOUNT}${WEBHOOKS}/{webhook_id}`
const AUTOMATION = `${ACCOUNT}${AUTOMATIONS}/{automationId}`

interface MethodNeeds {
  /**
   * The permissions to ask for, of the several each endpoint accepts: the
   * narrowest, not Account Settings, which ANS also accepts.
   */
  readonly askFor: ReadonlyArray<string>
  /** Every request the method may send, as method and path template. */
  readonly requests: ReadonlyArray<readonly [method: string, template: string]>
  /**
   * Each request belongs to a different product, and a call sends only one of
   * them: a refusal asks for that request's scope alone.
   */
  readonly independent?: true
}

const READ = ['Notifications Read', 'Workers Observability Read']
const WRITE = ['Notifications Write', 'Workers Observability Write']

export const EVENTS_METHOD_NEEDS: Readonly<Record<EventsMethod, MethodNeeds>> = {
  'events/list': {
    askFor: READ,
    requests: [
      ['GET', AVAILABLE_ALERTS],
      ['GET', `${ACCOUNT}${AUTOMATIONS}`]
    ]
  },
  'events/poll': {
    askFor: ['Workers Observability Read', 'Pages Metadata Read'],
    requests: [
      ['GET', `${ACCOUNT}${ISSUES}`],
      ['GET', `${ACCOUNT}${PAGES_DEPLOYMENTS_TEMPLATE}`]
    ],
    independent: true
  },
  'events/subscribe': {
    askFor: WRITE,
    requests: [
      ['GET', AVAILABLE_ALERTS],
      ['GET', `${ACCOUNT}${AUTOMATIONS}`],
      ['POST', `${ACCOUNT}${AUTOMATIONS}`],
      ['PUT', AUTOMATION],
      ['GET', `${ACCOUNT}${POLICIES}`],
      ['POST', `${ACCOUNT}${POLICIES}`],
      ['GET', POLICY],
      ['PUT', POLICY],
      ['GET', `${ACCOUNT}${WEBHOOKS}`],
      ['POST', `${ACCOUNT}${WEBHOOKS}`],
      ['DELETE', WEBHOOK]
    ]
  },
  'events/unsubscribe': {
    askFor: WRITE,
    requests: [
      ['GET', `${ACCOUNT}${AUTOMATIONS}`],
      ['DELETE', AUTOMATION],
      ['GET', `${ACCOUNT}${POLICIES}`],
      ['GET', POLICY],
      ['PUT', POLICY],
      ['DELETE', POLICY],
      ['GET', `${ACCOUNT}${WEBHOOKS}`],
      ['DELETE', WEBHOOK]
    ]
  }
}

function decide(
  connection: Connection,
  method: string,
  path: string,
  askFor: ReadonlyArray<string>
) {
  const match = findOperation(getPermissionPaths(), method, path)
  const { permissions } = endpointPermissions(method, path, acceptedPermissions(match?.operation))
  const authorization = authorize(
    connection,
    { method, path, template: match?.template, askFor },
    permissions
  )
  return { authorization, permissions }
}

/**
 * Ask the client to step up when Cloudflare refused an events method's request
 * for a scope the OAuth connection lacks.
 *
 * The challenge names the refused request's scope and every other scope the
 * method needs that the connection lacks, so subscribing asks the user once
 * rather than once per product. A connection holding a scope the refused
 * request accepts is never challenged, nor a direct credential.
 *
 * Retrying is safe: a subscribe reuses what an earlier attempt created, and
 * unsubscribing is idempotent.
 *
 * @param method - The events method.
 * @param status - Cloudflare's status, 401 or 403.
 * @param refused - The request Cloudflare refused.
 * @param connection - The credential that made it.
 * @param scopeChallenge - Where the request's challenge is recorded.
 * @returns The `WWW-Authenticate` value, or `undefined` when there is nothing to ask for.
 */
export function eventsStepUp(
  method: EventsMethod,
  status: number,
  refused: RefusedRequest,
  connection: Connection,
  scopeChallenge: ScopeChallenge
): string | undefined {
  const { askFor, requests, independent } = EVENTS_METHOD_NEEDS[method]
  const { authorization, permissions } = decide(connection, refused.method, refused.path, askFor)
  const scope = refusalFor(status, refused.body, refused.method, authorization, permissions)?.scope
  if (!scope) {
    return undefined
  }
  if (independent) {
    return scopeChallenge.require(scope)
  }
  const others = requests.flatMap(([verb, template]) => {
    const other = decide(connection, verb, template, askFor).authorization
    return other.kind === 'missing' && other.scope && other.scope !== scope ? [other.scope] : []
  })
  return scopeChallenge.require(scope, ...new Set(others))
}
