import { z } from 'zod'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import { env, exports, WorkerEntrypoint } from 'cloudflare:workers'
import type { McpServer } from '@modelcontextprotocol/server'
import { CLOUDFLARE_TYPES } from '../constants'
import { formatterFor, TRUNCATE_ARGUMENT_DESCRIPTION } from '../truncate'
import { fetchWithRetry } from '../utils/fetch-retry'
import { formatError } from '../utils/errors'
import {
  ACCOUNT_DISCOVERY_DESCRIPTION,
  ACCOUNT_DISCOVERY_GUIDANCE,
  autoResolvedAccountId,
  missingAccountMessage,
  unknownAccountHint,
  unknownPathAccountHint
} from '../auth/account-access'
import type { AuthProps } from '../auth/types'
import type { Connection } from '../api-permissions'
import {
  authorize,
  explainRefusal,
  GRAPHQL_PERMISSIONS,
  GRAPHQL_REQUEST,
  isCatalogScope
} from '../api-permissions'
import {
  ERROR_KIND_HEADER,
  MAX_API_ERROR_BYTES,
  MISSING_SCOPE_HEADER,
  REFUSAL_HINT_HEADER,
  reviewResponse
} from '../api-refusals'
import { policyRefusalHint, sameSubscription, subscriptionCreate } from '../policy-guards'
import type { SubscriptionKey } from '../policy-guards'
import { assetUploadAuthorization } from '../asset-upload-token'
import {
  DECLINED_HINT,
  NEEDS_CONFIRMATION_HEADER,
  UNSAFE_TO_CONFIRM,
  answeredSubscription,
  askToConfirm,
  canConfirm,
  reportSubscription,
  reportedSubscription
} from '../charge-confirmation'
import { apiPathOf, apiRequestRow, outcomeOf, recordApiRequest, startApiRun } from '../api-requests'
import type { ApiRun } from '../api-requests'
import type { RequestClient } from '../metrics'
import { toolCallClient } from '../metrics'
import { WWW_AUTHENTICATE_META_KEY } from '../scope-challenge'
import type { ScopeChallenge } from '../scope-challenge'
import {
  apiFailureKind,
  classified,
  isCodeSyntaxError,
  isHttpStatus,
  isToolErrorKind,
  refusalKind
} from '../tool-errors'
import type { ToolErrorKind } from '../tool-errors'
import {
  getWaitBudgetMs,
  FIRST_BACKOFF_MS,
  LONGEST_WAIT_MS,
  MOST_IN_FLIGHT,
  MOST_RETRIES,
  MOST_UNSENT_REQUESTS,
  NOT_SENT_HEADER,
  RATE_LIMIT_HEADER,
  withRateLimitNotice
} from '../rate-limit'

declare class CodeExecutorEntrypoint extends WorkerEntrypoint {
  evaluate(): Promise<Execution>
}

/** What a run's rate limits did to it: requests refused, not sent, and time spent waiting. */
const RateLimitStats = z
  .object({ limited: z.number(), notSent: z.number(), waitedMs: z.number() })
  .optional()

/** What the sandbox reports back. It is untrusted, so it is parsed. */
const Evaluation = z.union([
  z.object({
    ok: z.literal(true),
    result: z.unknown(),
    rateLimits: RateLimitStats,
    needsConfirmation: z.string().optional(),
    replaySafe: z.boolean().optional()
  }),
  z.object({
    ok: z.literal(false),
    rateLimits: RateLimitStats,
    message: z.string(),
    // The OAuth scope GlobalOutbound said the failing request lacked.
    missingScope: z.string().optional(),
    // The subscription GlobalOutbound said the failing request would create, once the user confirms it.
    needsConfirmation: z.string().optional(),
    // The analytics permission a failed GraphQL query lacked, by dataset kind.
    graphqlRefusal: z.enum(['zone', 'account']).optional(),
    // Whether every request the code sent was a read or was refused, so rerunning repeats no change.
    replaySafe: z.boolean(),
    // Why it failed, for metrics only: the failing request's status, the kind
    // GlobalOutbound named (any other string is dropped), whether it was never
    // sent, whether the code read a missing accountId, and whether the run was stopped.
    // Code can throw its own error with any apiStatus: one that isn't an HTTP
    // status is dropped rather than failing the whole result.
    apiStatus: z
      .unknown()
      .optional()
      .transform((status) => (isHttpStatus(status) ? status : undefined)),
    errorKind: z
      .string()
      .optional()
      .transform((kind) => (isToolErrorKind(kind) ? kind : undefined)),
    notSent: z.boolean().optional(),
    needsAccount: z.boolean().optional(),
    stopped: z.boolean().optional()
  })
])

/** The outcome of running the agent's code. */
type Execution = z.infer<typeof Evaluation>

/** Why a run failed, for metrics, from what the sandbox reported about the error its code ended with. */
export function executionErrorKind(
  execution: Extract<Execution, { ok: false }>,
  connection: Connection
): ToolErrorKind {
  if (execution.needsAccount) {
    return 'needs_account'
  }
  if (execution.stopped) {
    return 'run_stopped'
  }
  if (execution.graphqlRefusal) {
    const permissions = GRAPHQL_PERMISSIONS[execution.graphqlRefusal]
    return refusalKind(authorize(connection, GRAPHQL_REQUEST, permissions).kind)
  }
  if (execution.errorKind) {
    return execution.errorKind
  }
  if (execution.notSent) {
    return 'not_sent'
  }
  if (execution.apiStatus !== undefined) {
    return apiFailureKind(execution.apiStatus)
  }
  return 'code_error'
}

type GlobalOutboundProps = {
  apiToken: string
  fetchWithRetryCaller: string
  connection: Connection
  run: ApiRun
  /** The subscription the user confirmed for this run, the one chargeable write it may send. */
  confirmedSubscription?: SubscriptionKey
}

/**
 * Outbound fetch proxy for the `execute` isolate: restricts dynamically-loaded
 * worker code to the configured Cloudflare API base URL and injects the API
 * token from props (so it never enters the user code isolate).
 *
 * Bound as the `GLOBAL_OUTBOUND` worker-loader entrypoint in wrangler.jsonc and
 * passed to `LOADER.get(..).globalOutbound` below. Wrangler resolves the
 * entrypoint from the worker's entry module, so index.ts re-exports this class.
 */
export class GlobalOutbound extends WorkerEntrypoint<Env, GlobalOutboundProps> {
  async fetch(request: Request): Promise<Response> {
    const arrivedAt = Date.now()
    const path = apiPathOf(request.url, this.env.CLOUDFLARE_API_BASE)
    const response = await this.forward(request, path)
    recordApiRequest(this.ctx, this.env.API_REQUESTS, () =>
      apiRequestRow(
        this.ctx.props.run,
        { method: request.method, apiPath: path },
        outcomeOf(response, arrivedAt, Date.now())
      )
    )
    return response
  }

  /** @param path - The request's path below the API base, or `undefined` outside it. */
  private async forward(request: Request, path: string | undefined): Promise<Response> {
    if (path === undefined) {
      // The origin only: the path and query can hold the caller's values.
      const { origin } = new URL(request.url)
      const outside = origin === new URL(this.env.CLOUDFLARE_API_BASE).origin ? 'this path' : origin
      const message = `Not sent: code in execute reaches only the Cloudflare API at ${this.env.CLOUDFLARE_API_BASE}, and ${outside} is outside it.`
      return Response.json(
        { success: false, errors: [{ message }], messages: [], result: null },
        { status: 403, headers: { [NOT_SENT_HEADER]: '1', [ERROR_KIND_HEADER]: 'policy_refused' } }
      )
    }
    const policyHint = await policyRefusalHint(request, this.ctx.props.confirmedSubscription)
    if (policyHint) {
      // A subscription is sent once the user confirms it: name it, so the host can ask.
      const subscription = await subscriptionCreate(request)
      const body = subscription ? await request.clone().text() : ''
      return Response.json(
        { success: false, errors: [{ message: policyHint }], messages: [], result: null },
        {
          status: 403,
          headers: {
            [NOT_SENT_HEADER]: '1',
            [ERROR_KIND_HEADER]: 'policy_refused',
            ...(subscription && {
              [NEEDS_CONFIRMATION_HEADER]: reportSubscription(subscription.accountId, body)
            })
          }
        }
      )
    }
    const { apiToken } = this.ctx.props
    const upload = assetUploadAuthorization(request, path, apiToken)
    if (upload && !upload.token) {
      return new Response(
        'This endpoint requires an upload JWT. Get one from the Pages upload-token or Workers assets-upload-session endpoint, then pass it in headers: { Authorization: "Bearer <upload JWT>" }.',
        { status: 401, headers: { [NOT_SENT_HEADER]: '1', [ERROR_KIND_HEADER]: 'policy_refused' } }
      )
    }

    // Appending Authorization would join two bearers into one unusable value.
    // Rebuild from entries: in workerd, a copy made with new Headers(request.headers)
    // lost every header but Authorization when fetchWithRetry copied it again.
    const headers = new Headers([
      ...[...request.headers].filter(([name]) => name.toLowerCase() !== 'authorization'),
      ['Authorization', `Bearer ${upload?.token ?? apiToken}`]
    ])
    const authedRequest = new Request(request, {
      headers,
      redirect: upload ? 'manual' : request.redirect
    })
    // No 429 is retried here: the sandbox waits out rate limits, where the wait
    // holds back the run's other requests and counts against its wait budget.
    const response = await fetchWithRetry(authedRequest, undefined, {
      caller: this.ctx.props.fetchWithRetryCaller,
      retryRateLimited: false,
      ...(upload && { maxRetries: 0 })
    })
    if (upload && [301, 302, 303, 307, 308].includes(response.status)) {
      const redirectHeaders = new Headers(response.headers)
      redirectHeaders.delete('Location')
      return new Response(response.body, { status: response.status, headers: redirectHeaders })
    }

    // What the response's rate limits ask of the run: the sandbox holds its
    // next requests back for it, and tells the agent about a 429.
    const noticed = await withRateLimitNotice(response, request.method, path)
    if (upload) {
      return noticed
    }

    // Cloudflare's 401/403 bodies don't say why, and some lists come back empty
    // instead of refused. Report both as refusals with an explanation the
    // sandbox puts in the error it throws, so it survives the code catching it.
    return reviewResponse(noticed, this.ctx.props.connection, request.method, path)
  }
}

/**
 * Run sandboxed JavaScript against the Cloudflare API via `cloudflare.request()`.
 *
 * A fresh isolate is created per call: the user code is baked into the module
 * source (dynamic-worker isolates disallow eval, so code cannot be passed into
 * a warm isolate), and the API token is injected via the GlobalOutbound props
 * so it never enters the user code isolate.
 */
async function runExecute(
  code: string,
  accountId: string | undefined,
  apiToken: string,
  unresolvedAccountMessage: string,
  connection: Connection,
  run: ApiRun,
  confirmedSubscription?: SubscriptionKey
): Promise<Execution> {
  const apiBase = env.CLOUDFLARE_API_BASE
  const workerId = `cloudflare-api-${crypto.randomUUID()}`

  // When no account is resolved (a multi-account user who hasn't chosen one),
  // don't bind a usable `accountId`. Account-independent calls (GET /accounts,
  // GET /user) never touch it, but any code that reads it fails fast with a
  // clear message instead of silently producing `/accounts//...` (a 404).
  const accountIdPrelude = accountId
    ? `const accountId = ${JSON.stringify(accountId)};`
    : `Object.defineProperty(globalThis, "accountId", { configurable: true, get() {
        const error = new Error(${JSON.stringify(unresolvedAccountMessage)});
        error.needsAccount = true;
        throw error;
      } });`

  const worker = env.LOADER.get(workerId, () => ({
    compatibilityDate: '2026-01-12',
    globalOutbound: exports.GlobalOutbound({
      props: {
        apiToken,
        fetchWithRetryCaller: 'codemode_execute_tool_call',
        connection,
        run,
        ...(confirmedSubscription && { confirmedSubscription })
      }
    }),
    mainModule: 'worker.js',
    modules: {
      'worker.js': `
import { WorkerEntrypoint } from "cloudflare:workers";

const apiBase = ${JSON.stringify(apiBase)};
${accountIdPrelude}

// Every request the code sends, and the status it got. Replaying the code after a
// step-up is safe only if each one was a read or was refused.
const sentRequests = [];

let refusedSubscription;

// The holds Cloudflare's rate limits ask of this run: requests to wait before
// sending, by the method and path they cover, and until when. The server
// works each one out from a response (src/rate-limit.ts); this only applies
// them. A short hold is waited out, which paces a run that is close to a
// limit, until the run has waited its budget. Under a long one, after a 429,
// the request is answered here with a 429 and never sent: code that loops over hundreds of objects otherwise keeps
// sending, and every request is refused and counted against the limit.
const holds = new Map();
const rateLimitStats = { limited: 0, notSent: 0, waitedMs: 0 };
// When the last wait counted in waitedMs ends. Requests sent together wait out
// the same hold at the same time, which is one wait for the run, not one each.
let waitedUntil = 0;
const apiBasePath = new URL(apiBase).pathname.replace(/\\/$/, "");

// The hold on a request that ends last, if any.
function holdOn(method, path) {
  const now = Date.now();
  let latest;
  for (const [key, hold] of holds) {
    if (hold.until <= now) holds.delete(key);
    else if ((!hold.method || hold.method === method) && (!hold.pattern || hold.pattern.test(path)) &&
      (!latest || hold.until > latest.until)) latest = hold;
  }
  return latest;
}

// Remember the hold a response asks for. A 429 that gives no wait, as a
// product's own limit does, is held for a backoff that doubles with each
// attempt at the request.
function rememberHold(response, attempt) {
  if (response.status === 429) rateLimitStats.limited++;
  const header = response.headers.get(${JSON.stringify(RATE_LIMIT_HEADER)});
  if (!header) return;
  const notice = JSON.parse(decodeURIComponent(header));
  const { method, pattern } = notice;
  const hold = notice.hold ||
    (response.status === 429 ? { waitMs: ${FIRST_BACKOFF_MS} * 2 ** attempt } : undefined);
  if (!hold) return;
  const key = (method || "*") + " " + (pattern || "*");
  const until = Date.now() + hold.waitMs;
  // A response that was in flight must not shorten the hold a 429 set.
  if (holds.has(key) && holds.get(key).until >= until) return;
  holds.set(key, { method, pattern: pattern ? new RegExp(pattern) : undefined, until, limit: hold.limit });
}

// The 429 for a request that was not sent, saying why and how long is left:
// Cloudflare refused an earlier request, or the run is out of time to pace.
function notSent({ limit, until }, outOfTime) {
  const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
  const named = limit ? ' (limit "' + limit + '")' : "";
  const message = outOfTime
    ? "This request was not sent: this code is close to Cloudflare's rate limit" + named +
      " and has already waited " + Math.round(rateLimitStats.waitedMs / 1000) +
      " seconds for it, the most one call waits. Send the remaining requests in another call, in " + seconds + " seconds or later."
    : "This request was not sent: Cloudflare rate limited an earlier request in this code" + named +
      " and asks to wait " + seconds +
      " more seconds. Do not send it again sooner: it will be refused again and count against the limit.";
  return new Response(JSON.stringify({ success: false, errors: [{ message }] }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(seconds), ${JSON.stringify(NOT_SENT_HEADER)}: "1" }
  });
}

// Stops the run: evaluate() returns this error whatever the code is doing.
// The code may still be running in other branches of a Promise.all, so from
// then on no request is sent or answered.
let stopRun;
let runIsStopped = false;
const runStopped = new Promise((resolve, reject) => { stopRun = reject; });
runStopped.catch(() => {});
const neverAnswered = () => new Promise(() => {});

// Answer a held request without sending it. The answer involves no I/O, so
// code that retries in a loop would spin until the Worker runs out of CPU or
// memory. Each answer therefore yields to the event loop, and past the most a
// run may have, the run is stopped and this request never answered.
async function answerUnsent(hold, outOfTime) {
  rateLimitStats.notSent++;
  const response = notSent(hold, outOfTime);
  if (rateLimitStats.notSent > ${MOST_UNSENT_REQUESTS}) {
    const { errors } = await response.json();
    runIsStopped = true;
    stopRun(new Error("This code was stopped: it kept sending requests after Cloudflare's rate limit held them back, and " +
      ${MOST_UNSENT_REQUESTS} + " requests were not sent. " + errors[0].message));
    return neverAnswered();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  return response;
}

// What waiting out a hold would cost the run: whether the hold is too long to
// wait out, and whether the run has no time left for it.
function waitFor(hold) {
  const now = Date.now();
  const waitMs = hold.until - now;
  // The part of this wait the run is not already waiting out for another request.
  const addedMs = Math.max(0, hold.until - Math.max(now, waitedUntil));
  return {
    waitMs,
    addedMs,
    tooLong: waitMs > ${LONGEST_WAIT_MS},
    outOfTime: rateLimitStats.waitedMs + addedMs > ${getWaitBudgetMs()}
  };
}

// At most a few requests wait for Cloudflare's answer at once. A hold only
// stops requests not yet sent, and code that sends hundreds together would
// have them all in flight before the first 429 came back.
let inFlight = 0;
const queued = [];
function takeSlot() {
  if (inFlight < ${MOST_IN_FLIGHT}) {
    inFlight++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queued.push(resolve));
}
// The slot goes straight to the request that has queued longest, if any.
function freeSlot() {
  const next = queued.shift();
  if (next) next();
  else inFlight--;
}

// Every request the code sends goes through here. It waits out the holds on
// the request, sends it, and after a 429 sends it again once the new hold is
// over, a few times. GlobalOutbound retries no 429 itself, so every wait is a
// hold the run's other requests see and its budget counts.
const outboundFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const method = request.method.toUpperCase();
  const path = new URL(request.url).pathname.slice(apiBasePath.length);
  // The GraphQL Analytics API has no mutations, so its POSTs are reads too.
  const read = method === "GET" || method === "HEAD" || /\\/graphql\\/?$/.test(new URL(request.url).pathname);
  let sent;
  for (let attempt = 0; ; attempt++) {
    // Wait out the holds, then wait for a slot. A hold that arrived while the
    // request queued for its slot is waited out too, without the slot.
    for (;;) {
      if (runIsStopped) return neverAnswered();
      for (let hold = holdOn(method, path); hold; hold = holdOn(method, path)) {
        const { waitMs, addedMs, tooLong, outOfTime } = waitFor(hold);
        if (tooLong || outOfTime) return answerUnsent(hold, !tooLong);
        rateLimitStats.waitedMs += addedMs;
        waitedUntil = Math.max(waitedUntil, hold.until);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (runIsStopped) return neverAnswered();
      }
      await takeSlot();
      if (!runIsStopped && !holdOn(method, path)) break;
      freeSlot();
    }
    if (!sent) sentRequests.push(sent = { read, status: undefined });
    const lastAttempt = attempt >= ${MOST_RETRIES};
    let response;
    try {
      // Sending a request uses up its body, so an attempt that may be repeated sends a copy.
      response = await outboundFetch(lastAttempt ? request : request.clone());
    } finally {
      freeSlot();
    }
    sent.status = response.status;
    rememberHold(response, attempt);
    if (response.status !== 429 || lastAttempt || !response.headers.has(${JSON.stringify(RATE_LIMIT_HEADER)})) return response;
    // The code gets the 429 when its hold is one the run will not wait out.
    const hold = holdOn(method, path);
    if (hold) {
      const { tooLong, outOfTime } = waitFor(hold);
      if (tooLong || outOfTime) return response;
    }
    if (response.body) await response.body.cancel();
  }
};

// "Cloudflare API error: GET /zones/x/dns_records returned HTTP 403 (Ray ID 8f...).",
// then the error body as the API sent it, then the server's explanation of a
// 401/403 or a 429. A request this sandbox answered itself is "not sent". The
// body is raw, so nothing the API says is lost, such as an error
// with a code but no message.
function apiError(method, path, response, body) {
  const hint = response.headers.get(${JSON.stringify(REFUSAL_HINT_HEADER)});
  const rateLimit = response.headers.get(${JSON.stringify(RATE_LIMIT_HEADER)});
  const ray = response.headers.get("cf-ray");
  const request = String(method).toUpperCase() + " " + path.split("?")[0];
  const notice = rateLimit ? JSON.parse(decodeURIComponent(rateLimit)) : {};
  const error = new Error([response.headers.has(${JSON.stringify(NOT_SENT_HEADER)})
      ? "Cloudflare API request not sent: " + request + "."
      : "Cloudflare API error: " + request + " returned HTTP " + response.status + (ray ? " (Ray ID " + ray + ")" : "") + ".",
    body, hint ? decodeURIComponent(hint) : "",
    notice.hint || ""].filter(Boolean).join("\\n\\n"));
  const missingScope = response.headers.get(${JSON.stringify(MISSING_SCOPE_HEADER)});
  if (missingScope) error.missingScope = missingScope;
  // Why it failed, for metrics: the status, and the kind GlobalOutbound named.
  // A request this sandbox or GlobalOutbound answered itself has no Cloudflare status.
  error.notSent = response.headers.has(${JSON.stringify(NOT_SENT_HEADER)});
  if (!error.notSent) error.apiStatus = response.status;
  const errorKind = response.headers.get(${JSON.stringify(ERROR_KIND_HEADER)});
  if (errorKind) error.errorKind = errorKind;
  const needsConfirmation = response.headers.get(${JSON.stringify(NEEDS_CONFIRMATION_HEADER)});
  if (needsConfirmation) error.needsConfirmation = refusedSubscription = needsConfirmation;
  return error;
}

// The media type of a Content-Type header, lower-cased, without parameters.
function mediaType(value) {
  return (value || "").split(";", 1)[0].trim().toLowerCase();
}

// application/json or any application/*+json. Not NDJSON or JSON Lines, whose
// bodies are lines of JSON rather than one value.
function isJsonType(type) {
  return /^application\\/(?:[\\w.-]+\\+)?json$/.test(type);
}

// Media types that are always binary, returned as bytes even when they happen
// to be valid UTF-8.
const BINARY_TYPES = /^(?:image|audio|video|font)\\/|^application\\/(?:pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|wasm|vnd\\.tcpdump\\.pcap|vnd\\.google\\.protobuf|x-protobuf)$/;

// A non-JSON response as text when it is valid UTF-8, else as bytes. KV values
// and other application/octet-stream text stay strings; a JPEG never decodes,
// so its bytes are kept instead of being replaced with U+FFFD.
function decodeBody(bytes, type) {
  if (BINARY_TYPES.test(type)) return bytes;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bytes;
  }
}

// Bodies fetch sends as they are.
function isRawBody(body) {
  return typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body) ||
    body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams ||
    body instanceof ReadableStream;
}

// How cloudflare.request() sends a body: its type decides, and nothing else.
// A string, bytes, Blob, FormData, URLSearchParams or stream goes as it is.
// Any other value goes as JSON.
function encodeBody(body) {
  if (body === undefined || body === null) return undefined;
  return isRawBody(body) ? body : JSON.stringify(body);
}

// The Content-Type of a body the code gave none: JSON for a value sent as
// JSON, and for a string, which is nearly always JSON the code stringified
// itself. fetch names the type of a Blob, FormData and URLSearchParams; bytes
// and streams have none.
function defaultContentType(body) {
  if (body === undefined || body === null) return undefined;
  return typeof body === "string" || !isRawBody(body) ? "application/json" : undefined;
}

// The headers cloudflare.request() sends: the ones the code names, without
// those it left undefined. contentType is no longer documented, and is
// honoured as the Content-Type header for code written against older
// descriptions.
function requestHeaders({ headers, contentType, body, rawBody }) {
  const result = new Headers();
  for (const [name, value] of headers instanceof Headers ? headers : Object.entries(headers || {})) {
    if (value !== undefined && value !== null) result.set(name, String(value));
  }
  if (contentType && !result.has("Content-Type")) result.set("Content-Type", contentType);
  // Only fetch knows the boundary it will write a form with.
  if (body instanceof FormData) result.delete("Content-Type");
  // rawBody, also no longer documented, asked for no default type.
  else if (!result.has("Content-Type") && !rawBody) {
    const type = defaultContentType(body);
    if (type) result.set("Content-Type", type);
  }
  return result;
}

// The value the code returns, with bytes as { base64, byteLength } so they
// survive being rendered as JSON. HTTP responses and streams stay in the sandbox.
function encodeBytes(value, seen = new Set()) {
  if (value instanceof Response || value instanceof ReadableStream) {
    throw new Error("Return data from the response, not the Response or stream itself. Use response.json(), response.text(), response.arrayBuffer(), or a stream reader.");
  }
  if (value instanceof ArrayBuffer) value = new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return { base64: btoa(binary), byteLength: bytes.byteLength };
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  let copy;
  for (const key of Object.keys(value)) {
    const encoded = encodeBytes(value[key], seen);
    if (encoded !== value[key]) {
      copy ??= Array.isArray(value) ? [...value] : { ...value };
      copy[key] = encoded;
    }
  }
  return copy ?? value;
}

// Which analytics permission a failed GraphQL query lacked. A zone dataset
// names it ("does not have permission 'com.cloudflare.api.account.zone.analytics.read'
// for zone ..."); an account dataset says only "authorization denied".
function graphqlRefusal(errors) {
  const messages = errors.map((entry) => String(entry?.message || ""));
  if (messages.some((m) => m.includes("'com.cloudflare.api.account.zone.analytics.read'"))) return "zone";
  if (messages.some((m) => /^authorization denied$/i.test(m.trim()) || m.includes("'com.cloudflare.api.account.analytics.read'"))) return "account";
  return undefined;
}

function isGraphqlPath(path) {
  return path.split("?")[0].replace(/\\/+$/, "").endsWith("/graphql");
}

function throwIfGraphqlFailed(data, status, permissionOnly = false) {
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  if (errors.length === 0 || data.data != null) return;
  const refusal = graphqlRefusal(errors);
  if (permissionOnly && !refusal) return;
  const error = new Error("GraphQL error: " + errors.map((entry) => entry?.message).join(", "));
  error.graphqlRefusal = refusal;
  // A refusal comes as a 200; record it as the 403 the host explains it as.
  error.apiStatus = refusal ? 403 : status;
  throw error;
}

async function readErrorText(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const decoder = new TextDecoder();
  let remaining = maxBytes;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining));
        await reader.cancel().catch(() => undefined);
        return { text, truncated: true };
      }
      remaining -= value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function request(options) {
  const { method, path, query, body } = options;
  const url = new URL(apiBase + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }
  const response = await fetch(url.toString(), {
    method,
    headers: requestHeaders(options),
    body: encodeBody(body),
  });
  const type = mediaType(response.headers.get("content-type"));
  const json = isJsonType(type);
  const graphql = isGraphqlPath(path);
  if (!response.ok) {
    const { text, truncated } = await readErrorText(response, json ? ${MAX_API_ERROR_BYTES} : 2048);
    if (!json) throw apiError(method, path, response, text.slice(0, 500));
    if (truncated) throw apiError(method, path, response, "API error body exceeded ${MAX_API_ERROR_BYTES / 1024} KiB. First 500 characters:\\n" + text.slice(0, 500));

    const data = parseJson(text);
    if (data === undefined) throw apiError(method, path, response, text);
    if (graphql && typeof data === "object" && data !== null && "data" in data) {
      throwIfGraphqlFailed(data, response.status);
    }
    throw apiError(method, path, response, JSON.stringify(data, null, 2));
  }

  if (options.as === "response") {
    if (graphql && json && !(Number(response.headers.get("content-length")) > ${MAX_API_ERROR_BYTES})) {
      const { text, truncated } = await readErrorText(response.clone(), ${MAX_API_ERROR_BYTES});
      if (!truncated) {
        try {
          throwIfGraphqlFailed(parseJson(text), response.status, true);
        } catch (error) {
          await response.body?.cancel().catch(() => undefined);
          throw error;
        }
      }
    }
    return response;
  }

  if (!json) return decodeBody(new Uint8Array(await response.arrayBuffer()), type);
  const data = await response.json();
  if (graphql) throwIfGraphqlFailed(data, response.status);
  else if (data?.success === false) throw apiError(method, path, response, JSON.stringify(data, null, 2));
  return data;
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

export default class CodeExecutor extends WorkerEntrypoint {
  async evaluate() {
    const cloudflare = { request };

    try {
      const result = await Promise.race([(${code})(), runStopped]);
      return {
        ok: true,
        result: encodeBytes(result),
        rateLimits: rateLimitStats,
        needsConfirmation: refusedSubscription,
        replaySafe: sentRequests.every(({ read, status }) => read || status === 401 || status === 403)
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        missingScope: typeof err?.missingScope === "string" ? err.missingScope : undefined,
        needsConfirmation: typeof err?.needsConfirmation === "string" ? err.needsConfirmation : undefined,
        graphqlRefusal: err?.graphqlRefusal === "zone" || err?.graphqlRefusal === "account" ? err.graphqlRefusal : undefined,
        replaySafe: sentRequests.every(({ read, status }) => read || status === 401 || status === 403),
        rateLimits: rateLimitStats,
        apiStatus: typeof err?.apiStatus === "number" ? err.apiStatus : undefined,
        errorKind: typeof err?.errorKind === "string" ? err.errorKind : undefined,
        notSent: err?.notSent === true,
        needsAccount: err?.needsAccount === true,
        stopped: runIsStopped
      };
    }
  }
}
      `
    }
  }))

  const entrypoint = worker.getEntrypoint<CodeExecutorEntrypoint>()
  const evaluation = Evaluation.safeParse(await entrypoint.evaluate())
  if (!evaluation.success) {
    throw new Error('The code sandbox returned an unreadable result')
  }
  logRateLimits(evaluation.data.rateLimits)
  return evaluation.data
}

/**
 * One log line for a run its rate limits touched, so their effect can be
 * measured in Workers Logs next to `fetchWithRetry: 429`: `limited` requests
 * Cloudflare refused, `not_sent` ones the hold saved, and the time spent pacing.
 */
function logRateLimits(stats: z.infer<typeof RateLimitStats>): void {
  if (!stats || (!stats.limited && !stats.notSent && !stats.waitedMs)) {
    return
  }
  console.log(
    `execute rate limits: limited=${stats.limited} not_sent=${stats.notSent} waited_ms=${Math.round(stats.waitedMs)}`
  )
}

const UNSAFE_TO_REPLAY =
  'Earlier requests in this program may already have changed resources, so it is not offered for an automatic retry. After the scope is granted, run only the steps that did not complete.'

/**
 * The scope to step up for when the code failed on a request refused for it.
 *
 * The sandbox reports the scope, so it is untrusted: it must be a catalog
 * scope the connection lacks. Code that lies can only ask for a scope it could
 * also get challenged for by calling an endpoint that needs it.
 */
function challengeableScope(
  scope: string | undefined,
  execution: Execution,
  connection: Connection
): string | undefined {
  if (execution.ok || connection.kind !== 'oauth' || !scope) {
    return undefined
  }
  return isCatalogScope(scope) && !connection.scopes.includes(scope) ? scope : undefined
}

/**
 * The account in the path of the refused request a failure names, such as
 * `GET /accounts/<id>/workers/scripts returned HTTP 403`. The sandbox writes
 * the message, so the account is only used to look up a hint.
 */
function refusedAccountId(message: string): string | undefined {
  return /\/accounts\/([0-9a-f]{32})\b[^\n]* returned HTTP 40[13]\b/.exec(message)?.[1]
}

/**
 * Description for the `execute` tool: the Cloudflare type declarations, how
 * `accountId` is resolved, and a multipart Worker-upload example.
 *
 * It describes what the tool does and never addresses the model: no "must",
 * "first", "do not" or "stop", and nothing about confirmation or authorization
 * flows the server enforces anyway. ChatGPT's safety classifier flagged the
 * imperative wording as a suspicious instruction on read-only calls.
 *
 * It is the same for every session. MCP clients cache tool metadata and may
 * serve one user's tool list to another, so nothing here may depend on the
 * token: no account ids or names, and no branching on token shape.
 */
export const EXECUTE_TOOL_DESCRIPTION = `Runs JavaScript against the Cloudflare API, which can read, create, update or delete resources. Endpoints and their parameters come from the 'search' tool; this tool calls them with cloudflare.request().

The code is an async arrow function, and its return value is the result.

Available in the code:
${CLOUDFLARE_TYPES}
// accountId is the account_id tool argument when given, otherwise the session's account when it is authorized for exactly one. Reading it when neither applies throws an error.

account_id selects the account when the session has access to more than one. ${ACCOUNT_DISCOVERY_DESCRIPTION}

An account subscription turns on a product for an account, such as R2: POST /accounts/{account_id}/subscriptions with body { rate_plan: { id } }. Rate plan IDs include r2_paid (R2 Storage) and teams_free (Zero Trust). Plans with a base charge can't be created this way.

A failed request throws an Error with the method, path, HTTP status and Cloudflare's errors. For HTTP 401/403 on a request using the MCP connection, it also names the permission the endpoint needs. Requests are paced near a rate limit. After HTTP 429 the error gives how long Cloudflare asks to wait, and until then requests under the same limit throw without being sent. fetch() reaches only the Cloudflare API. A request to any other URL gets HTTP 403 and is not sent.

Static asset uploads use an upload JWT from the Pages project's GET upload-token or the Worker's POST assets-upload-session endpoint. The Pages asset POSTs (check-missing, upload, upsert-hashes) and the Workers assets/upload POST (multipart FormData with query: { base64: true }) take it in headers: { Authorization: "Bearer <upload JWT>" }. Deployments and Worker versions use the session's authorization, and the Workers upload completion JWT goes in version metadata at assets.jwt.

With as: "response", cloudflare.request() returns the native HTTP Response without buffering the body, for large downloads or reading response.body in chunks. HTTP failures and recognized permission refusals still throw; JSON envelopes with success: false and non-permission GraphQL errors stay on the Response. Returning a Response or ReadableStream throws an error, since only the returned data leaves the sandbox.

Worker script downloads use GET /accounts/{account_id}/workers/scripts/{script_name}/content/v2 with query: { omit: "sourcemaps" } and as: "response". The response is multipart/form-data keyed by module name. For small bundles, a byte-capped TransformStream bounds memory before parsing formData() even without Content-Length:
let bytes = 0;
const bounded = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
  if ((bytes += chunk.byteLength) > 4 * 1024 * 1024) throw new Error("Bundle exceeds 4 MiB; stream its parts instead");
  controller.enqueue(chunk);
} }));
const file = (await new Response(bounded, { headers: response.headers }).formData()).get("worker.js");
For larger bundles, reading response.body in chunks and cancelling the reader after the needed part avoids buffering the full response. Code-only updates use PUT /accounts/{account_id}/workers/scripts/{script_name}/content with the cf-worker-main-module-part header and all named module files in FormData to preserve bindings.

Example: Worker with bindings (a multipart/form-data upload):
async () => {
  const code = \`export default { async fetch(request, env) { return new Response(await env.MY_KV.get('key') || 'none') } };\`;
  const metadata = { main_module: "worker.js", bindings: [{ type: "kv_namespace", name: "MY_KV", namespace_id: "your-kv-id" }] };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
  return cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/my-worker\`, body: form });
}`

const ACCOUNT_ID_PARAM_DESCRIPTION =
  'Cloudflare account ID to run against. Optional when the session is authorized for exactly one account, and for account-independent calls such as GET /accounts.'

// Built once per isolate rather than for every request's server.
const ExecuteInputSchema = withCachedJsonSchema(
  z.object({
    code: z.string().describe('JavaScript async arrow function to execute'),
    account_id: z.string().optional().describe(ACCOUNT_ID_PARAM_DESCRIPTION),
    truncate: z.boolean().optional().describe(TRUNCATE_ARGUMENT_DESCRIPTION)
  })
)

/**
 * Register the `execute` tool: runs sandboxed JavaScript against the Cloudflare
 * API via `cloudflare.request()`.
 *
 * The metadata is identical for every token (see `EXECUTE_TOOL_DESCRIPTION`);
 * only the handler looks at the session. An explicit `account_id` wins,
 * otherwise the account is auto-resolved for account tokens and single-account
 * user tokens. An account token given another account's id is rejected by the
 * Cloudflare API, the same as any other account it can't access.
 *
 * The result is capped unless the call's `truncate` argument, or the
 * connection's `truncateByDefault` when it is omitted, is `false`.
 */
export function registerExecuteTool(
  server: McpServer,
  props: AuthProps,
  truncateByDefault: boolean,
  connection: Connection,
  scopeChallenge: ScopeChallenge,
  requestClient: RequestClient
): void {
  const apiToken = props.accessToken

  server.registerTool(
    'execute',
    {
      title: 'Cloudflare API Code Executor',
      description: EXECUTE_TOOL_DESCRIPTION,
      inputSchema: ExecuteInputSchema,
      annotations: {
        title: 'Cloudflare API Code Executor',
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true
      }
    },
    async ({ code, account_id, truncate }, ctx) => {
      try {
        // A retry carries the user's answer about the subscription the code creates.
        const answered = answeredSubscription(ctx)
        if (answered?.confirmation === 'declined') {
          return formatError(DECLINED_HINT, 'declined')
        }
        const confirmed = answered?.confirmation === 'confirmed' ? answered.subscription : undefined

        // Undefined accountId lets account-independent requests such as
        // GET /accounts run before the caller has selected an account; any
        // code that reads `accountId` then fails fast with a clear message.
        const effectiveAccountId = account_id || autoResolvedAccountId(props)

        const execution = await runExecute(
          code,
          effectiveAccountId,
          apiToken,
          missingAccountMessage(props, ACCOUNT_DISCOVERY_GUIDANCE),
          connection,
          await startApiRun('execute', toolCallClient(requestClient, ctx), props),
          confirmed
        )
        const caughtSubscription =
          execution.ok && canConfirm(ctx)
            ? await reportedSubscription(execution.needsConfirmation)
            : undefined
        if (
          caughtSubscription &&
          execution.replaySafe &&
          !sameSubscription(caughtSubscription, confirmed)
        ) {
          return await askToConfirm(caughtSubscription)
        }
        if (execution.ok) {
          const text = formatterFor(truncate, truncateByDefault)(execution.result)
          return { content: [{ type: 'text', text }] }
        }

        const kind = executionErrorKind(execution, connection)
        const failure = formatError(execution.message, kind, execution.apiStatus)
        const pathAccount = account_id ? undefined : refusedAccountId(execution.message)
        const hint = account_id
          ? unknownAccountHint(props, account_id)
          : pathAccount
            ? unknownPathAccountHint(props, pathAccount)
            : ''
        if (hint) {
          failure.content[0].text += `\n\n${hint}`
        }
        // Creating a subscription spends money: ask the user, then rerun with their answer.
        const subscription = canConfirm(ctx)
          ? await reportedSubscription(execution.needsConfirmation)
          : undefined
        if (subscription && !sameSubscription(subscription, confirmed)) {
          if (execution.replaySafe) {
            return await askToConfirm(subscription)
          }
          failure.content[0].text += `\n\n${UNSAFE_TO_CONFIRM}`
          return failure
        }
        const graphql = execution.graphqlRefusal
          ? authorize(connection, GRAPHQL_REQUEST, GRAPHQL_PERMISSIONS[execution.graphqlRefusal])
          : undefined
        if (graphql) {
          failure.content[0].text += `\n\n${explainRefusal(403, graphql)}`
        }
        const scope = challengeableScope(
          execution.missingScope ?? (graphql?.kind === 'missing' ? graphql.scope : undefined),
          execution,
          connection
        )
        if (!scope) {
          return failure
        }
        if (!execution.replaySafe) {
          failure.content[0].text += `\n\n${UNSAFE_TO_REPLAY}`
          return failure
        }
        const challenge = scopeChallenge.require(scope)
        if (!challenge) {
          return failure
        }
        return classified(
          { ...failure, _meta: { [WWW_AUTHENTICATE_META_KEY]: [challenge] } },
          kind,
          execution.apiStatus
        )
      } catch (error) {
        // Code that doesn't parse fails here, before the sandbox can catch it.
        const kind = isCodeSyntaxError(error) ? 'code_error' : 'internal'
        const failure = formatError(error, kind)
        const hint = account_id ? unknownAccountHint(props, account_id) : ''
        if (hint) {
          failure.content[0].text += `\n\n${hint}`
        }
        return failure
      }
    }
  )
}
