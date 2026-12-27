# MCP Events for Cloudflare Notifications

The authenticated `/mcp` endpoint implements webhook delivery from the
[MCP Events extension](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx)
(`io.modelcontextprotocol/events`): `events/list`, `events/subscribe` and
`events/unsubscribe`. It declares the extension under
`capabilities.extensions["io.modelcontextprotocol/events"]` with
`{ listChanged: false }`, and also as a top-level `events` capability, which is
where ChatGPT, built on the earlier
[draft](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md),
looks for it. Poll and push
(`events/poll`, `events/stream`) are not offered.

Each type in the account's Notifications catalog
(`available_alerts?destination_type=generic`) is a webhook event named
`cloudflare.alert.<alert type>`, for example:

- `cloudflare.alert.workers_observability_real_time_issue` — new or recurring Workers issues.
- `cloudflare.alert.tunnel_update_event` — Tunnel creation and deletion.
- `cloudflare.alert.tunnel_health_event` — Tunnel connection status changes.
- `cloudflare.alert.health_check_status_notification` — a health check changed status.

A type other than Workers issues, which take `AlertArguments`, is also left out when
its `filters_schema` is missing or uses JSON Schema that
`compilePolicyFilters` (`src/events/filters.ts`) can't turn into subscribe arguments.
`WITHHELD_ALERT_TYPES` in `src/events/ans-bridge.ts` holds back ANS's test types,
types ANS says aren't production ready, and monitors (threshold and anomaly alerts
such as `http_alert_origin_error`), whose filters configure the monitor rather than
select events. In production on 17 December 2026 that left 55 of the catalog's 71
types. The names follow ANS's alert types; they will be renamed when Switchboard's
event types replace them.

`events/list` describes event types and argument/payload schemas, not previous
notifications. Each payload schema is this server's own for the alert type when
it has one, since deliveries are checked against it. A type without one takes the
ANS catalog's `payload_schema`, or the generic alert schema when the catalog has
no usable one; its deliveries are checked only against the generic schema, so
they match the catalog's only as long as ANS does.

Discovery reads the catalogs of a page of 20 accounts, five at a time, and lists
each type the page offers once. It moves on to the next page (`nextCursor`) only
while a page offers nothing, so a type is never listed twice; a connection with
more than 20 accounts sees the first page's types. An account whose catalog read fails
(a 5xx, a 429 or a timeout) is skipped, with an `mcp_events_list_partial` warning, as long
as another account on the page offers a type; otherwise the listing fails. Only Workers issues require
access to Vega issue automations. If that check fails, the account's other event
types stay available. Subscribe checks the specified account again.

## Subscription mapping

| MCP concept                                       | Existing Cloudflare resource    |
| ------------------------------------------------- | ------------------------------- |
| Subscription                                      | ANS notification policy         |
| Callback destination                              | ANS generic webhook destination |
| Worker and trigger settings (Workers issues only) | Vega issue automation           |
| Filters (every other type)                        | ANS policy filters              |
| Delivery attempts and retries                     | ANS webhook delivery            |

The MCP Worker is stateless. Resources have a deterministic `MCP Events sub_…` name
derived from the server, principal, event, arguments and callback URL. Refresh reuses
them. Unsubscribe disables the policy first, then deletes the subscription record
and removes the automation (if any), destination and policy. Retry a failed subscribe to
resume partial provisioning, or unsubscribe to remove it. No Durable Object, queue or new binding is used; the only
state outside ANS is a short-lived subscription record (no secrets) in the existing
`OAUTH_KV`.

ANS's generic webhook format differs from MCP Events, so its destination targets
`/events/ans/{subscriptionId}` on this server. This route checks ANS's ingress
credential, translates the notification, signs it and awaits acceptance:

```text
Vega or another producer → ANS policy/destination → MCP callback adapter → subscriber
```

### Metadata and credentials

This server stores no token and no signing secret. KV holds hashes only, as
`workers-oauth-provider` does for OAuth tokens.

| Where                                     | What it holds                                                                                                                                                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ANS destination secret                    | The callback URL, the client's `whsec_` signing secret and when it was sealed, sealed with AES-GCM. ANS holds it (write-only through its API) and presents it in `cf-webhook-auth` on every call |
| `OAUTH_KV` `mcp-events:subscription:<id>` | Plain JSON: account, policy ID, alert type, current destination ID and when it was sealed, SHA-256 of the signing secret, expiry. No secret; expires with the subscription |
| ANS policy description                    | Encrypted metadata: owner, event, arguments, callback URL, SHA-256 of the signing secret, destination ID, expiry                                                             |

The callback opens the presented secret (which is also the ingress check: it is
authenticated and bound to the subscription) and reads the body. ANS's check message
is answered there, without reading KV. For an alert it reads the KV record, checks
the expiry and that the secret's hash matches the record, then signs and forwards.
Recovering a signing secret needs both `MCP_COOKIE_ENCRYPTION_KEY` and ANS's store.

ANS can't change a destination's URL, type or secret after it is created. A refresh
with the same signing secret only rewrites the KV record. A new signing secret gets a
new destination; the policy is pointed at it and the old destination is deleted. A destination
older than the record's is acknowledged without forwarding; one newer than the
record's means the record hasn't caught up, and ANS is asked to retry. Because the previous secret is
not kept, deliveries are signed with the current secret only (no dual-signing).

No user credential is stored and delivery makes no Cloudflare API call. Access is
checked on subscribe and on every refresh, with the caller's live credentials.
Subscribe writes the KV record, and unsubscribe deletes it, only once Cloudflare
accepts their change to the policy, so a credential that can read the policy but
not manage it can neither extend nor end delivery. A subscriber who loses access
stops receiving events when the subscription expires (at most an hour).

Credentials are never placed in URLs or returned to MCP clients. Sealed values use
a purpose-specific key derived from `MCP_COOKIE_ENCRYPTION_KEY`, bound to
`MCP_RESOURCE` and the subscription.

Rotating the encryption key or changing the public
resource URL requires recreating subscriptions. Do not manually edit managed
resource names or policy descriptions.

Subscriptions default to 30 minutes and expire before the authenticating MCP token.
`ttlMs` is clamped to between one minute and one hour, never rejected; `ttlMs: null`
receives the one-hour maximum. `cursor` and `maxAgeMs` are accepted and ignored. Clients refresh
before `refreshBefore`. Callback verification
is cached in the policy for five minutes for the same owner, URL and key.

Expiry stops delivery without a scheduler. The expired policy, destination and
automation stay in ANS until the owner next calls `events/subscribe` or
`events/unsubscribe` for that account. Then the server removes, in the background and with
the caller's own credentials, that principal's subscriptions in the account that
expired at least 15 minutes ago: oldest first, at most 10 per call, the rest on the next
call. Each isolate sweeps an account at most once every 30 minutes for the same
principal, so frequent refreshes don't list the account's policies each time, and a
sweep lists the automations and destinations once for all its removals. It skips a
policy it cannot decrypt or that belongs to another principal, and it re-reads each
policy right before removal, so a refresh from another isolate wins. The policy is
deleted last, after its automation and destinations, so a removal cut short is
finished by the next sweep. A failed removal is logged (`mcp_events_sweep`, counts
only) and does not fail the call.
Resources of an owner who never calls again remain. If permissions are revoked, refresh
fails and delivery stops at expiry; an account administrator may need to remove the managed
resources. `terminated` and `gap` control envelopes are not sent (ChatGPT does not support them).

ANS creation does not expose atomic create-if-absent. Sequential retries reuse
resources; overlapping calls within an isolate are serialized. Duplicate managed
names created concurrently by different isolates produce a conflict on subsequent
requests. Remove duplicates using ANS/Vega APIs before retrying. Globally atomic
creation requires backend idempotency support.

## Arguments and permissions

### Workers issues

Provide `account_id`, optional Worker `service`, and at most one trigger. The default is `afterOccurrences: 1`.

- `afterOccurrences`: positive occurrence count; use `1` for new issues.
- `afterInactivitySeconds`: recurrence after 3,600–31,536,000 inactive seconds.

These are Vega settings, not ANS policy filters. Issue automations must be enabled
for the account. Credentials must allow reading and managing notification
policies/destinations and Workers Observability issue automations: OAuth scopes
`notifications.write` and `workers-observability.write`. The consent page defaults
to Minimal, which has neither.

When Cloudflare refuses a subscribe or unsubscribe request for a scope an OAuth
connection lacks, the server asks the client to step up, as the tools do. One
`insufficient_scope` challenge names every scope the method needs that the
connection lacks (both, on a Minimal connection), plus the baseline scopes and the
ones it holds, so the user is asked once. Which scopes those are comes from the
endpoints' permissions in the pinned spec (`EVENTS_METHOD_NEEDS` in
`src/events/step-up.ts`). The client re-authorizes and retries, which is safe:
subscribe reuses what the first attempt created and unsubscribe is idempotent. A
connection that already holds a scope the refused endpoint accepts is not
challenged, and nor is a direct credential. `events/list` skips an account it may
not read, so it never challenges.

ChatGPT supplies its callback URL and signing secret when the user asks it to
monitor an event. The server verifies the signed callback challenge before creating
resources. Refresh and unsubscribe use the original identity and arguments.

### Other Notifications events

Every type except Workers issues takes `account_id` and, when the catalog lists
filters for it, `arguments.filters`. Tunnel is the example. For
`tunnel_update_event`, pass only `account_id`. For `tunnel_health_event`,
you can restrict notifications by `tunnel_id`, `new_status`, or both. Put each
filter inside `arguments.filters`. Use Tunnel UUIDs and the status strings
`TUNNEL_STATUS_TYPE_DOWN`, `TUNNEL_STATUS_TYPE_DEGRADED` or
`TUNNEL_STATUS_TYPE_HEALTHY`. Omit `filters` for all health changes.

```json
{
  "name": "cloudflare.alert.tunnel_health_event",
  "arguments": {
    "account_id": "<account ID>",
    "filters": {
      "tunnel_id": ["<tunnel UUID>"],
      "new_status": ["TUNNEL_STATUS_TYPE_DOWN"]
    }
  }
}
```

The server checks keys, required fields, array bounds and enums against the
account's ANS `filters_schema`. When the catalog gives only a string array,
`events/list` describes the Tunnel UUIDs and status names in the input schema.
Each filter must be a nonempty array of
nonblank strings. The server sorts each array, drops repeats and lower-cases
UUIDs before it checks bounds, so the same set of values is one subscription.
When all filters are optional, `filters: {}` and omitting `filters` identify the
same subscription. An event with no filter fields doesn't accept `filters`.
ANS checks resource IDs and status values; when it rejects the policy, subscribe
answers `-32602` with Cloudflare's error messages. If ANS rejects policy creation
with HTTP 400, the server tries to remove just the webhook it created for that
attempt. After a timeout or a server error, the policy might already use the
webhook, so the server leaves it for a retry. If the server can't validate the
schema, it omits the event rather than drop a filter.

- **Discovery:** a type is offered only if the requested account's live ANS catalog
  lists it. A type missing from the catalog is hidden, and subscribe or refresh returns
  NotFound (`kind: event`); existing leases expire. These types stay listed when Vega
  is inaccessible.
- **Permissions:** only `notifications.write`. No Workers Observability scope or issue
  automation is needed.
- **Lifecycle:** the subscription is a disabled ANS policy and destination with no
  automation, enabled once the callback record is saved after the authorized create.
  Refresh keeps the policy-write gate. Unsubscribe and the sweep use the stored
  identity, never current catalog eligibility, and a denied Workers automation list
  doesn't block their cleanup. The disable PUT leaves `filters` out, so filters
  Cloudflare accepted once and refuses later can't stop the cleanup; a subscribe that
  reuses the policy sends them again. A first
  delivery that beats the record to KV is retried by ANS (`record_pending`).
- **Delivery:** ANS's payload schemas don't require `account_id`, so a delivery
  without one is accepted; one that names another account is refused. The policy
  and alert type must always match the subscription.

## Errors

| Code                                     | ChatGPT  | When                                                                                                                             |
| ---------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `-32602` InvalidParams                   | `-32602` | Invalid arguments, callback URL or `whsec_` secret, or a Cloudflare API HTTP 400                                                 |
| `-32023` NotFound (`data.kind: "event"`) | `-32011` | Unknown event, or not available on the account                                                                                   |
| `-32024` Forbidden                       | `-32012` | Missing Cloudflare permissions, another account, or another principal's subscription                                             |
| `-32027` CallbackEndpointError           | `-32015` | Verification failed; `data.reason` is `challenge_failed`, `timeout`, `connection_refused`, `tls_error`, `http_4xx` or `http_5xx` |
| `-32603`                                 | `-32603` | Cloudflare API failure; retry, partial resources are reused                                                                      |

A Forbidden for a missing scope is a step-up challenge. A client that steps up on
HTTP gets the `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`
instead of the error. ChatGPT and Codex (`scopeChallenge: 'tool'` in
`src/clients.ts`) get the error, with the challenge in
`data["mcp/www_authenticate"]`, an array as in a tool result's `_meta`.

The codes are the extension's. ChatGPT implements the earlier draft, which used
`-32011` to `-32015`, so a token issued to a ChatGPT connector gets those
(`eventErrorCodes` in `src/clients.ts`). The client is identified only when a
call fails.

`events/unsubscribe` is idempotent and returns `{}` when nothing matches, as ChatGPT
expects; `delivery.mode` is optional there.

## Delivery behavior

Real-time issue alerts come from the Workers Observability issue store, which sends
them to ANS's edge delivery Worker. Each ANS request makes at most one outbound attempt.
A `2xx` is acknowledged. As the extension requires, `410` and `413` are non-retryable for
that delivery only: ANS gets a `204` and the subscription stays active. Every other
outcome (network failures, timeouts, redirects, other `4xx` and `5xx`) returns `503` so
ANS retries. ANS tries a delivery up to 10 times while it gets a `408`, `425`, `429`,
`5xx`, network failure or timeout, waiting between 15 seconds and 10 minutes between
attempts, and gives up after two hours at most. It treats
every other `3xx` and `4xx` as final, including the `400`, `401`, `403`, `404`, `405`
and `413` this server answers. Expired, disabled, removed or unauthorized subscriptions
are acknowledged without forwarding.

The subscriber's fetch must finish within four seconds of ANS's request arriving, below
ANS's five-second timeout.
There is no background delivery or second retry scheduler. Event IDs are built from
ANS's `event_id` and the subscription ID. ANS gives every alert its own `event_id`, so
an alert's START and END get different event IDs, even though they share
`alert_correlation_id`. The same `event_id` always gives the same event ID and body,
with a fresh signature. ANS sets `event_id` once per alert and keeps it when it retries
a delivery, so a retry reaches the subscriber with the same event ID. The issue store sends
alerts without an `event_id`, so ANS gives each send a new one. When a send fails on
the issue store's side after ANS has already accepted the alert, the issue store sends it
again, and a subscriber may see the same issue twice under different event IDs.
An alert without an `event_id` can't be given an event ID, and a retry
won't add one, so it is acknowledged with a `204` and dropped, and its shape (key
names and value types, no values) is logged as `mcp_events_alert_dropped`.

Callbacks require HTTPS on port 443, a public hostname, and no credentials or fragment.
Verification and delivery use Workers' public Internet fetch path with
`global_fetch_strictly_public`; no private-network binding is used. Workerd's default
Internet network restricts connections to public addresses. Redirects are handled
manually and never followed. Preserve those restrictions in other runtimes.
Payloads are limited to 256 KiB. Events have no replay support (`cursor: null`).
Callback acceptance acknowledges receipt, not completion of an investigation.

Workers KV caches a read, a missing record included, for a minute or more where it was
read, so the record the callback reads can lag behind a subscribe or a refresh. The
callback asks ANS to retry (`record_pending`, `503`) when the record may only be behind:

- No record while the destination is under five minutes old (`RECORD_CATCH_UP_MS` in
  `src/events/callback.ts`): a new subscription whose record isn't visible there yet.
  Neither `events/subscribe` nor the check message reads a new subscription's record
  before it is written, so this is rare. An alert ANS accepted before an unsubscribe
  that came within five minutes of the destination is retried too, until then.
- A destination sealed after the record's: a new signing secret the record hasn't caught
  up with. The policy points at the new destination before the record holds the new
  secret's hash, so an alert in that gap is retried as well.

Some alerts are acknowledged with a `204` and never reach the subscriber, and ANS doesn't
retry them:

- For up to a minute after a refresh close to expiry, an alert can still be `expired`
  where the old record is cached. Refresh at least a minute before `refreshBefore`.
- A retry of an alert ANS accepted before a new signing secret is `stale_destination`,
  since a retry keeps the old destination's secret.
- A subscription lasts at most an hour, and ANS retries for up to two. A retry that
  arrives after expiry is `expired`, or `no_subscription` once the record is gone a
  minute later.

## Observability

Two Analytics Engine events in the `mcp-metrics-*` dataset (`blob1 = 'cloudflare-api'`)
say what happens to MCP Events. Their column layout is in `src/metrics.ts`.

- `mcp_events_call`: one per `events/list`, `events/subscribe` and `events/unsubscribe`.
  It names the method, the client (as `tool_call` does), the event and, for a failure,
  its kind (`not_found`, `invalid_params`, `forbidden`, `callback_endpoint`, `api_error`, `internal`),
  the callback failure reason, the JSON-RPC code and the Cloudflare API status.
  Params the SDK rejects before the method runs are not recorded.
- `mcp_events_callback`: one per request ANS makes to `/events/ans/{id}`. `blob4` is the
  outcome, `blob5` its detail, `double1` the status this server answered ANS with,
  `double2` the subscriber's status and `double3` the milliseconds its fetch took.
  Each callback also writes one `mcp_events_callback` log line with the same fields.

Before ANS creates a webhook destination, it POSTs one check message to the URL with the
new destination's secret, and refuses the create unless it gets a 2xx. A check message
for a live subscription, such as a refresh that recreates a destination deleted outside
MCP Events, is `destination_check`.

| Outcome              | Status to ANS | When                                                                                                                                                                                                                                    |
| -------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `method_not_allowed` | 405           | The request is not a POST.                                                                                                                                                                                                              |
| `unknown_path`       | 404           | The path is not `/events/ans/sub_<64 hex>`.                                                                                                                                                                                             |
| `unauthorized`       | 401           | The `cf-webhook-auth` header does not open the destination secret.                                                                                                                                                                      |
| `no_subscription`    | 204           | No record, and the destination is five minutes old or more: the subscription ended.                                                                                                                                                     |
| `record_pending`     | 503           | The record may be behind: none while the destination is under five minutes old, or one naming a destination sealed before this one.                                                                                                     |
| `expired`            | 204           | The record has expired.                                                                                                                                                                                                                 |
| `stale_destination`  | 204           | The destination's signing secret is not the record's, and the destination is older than the record's.                                                                                                                                   |
| `destination_check`  | 204           | ANS's check message: a JSON object without `policy_id` or `alert_type`. ANS delivers alerts only through a policy and names it and the alert type in every one, so no alert matches, whatever other keys ANS adds to the check message. |
| `invalid_payload`    | 400           | The body is not JSON, fails the payload schema, or has a bad `ts`.                                                                                                                                                                      |
| `too_large`          | 413           | The inbound body or the outgoing event is over 256 KiB.                                                                                                                                                                                 |
| `mismatch`           | 403           | The alert's account, policy or alert type differs from the subscription's. `blob5` names the field: `account_id`, `policy_id` or `alert_type`.                                                                                          |
| `missing_event_id`   | 204           | The alert has no `event_id` (missing, empty or `null`) and is dropped. Rows with status 503 are older and mean it had no `alert_correlation_id`.                                                                                        |
| `delivered`          | 204           | The subscriber answered 2xx.                                                                                                                                                                                                            |
| `dropped`            | 204           | The subscriber answered 410 or 413.                                                                                                                                                                                                     |
| `subscriber_error`   | 503           | The subscriber answered any other status, redirects included.                                                                                                                                                                           |
| `unreachable`        | 503           | The fetch threw. `blob5` is `timeout`, `connection_refused` or `tls_error`, or `other` when the throw isn't a network failure, such as a callback URL that no longer parses.                                                            |

Event IDs were built from `alert_correlation_id` before they were built from `event_id`,
so an alert ANS was still retrying after a `503` when that change deployed may reach a
subscriber once more under a new event ID.

Delivery outcomes over the last day:

```sql
SELECT blob4 AS outcome, double1 AS status, SUM(_sample_interval) AS n
FROM 'mcp-metrics-production'
WHERE blob1 = 'cloudflare-api'
  AND index1 = 'mcp_events_callback'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY outcome, status
```

A healthy deployment is mostly `delivered`, with a `destination_check` for each new
destination. A few `record_pending` follow subscribes and new signing secrets; many mean
KV takes longer than five minutes to catch up. `no_subscription` comes from subscriptions that
expired without an unsubscribe: their ANS policy stays enabled and keeps calling. Any
`mismatch`, `unauthorized`, `unreachable` or `missing_event_id` needs a look: ANS sends an
`event_id` with every alert.

## Local end-to-end tests

```sh
npm ci
npm run test:events
```

The suite runs the real Worker, authentication, MCP transport, API mapping,
encryption and callback route under workerd. Only external Cloudflare APIs and the
subscriber HTTP endpoint are simulated with MSW. It covers discovery, ANS's creation
probe, provisioning, signatures, retry responses, refresh, expiry, revocation,
partial provisioning and unsubscribe. A Node test runs the live script's cleanup
command against simulated Cloudflare APIs. No credentials or deployment are required.

## Check catalog and filter compatibility

Save the JSON response from
`GET /accounts/{account_id}/alerting/v3/available_alerts?destination_type=generic`
outside the repository. Pass the full response or its `result` to:

```sh
npm run --silent report:events-catalog < /path/to/catalog.json
```

This offline check uses the same filter compiler as subscription creation. It
distinguishes no filters from optional, required, missing and unsupported filter
schemas. Each row lists the accepted and required keys when known. It flags
`zones`, differences from the legacy `filter_options` keys, and whether the
catalog payload schema passes the server's checks. Malformed entries count
separately. No filter values or payload examples appear in the report.

`offered` only means the type isn't in `WITHHELD_ALERT_TYPES`. A schema alone
doesn't establish that a producer is enabled, that it needs no extra setup, or
that this account can subscribe. Workers issues use their own trigger arguments
rather than ANS filters.

If you have a matching ANS registry snapshot, compare it with the catalog:

```sh
npm run --silent report:events-catalog -- --registry /path/to/registry < /path/to/catalog.json
```

The optional directory contains YAML files with `producers[].alerts[]` definitions.
The report matches each catalog entry by type and counts it once, in this order:
missing definition, internal only, not production ready, no webhook handler,
monitor review, or general review. A missing production flag counts as not ready.
Neither review category proves a policy will produce an alert. Check what starts
the producer, whether another product must configure it and what filter values
the API accepts. The server never loads the registry. `offeredMonitors` lists
monitors that are still offered; add them to `WITHHELD_ALERT_TYPES`.

## Live tests

`npm run events:live` drives a deployed server, ANS and a subscriber end to end. It
creates real ANS policies and webhooks in the account, so use a test account. Set:

- `MCP_URL`: the server's `/mcp` URL. Use a PR's preview (add the `preview` label;
  every push removes it) or a local Worker behind a tunnel (below). ANS calls the
  server back at its `MCP_RESOURCE`, so the server must be public.
- `CLOUDFLARE_API_TOKEN`: the bearer the client signs in with. Previews have no OAuth,
  so use an API token. The script also reads ANS, fires policy tests and cleans up
  with it. Give it only Notifications Edit and Account Settings Read, so a pass shows
  the server needs nothing more for a type without its own scope.
- `CLOUDFLARE_ACCOUNT_ID`: the account to subscribe in.

Commands:

| Command   | What it does                                                                                                                                                                                                                                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`    | Prints `server/discover`'s events capability and every event `events/list` offers                                                                                                                                                                                                                                             |
| `run`     | For each `--types` entry: subscribe, a signed verification, a policy test delivered and checked against the event's `payloadSchema`, a refresh with the same key, a refresh with a new key (new webhook, verified again, an event after the KV wait), unsubscribe, and nothing left in ANS. Exits 1 on the first failed check |
| `watch`   | Subscribes to one type, prints each delivery with its signature and schema checks, refreshes before `refreshBefore`, and unsubscribes on Ctrl-C                                                                                                                                                                               |
| `cleanup` | With `--subscription <id>`, deletes only the policies and webhooks named `MCP Events <id>` and verifies their removal                                                                                                                                                                                                         |

`--types` takes ANS type names (`tunnel_health_event`, without `cloudflare.alert.`).
`--arguments '{...}'` adds subscription arguments, such as `{"service":"my-worker"}`
for Workers issues; `--filters '{...}'` is shorthand for its `filters`. `account_id` is
always `CLOUDFLARE_ACCOUNT_ID`. Use the same type and arguments for every call to one
subscription: they decide its ID.

The subscriber is a receiver in the script that echoes the verification challenge and
answers events only when they are signed with the subscription's key within the last
five minutes. It listens on `127.0.0.1:8788` (`--port`) and is reached through a
`cloudflared` quick tunnel it starts, or through `RECEIVER_URL` if you already forward
a public HTTPS URL to that port. `--receiver remote` uses a receiver elsewhere instead,
one that keeps deliveries, returns them for `GET ?subscription=<id>` and answers
events with `?status=<code>`: `RECEIVER_URL`, else `/events/test-receiver` on
`MCP_URL`'s origin.

What the policy test can't show:

- **Filters.** ANS policy tests bypass filters and send sample data, so the test alert
  can name another tunnel. Check filtering with real events in `watch`: for a health
  subscription filtered to one test tunnel, compare a matching status change with the
  same change on another tunnel. Only the first should arrive. ANS drops a repeat of an
  alert within a minute, so space changes at least a minute apart. Run an unfiltered
  `watch` alongside as a witness that the second change happened.
- **Real alerts.** Cause them outside the script, so its token stays minimal: stop and
  start a test tunnel's `cloudflared` connector for Tunnel health (Down arrives at
  once, Healthy and Degraded 15 to 45 seconds later), and create a tunnel or deploy a
  Pages project from the dashboard or with `cloudflared` and Wrangler signed in as you.
- **Retries.** `watch --status 503` answers every event with a `503`. ANS retries it
  with the same event ID, which `watch` prints as a retry. Ctrl-C unsubscribes.

ANS allows one policy test a minute per policy (`run` waits) and refuses a disabled
policy. After a new signing key, `run` waits 65 seconds before the next test, so the
test alert isn't held for ANS's retry while KV catches up (see Delivery behavior).

If a run is interrupted, use the command printed at subscribe time:
`npm run events:live -- cleanup --subscription <id>`. Check the ID belongs to
your test first. This removes the matching ANS policies and webhooks directly,
even after a preview redeploy rotates `MCP_COOKIE_ENCRYPTION_KEY`. It doesn't
remove Workers issue automations or KV records. Prefer normal unsubscribe while
the preview is running. Cleanup exits nonzero if a delete is refused or resources
remain. You can repeat it if the resources are already gone.

### A local Worker as the server

1. Configure the usual `.dev.vars`, including a persistent random
   `MCP_COOKIE_ENCRYPTION_KEY` of at least 32 characters. The local Worker calls the
   production API; to test with a staging token, also set
   `CLOUDFLARE_API_BASE=https://api.staging.cloudflare.com/client/v4`.
2. Expose port 2529 with HTTPS: `cloudflared tunnel --url http://localhost:2529`.
   Set `MCP_RESOURCE=https://<worker-tunnel>/mcp` in `.dev.vars`, then start the Worker
   with the tunnel as its host:
   `npm run dev -- --host <worker-tunnel-host> --upstream-protocol https`.
   Without `--host`, the Worker sees requests as `http://localhost:2529`, which doesn't
   match `MCP_RESOURCE`, so its `401` challenges leave out `resource_metadata` and OAuth
   clients such as ChatGPT can't find the authorization server. The `/mcp` Host check
   allows `MCP_RESOURCE`'s hostname when it is HTTPS, so the tunnel needs no code change.
   Keep that URL stable while subscribed.
3. Set `MCP_URL=https://<worker-tunnel>/mcp` and run `npm run events:live` as above.

To use ChatGPT as the client, connect the HTTPS `/mcp` endpoint through your plugin and
ask it to monitor issues. ChatGPT supplies its own callback and key.

Protocol: https://developers.openai.com/plugins/build/mcp-events

Runtime network policy:
https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp
