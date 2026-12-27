# MCP Events for Workers issues and Pages deployments

The authenticated `/mcp` endpoint implements polling and webhook delivery from the
[MCP Events extension](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx)
(`io.modelcontextprotocol/events`): `events/list`, `events/poll`, `events/subscribe` and
`events/unsubscribe`. It declares the extension under
`capabilities.extensions["io.modelcontextprotocol/events"]` with
`{ listChanged: false }`, and also as a top-level `events` capability, which is
where ChatGPT, built on the earlier
[draft](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md),
looks for it. Push (`events/stream`) is not offered. The server offers three events:

| Event | Delivery | Source |
| --- | --- | --- |
| `cloudflare.alert.workers_observability_real_time_issue` | webhook | ANS policy and Vega issue automation |
| `cloudflare.workers.issue_created` | poll | Workers Observability issues list, read-only (see [Polling for new Workers issues](#polling-for-new-workers-issues)) |
| `cloudflare.pages.deployment` | poll | One Pages project's deployments list, read-only (see [Polling Pages deployments](#polling-pages-deployments)) |

`events/list` describes event types and argument/payload schemas, not previous
notifications. Discovery checks ANS eligibility and Vega issue automation access
for the webhook event. User-account discovery is paginated with `nextCursor`. The
first page also lists the poll events after any webhook events,
regardless of the credential’s permissions. Each poll checks access.

## Webhook subscription mapping

| MCP concept | Existing Cloudflare resource |
| --- | --- |
| Subscription | ANS notification policy |
| Callback destination | ANS generic webhook destination |
| Worker and trigger settings | Vega issue automation |
| Delivery attempts and retries | ANS webhook delivery |

The MCP Worker is stateless. Resources have a deterministic `MCP Events sub_…` name
derived from the server, principal, event, arguments and callback URL. Refresh reuses
them. Unsubscribe disables the policy first, then deletes the subscription record
and removes the automation, policy and destination. Retry a failed subscribe to
resume partial provisioning, or unsubscribe to remove it. No Durable Object, queue or new binding is used; the only
state outside ANS is a short-lived subscription record (no secrets) in the existing
`OAUTH_KV`.

ANS's generic webhook format differs from MCP Events, so its destination targets
`/events/ans/{subscriptionId}` on this server. This route checks ANS's ingress
credential, translates the notification, signs it and awaits acceptance:

```text
Vega → ANS policy/destination → MCP callback adapter → subscriber
```

### Metadata and credentials

This server stores no token and no signing secret. KV holds hashes only, as
`workers-oauth-provider` does for OAuth tokens.

| Where | What it holds |
| --- | --- |
| ANS destination secret | The callback URL and the client's `whsec_` signing secret, sealed with AES-GCM. ANS holds it (write-only through its API) and presents it in `cf-webhook-auth` on every call |
| `OAUTH_KV` `mcp-events:subscription:<id>` | Plain JSON: account, policy ID, alert type, current destination ID, SHA-256 of the signing secret, expiry. No secret; expires with the subscription |
| ANS policy description | Encrypted metadata: owner, event, arguments, callback URL, SHA-256 of the signing secret, destination ID, expiry |

The callback opens the presented secret (which is also the ingress check: it is
authenticated and bound to the subscription), reads the KV record, checks the
expiry and that the secret's hash matches the record, then signs and forwards.
Recovering a signing secret needs both `MCP_COOKIE_ENCRYPTION_KEY` and ANS's store.

ANS can't change a destination's URL, type or secret after it is created. A refresh
with the same signing secret only rewrites the KV record. A new signing secret gets a
new destination; the policy is pointed at it and the old destination is deleted. A destination
whose secret no longer matches the record is acknowledged without forwarding,
which also covers ANS's probe of a new destination. Because the previous secret is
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

Provide `account_id`, optional Worker `service`, and exactly one trigger:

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

## Polling for new Workers issues

In [Claude Code](https://code.claude.com/docs/en/mcp), add the HTTP server directly
rather than through a claude.ai connector. Start an eligible interactive session with
Claude Code's Code Mode off:

```sh
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 claude
```

Ask: “Subscribe to `cloudflare.workers.issue_created` for the Worker `checkout` in
my account. Tell me when a new issue appears. Don't change anything.” Approve the
subscription when prompted. Omit the Worker to watch the account. The subscription
ends when you stop it in `/tasks`, clear the session or exit Claude Code.

`events/poll` with `cloudflare.workers.issue_created` reads
`GET /accounts/{account_id}/workers/observability/issues?order=desc&orderBy=created&perPage=100&page=N`,
with `&service=` when `arguments.service` is given (Vega matches it exactly). It
creates nothing, needs no `events/subscribe`, and stores nothing: the cursor carries
the position. Arguments are `account_id` (as for the webhook event) and an optional
Worker `service`; there are no trigger options. Each event is a new issue, of any
status, as `{ id, service, title, created }`, with `created` (Vega's immutable
creation time, Unix milliseconds) as an ISO timestamp. `firstObserved` can move earlier as logs arrive, so the cursor uses `created`. The event ID is `<account_id>:<issue id>`.
The source is the current list, not an event log. An issue merged into a group before
the poll can disappear from that list. Groups themselves do not trigger events.

- **Bootstrap.** A `null` or absent cursor reads page 1 once, to check the credential
  may read issues, and returns no events and a cursor past every issue created up to
  the poll's millisecond. `maxAgeMs` is ignored, as the extension says.
- **Resume.** The cursor holds the last position returned, `(created, id)`, the
  order Vega lists issues in reversed. The poll reads pages newest first until it
  reaches an issue at or before that position, or `now - maxAgeMs` when that is
  later, and returns what is newer, oldest first, at most `maxEvents` (default and
  maximum 100), with `hasMore` when more are waiting and the cursor at the last one
  returned. An issue already seen on an earlier page, pushed down by new issues, is
  skipped.
- **Closed milliseconds only.** Only issues created before the poll's millisecond are
  returned, so an issue Vega writes later into the same millisecond is not passed
  over. A newer issue is left for the next poll and doesn't set `hasMore`.
- **Gaps.** `truncated: true` when `maxAgeMs` skipped an issue newer than the cursor,
  or when five pages (500 issues) don't reach it, in which case the newest 500 are
  returned. With `maxAgeMs` the cursor moves up to the floor even when nothing is
  returned, without saying `truncated` unless an issue was skipped.
- **Cursor.** Opaque, versioned, at most 4,096 characters, and bound to the account
  and Worker it was minted for. It carries no authority: every poll uses the caller's
  credentials and the account checks the other methods use. Malformed cursors and
  cursors for other arguments return `-32602`.
- `nextPollMs` is 60,000.

`events/poll` of a webhook event answers Unsupported (`data: { feature:
"deliveryMode", value: "poll" }`), and `events/subscribe` or `events/unsubscribe` of
the poll event answers it with `value: "webhook"`. A poll needs Workers Observability
Read: a Minimal OAuth connection refused by Cloudflare is asked for
`workers-observability.read` alone (`EVENTS_METHOD_NEEDS["events/poll"]`). Cloudflare
also refuses with 403 when Workers Observability is off for the account.

## Polling Pages deployments

To watch production failures for one project, send `events/poll` with these params:

```json
{
  "name": "cloudflare.pages.deployment",
  "arguments": {
    "account_id": "<account_id>",
    "project_name": "blog",
    "environment": "production",
    "event": "failed"
  },
  "cursor": null
}
```

Keep the arguments the same and pass back the returned cursor. The first poll skips
history but remembers unfinished deployments. Poll again immediately if `hasMore`
is true, otherwise after `nextPollMs` (60 seconds). No webhook subscription is needed.

- `environment` is `production` or `preview`; omit it for both. Omit `event` for all
  three changes: `started` at creation, `failed` on failure of any stage, and
  `succeeded` only on success of the final deploy stage. Skipped deployments
  produce no events. Cancellation is not a failure.
- Each occurrence carries only `{ id, project_name, environment, event }` in
  `data`. The event ID combines account, project, deployment ID and event kind.
  A finish uses the stage end time (UTC if no zone), falling back to creation
  if absent. Each batch is ordered by time, deployment ID, then start before
  finish. A finish discovered later can predate a previous batch.
- Each poll reads the [Pages deployments list](https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/list/)
  with Pages Metadata Read (`pages.metadata_read`), not Notifications or Workers
  access. It reads up to two pages of 25, newest by creation. The cursor holds
  the creation position and unfinished deployment IDs, so an older deployment
  can finish after newer ones. A poll returns up to `maxEvents` matches (default
  and maximum 100). On resume, creations in the current millisecond wait for
  the next poll.
- `truncated` signals that `maxAgeMs` skipped a match, the 50 newest deployments
  did not reach the cursor, or a watched deployment disappeared. This list
  is a snapshot, not a log: a deployment first visible behind the cursor,
  deleted between polls or displaced during pagination can be missed without
  a signal. A malformed page fails the poll; retry with the same cursor.

## Errors

| Code | ChatGPT | When |
| --- | --- | --- |
| `-32602` InvalidParams | `-32602` | Arguments, callback URL, `whsec_` secret or poll cursor are invalid |
| `-32023` NotFound (`data.kind: "event"`) | `-32011` | Unknown event, or not available on the account |
| `-32024` Forbidden | `-32012` | Missing Cloudflare permissions, another account, or another principal's subscription |
| `-32026` Unsupported | `-32014` | The event doesn't offer the delivery mode asked for |
| `-32027` CallbackEndpointError | `-32015` | Verification failed; `data.reason` is `challenge_failed`, `timeout`, `connection_refused`, `tls_error`, `http_4xx` or `http_5xx` |
| `-32603` | `-32603` | Cloudflare API failure; retry, partial resources are reused |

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
Payloads are limited to 256 KiB. Webhook events have no replay support (`cursor: null`).
Callback acceptance acknowledges receipt, not completion of an investigation.

Some alerts are acknowledged with a `204` and never reach the subscriber, and ANS doesn't
retry them:

- Workers KV caches a read, a missing record included, for up to a minute where it was
  read. `events/subscribe` and ANS's check message both read the record before
  `events/subscribe` writes it, so for up to a minute after a subscription starts, or
  after it changes its signing secret, an alert handled in the same location can be
  `no_subscription` or `stale_destination`. Likewise, for up to a minute after a refresh
  close to expiry, an alert can still be `expired`.
- When a refresh changes the signing secret, the policy points at the new destination
  before the record holds the new secret's hash. An alert in that gap is
  `stale_destination`, and so is a retry of an alert ANS accepted before the change,
  since a retry keeps the old destination's secret.
- A subscription lasts at most an hour, and ANS retries for up to two. A retry that
  arrives after expiry is `expired`, or `no_subscription` once the record is gone a
  minute later.

## Observability

Two Analytics Engine events in the `mcp-metrics-*` dataset (`blob1 = 'cloudflare-api'`)
say what happens to MCP Events. Their column layout is in `src/metrics.ts`.

- `mcp_events_call`: one per `events/list`, `events/poll`, `events/subscribe` and
  `events/unsubscribe`. It names the method, the client (as `tool_call` does), the
  event (for a poll, only the poll events this server defines, never a name the client
  made up) and, for a failure, its kind (`not_found`, `invalid_params`, `unsupported`,
  `forbidden`, `callback_endpoint`, `api_error`, `internal`),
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

| Outcome | Status to ANS | When |
| --- | --- | --- |
| `method_not_allowed` | 405 | The request is not a POST. |
| `unknown_path` | 404 | The path is not `/events/ans/sub_<64 hex>`. |
| `unauthorized` | 401 | The `cf-webhook-auth` header does not open the destination secret. |
| `no_subscription` | 204 | No record: ANS probing a new destination, or the subscription ended. |
| `expired` | 204 | The record has expired. |
| `stale_destination` | 204 | The destination's signing secret is not the record's. |
| `destination_check` | 204 | ANS's check message: a JSON object without `policy_id` or `alert_type`. ANS delivers alerts only through a policy and names it and the alert type in every one, so no alert matches, whatever other keys ANS adds to the check message. |
| `invalid_payload` | 400 | The body is not JSON, fails the payload schema, or has a bad `ts`. |
| `too_large` | 413 | The inbound body or the outgoing event is over 256 KiB. |
| `mismatch` | 403 | The alert's account, policy or alert type differs from the subscription's. `blob5` names the field: `account_id`, `policy_id` or `alert_type`. |
| `missing_event_id` | 204 | The alert has no `event_id` (missing, empty or `null`) and is dropped. Rows with status 503 are older and mean it had no `alert_correlation_id`. |
| `delivered` | 204 | The subscriber answered 2xx. |
| `dropped` | 204 | The subscriber answered 410 or 413. |
| `subscriber_error` | 503 | The subscriber answered any other status, redirects included. |
| `unreachable` | 503 | The fetch threw. `blob5` is `timeout`, `connection_refused` or `tls_error`, or `other` when the throw isn't a network failure, such as a callback URL that no longer parses. |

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

A healthy deployment is mostly `delivered`. `destination_check`, `stale_destination` and
`no_subscription` also come from ANS's creation probes. `no_subscription` also comes from subscriptions that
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
partial provisioning and unsubscribe. No credentials or deployment are required.

## Live test with a local Worker

This creates real resources in your selected account. Keep the original identity
and arguments for cleanup.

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
3. Generate a key with
   `export MCP_EVENT_SIGNING_SECRET="whsec_$(openssl rand -base64 32)"`.
   Run `npm run events:receiver` in that environment. Expose port 8788 through another
   HTTPS tunnel; set `MCP_EVENT_CALLBACK_URL=https://<receiver-tunnel>/events`.
4. In the client terminal set `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
   `MCP_EVENT_CALLBACK_URL`, the same `MCP_EVENT_SIGNING_SECRET`, and optionally
   `MCP_EVENT_WORKER`. Set `MCP_URL=https://<worker-tunnel>/mcp`, the URL ANS and
   ChatGPT use.
5. Run `node scripts/mcp-events-client.mjs list`, then
   `node scripts/mcp-events-client.mjs subscribe`. The receiver prints
   `Callback verified`; the client returns the subscription ID and expiry.
6. Trigger a new issue in the selected Worker, or send ANS's test alert to the
   subscription's policy, which is named `MCP Events <subscription id>`:
   `POST /accounts/{account_id}/alerting/v3/policies/{policy_id}/test` with the body
   `{}`. ANS refuses an empty body (error `15000`) and allows one test per minute per
   policy. The receiver verifies the signature and prints the event. To exercise ANS
   retries, restart the receiver with `MCP_EVENT_RESPONSE_STATUS=503`, trigger an alert,
   then restart with its default status. ANS redelivers with the same event ID.
7. Run `node scripts/mcp-events-client.mjs unsubscribe` with the same account,
   Worker, callback URL and identity. Confirm removal in ANS. Unsubscribe even if
   an earlier provisioning request failed.

To use ChatGPT instead of the receiver, connect the HTTPS `/mcp` endpoint through
your plugin and ask it to monitor issues. ChatGPT supplies its own callback and key.

Protocol: https://developers.openai.com/plugins/build/mcp-events

Runtime network policy:
https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp
