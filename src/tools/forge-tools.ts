import { z } from 'zod'
import { env, waitUntil } from 'cloudflare:workers'
import { PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server'
import type {
  McpServer,
  CallToolResult,
  InputRequiredResult,
  ServerContext,
  StandardSchemaWithJSON,
  Tool
} from '@modelcontextprotocol/server'
import type { FormatToolResult } from '../truncate'
import { fetchWithRetry } from '../utils/fetch-retry'
import { rateLimitHint } from '../rate-limit'
import { getForgeToolList } from '../isolate-cache'
import {
  autoResolvedAccountId,
  missingAccountMessage,
  unknownAccountHint
} from '../auth/account-access'
import { recordToolCall, toolCallClient } from '../metrics'
import type { RequestClient } from '../metrics'
import { apiRequestRow, outcomeOf, recordApiRequest, startApiRun } from '../api-requests'
import type { ApiRequestOutcome, ApiRun } from '../api-requests'
import { checkResponse } from '../response-validation'
import { DOCS_TOOL, runDocsTool } from './docs-search'
import { WHOAMI_TOOL, WhoamiInputSchema, runWhoamiTool } from './whoami'
import { SUBMIT_FEEDBACK_TOOL, feedbackTools, runSubmitFeedbackTool } from './submit-feedback'
import {
  MCP_APP_GENERATED_TOOLS,
  appToolAnswers,
  appToolCallRefusal,
  MCP_APP_TEXT_TOOLS,
  MCP_APP_TOOLS,
  mcpAppNamed
} from '../mcp-apps/registry'
import { APP_TOOL_CALL_REFUSED, toolSignal } from '../mcp-apps/define'
import type { AppContext, AppToolCallCheck, ReadPost } from '../mcp-apps/define'
import { ApiReadError, MAX_READ_BYTES, apiReader } from '../mcp-apps/api-read'
import { stringifyResponse } from '../truncate'
import type { AuthProps } from '../auth/types'
import { acceptedPermissions } from '../api-permissions'
import type { Connection } from '../api-permissions'
import { apiCallResult } from './api-call-result'
import { endpointPermissions } from '../endpoint-permissions'
import { NOT_SENT_META, notSentError, toolError } from './tool-error'
import { taggedLike } from '../tool-errors'
import { binaryContent, bodyValue, bufferedWithin, readResponse } from './response-body'
import { resendsAfterNetworkError } from './network-retry'
import type { ScopeChallenge } from '../scope-challenge'
import type { CallPlan } from '../forge-tools/plan'
import { takesUploadToken } from '../forge-tools/cloudflare'
import { WORKERS_ASSET_UPLOAD_TOOL, usableUploadToken } from '../asset-upload-token'
import { FORGE_ACCOUNT_DISCOVERY_GUIDANCE, PERMISSIONS_EXTENSION } from '../forge-tools/policy'
import { policyRefusalHint, subscriptionCreate } from '../policy-guards'
import { DECLINED_HINT, askToConfirm, canConfirm, confirmationOf } from '../charge-confirmation'

/** The generated tools an App's view writes with, which are never resent after a network error. */
const APP_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(
  MCP_APP_GENERATED_TOOLS.map((tool) => tool.name)
)

/**
 * The tools this Worker serves itself in direct mode, listed before the
 * generated ones: `docs`, `whoami`, `submit_feedback` when it is configured,
 * and the MCP Apps, linked to their views only for a client that declared MCP
 * Apps. Both `tools/list` paths (the SDK's and `cachedToolListResponse`) send
 * this list.
 */
export function localDirectTools({ mcpApps = false }: { mcpApps?: boolean } = {}): Array<Tool> {
  return [
    DOCS_TOOL,
    WHOAMI_TOOL,
    ...feedbackTools(),
    ...(mcpApps ? MCP_APP_TOOLS : MCP_APP_TEXT_TOOLS)
  ]
}

/** The forge tools service, which holds the generated tools (`src/forge-tools/worker.ts`). */
function forgeTools() {
  return env.FORGE_TOOLS
}

/**
 * Serve the direct tools forge generates from the pinned `openapi.json`
 * (`?codemode=false`), alongside `docs` and `whoami`.
 *
 * The generated tools live in the forge tools service, a Worker of their own,
 * so that isolates serving Code Mode never compile them. `tools/list` asks it
 * for the tools; `tools/call` asks it for the request a call makes, then sends
 * that request with the session's token, which never leaves this Worker. A
 * refused call is explained, and asks for a step-up when a missing OAuth scope
 * would let it through, as the other direct tools do. A call that creates an
 * account subscription asks the user to confirm it first, when the client can
 * ask (`src/charge-confirmation.ts`).
 *
 * With `outputSchema` (`&experimentalOutputSchema=true`), a 2026-07-28 request
 * lists each tool with its generated output schema, and a successful call
 * returns the part of the response body the output schema describes as
 * `structuredContent`, never truncated: the envelope's `result`, or the whole
 * body when the schema declares `result`, as a paginated list's does.
 */
export function registerForgeTools(
  server: McpServer,
  props: AuthProps,
  formatResult: FormatToolResult,
  connection: Connection,
  scopeChallenge: ScopeChallenge,
  {
    outputSchema = false,
    client,
    mcpApps = false
  }: { outputSchema?: boolean; client?: RequestClient; mcpApps?: boolean } = {}
): void {
  server.server.setRequestHandler('tools/list', async (_request, ctx) => ({
    tools: [
      ...localDirectTools({ mcpApps }),
      ...(await getForgeToolList({ outputSchema: outputSchema && isModern(ctx) }))
    ]
  }))

  server.server.setRequestHandler('tools/call', async (request, ctx) => {
    const name = request.params.name
    const args = request.params.arguments ?? {}
    const callClient = client && toolCallClient(client, ctx)
    let result: CallToolResult | InputRequiredResult
    const app = mcpAppNamed(name)

    try {
      if (name === DOCS_TOOL.name) {
        const parsed = z.object({ query: z.string() }).safeParse(args)
        result = parsed.success
          ? await runDocsTool(parsed.data.query)
          : toolError(
              `Invalid arguments for tool ${name}: ${parsed.error.message}`,
              'invalid_arguments'
            )
      } else if (name === WHOAMI_TOOL.name) {
        const parsed = WhoamiInputSchema.safeParse(args)
        result = parsed.success
          ? runWhoamiTool(props)
          : toolError(
              `Invalid arguments for tool ${name}: ${parsed.error.message}`,
              'invalid_arguments'
            )
      } else if (name === SUBMIT_FEEDBACK_TOOL.name && feedbackTools().length > 0) {
        result = await runSubmitFeedbackTool(args, 'direct', props)
      } else if (app) {
        result = await app.call(
          args,
          { props, connection, scopeChallenge, view: mcpApps, formatResult },
          ctx
        )
      } else {
        result = await callGeneratedTool(name, args, props, formatResult, ctx, {
          connection,
          scopeChallenge,
          structured: outputSchema && isModern(ctx),
          run: callClient && (await startApiRun('direct', callClient, props))
        })
      }
    } catch (error) {
      result = toolError(error instanceof Error ? error.message : String(error), 'internal')
    }

    recordToolCall(props, name, result, callClient)
    return result
  })
}

/** A tool call's arguments as the client sent them; the forge tools service checks them against the tool's schema. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The generated tool's input schema owns these arguments.
type ToolArguments = Record<string, unknown>

const UPLOAD_ARGUMENT = WORKERS_ASSET_UPLOAD_TOOL.argument

const UNUSABLE_UPLOAD_TOKEN =
  'upload_token is not an unexpired upload JWT, so nothing was sent. Get a fresh one from workers_assets_upload_createSession (`result.jwt`).'

/**
 * Call one generated tool: the forge tools service plans the request from
 * `args`, checked against the tool's input schema, and this Worker sends it
 * with the session's token. The direct tools call every generated tool this
 * way, and Code Mode the few an MCP App's view calls (`appTools`).
 */
export async function callGeneratedTool(
  name: string,
  args: ToolArguments,
  props: AuthProps,
  formatResult: FormatToolResult,
  ctx: ServerContext,
  options: {
    connection: Connection
    scopeChallenge: ScopeChallenge
    structured: boolean
    run: ApiRun | undefined
    maxBytes?: number
    bodyAsStructuredContent?: boolean
    answers?: ReadonlyArray<ReadPost>
  }
): Promise<CallToolResult | InputRequiredResult> {
  const sessionAccountId = autoResolvedAccountId(props)
  // The upload JWT is only ever a bearer: the forge tools service plans the call without it.
  const { [UPLOAD_ARGUMENT]: given, ...planned } = args
  const plan = await forgeTools().plan(name, planned, {
    baseUrl: env.CLOUDFLARE_API_BASE,
    ...(sessionAccountId && { sessionAccountId })
  })
  const takesToken = plan.kind === 'request' && takesUploadToken(plan)
  if (given !== undefined && plan.kind === 'request' && !takesToken) {
    return notSentError(
      `Input validation error: Invalid arguments for tool ${name}: ${UPLOAD_ARGUMENT} is only an argument of the Workers asset upload.`,
      'invalid_arguments'
    )
  }
  // Without an upload token the call is sent as any other, with the session's token.
  const uploadToken =
    takesToken && typeof given === 'string'
      ? usableUploadToken(given, props.accessToken)
      : undefined
  if (takesToken && given !== undefined && !uploadToken) {
    return notSentError(UNUSABLE_UPLOAD_TOKEN, 'policy_refused')
  }
  return callForgeTool(name, plan, props, formatResult, ctx, { ...options, uploadToken })
}

/**
 * Register, on a Code Mode server, the generated tools MCP Apps' views call
 * (`appTools` in `defineMcpApp`), app-only so the model never sees them.
 * Each is served as the direct tools serve it: planned and checked against
 * its input schema by the forge tools service, sent with the session's token,
 * with the same refusal explanations and step-up, and never truncated, since
 * the view reads the result. Before that, the Apps that write with the tool
 * decide whether to serve the call ({@link appToolCallRefusal}), with the
 * session's read-only reader; a read that fails refuses it.
 */
export function registerAppGeneratedTools(
  server: McpServer,
  context: AppContext,
  tools: ReadonlyArray<Tool> = MCP_APP_GENERATED_TOOLS,
  refusal: (
    name: string,
    args: ToolArguments,
    check: AppToolCallCheck
  ) => Promise<string | undefined> = appToolCallRefusal,
  answers: (name: string) => ReadonlyArray<ReadPost> = appToolAnswers
): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        ...(tool.title !== undefined && { title: tool.title }),
        ...(tool.description !== undefined && { description: tool.description }),
        ...(tool.annotations && { annotations: { ...tool.annotations } }),
        ...(tool._meta && { _meta: tool._meta }),
        inputSchema: listedAs(tool.inputSchema)
      },
      async (args: ToolArguments, ctx: ServerContext) => {
        // Listed for the App only, which hides the tool but doesn't limit it: only what an App's view writes.
        const reader = apiReader(context, toolSignal(ctx), 'app_tool_call_check')
        let refused: string | undefined
        try {
          refused = await refusal(tool.name, args, { reader })
        } catch (error) {
          // A read the check needed failed: its explained error, with the step-up. The write was never sent.
          if (error instanceof ApiReadError) {
            return taggedLike(
              { ...error.result, _meta: { ...error.result._meta, [NOT_SENT_META]: true } },
              error.result
            )
          }
          const why = error instanceof Error ? error.message : String(error)
          return notSentError(
            `${APP_TOOL_CALL_REFUSED(tool.name)} Checking this call failed: ${why}`,
            'internal'
          )
        }
        return refused === undefined
          ? callGeneratedTool(tool.name, args, context.props, stringifyResponse, ctx, {
              connection: context.connection,
              scopeChallenge: context.scopeChallenge,
              structured: false,
              run: undefined,
              // The App's view reads through these too (D1 Studio's Run): capped like the App's own reads.
              maxBytes: MAX_READ_BYTES,
              // A view gets the body as structuredContent too: ChatGPT hands a view's tools/call its
              // structuredContent, not the text the model reads.
              bodyAsStructuredContent: true,
              // D1's SQL error (a 400) is the view's answer, not a tool error (C-21): see answeredBody.
              answers: answers(tool.name)
            })
          : notSentError(refused, 'policy_refused')
      }
    )
  }
}

/**
 * A generated tool's JSON Schema as the SDK takes an input schema: listed as
 * it is, and accepting every value, since the forge tools service checks the
 * arguments when it plans the call, as it does for the direct tools.
 */
function listedAs(schema: Tool['inputSchema']): StandardSchemaWithJSON<ToolArguments> {
  return {
    '~standard': {
      version: 1,
      vendor: 'cloudflare-mcp',
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Accepted as sent; the forge tools service checks the arguments when it plans the call.
      validate: (value) => ({ value: value as ToolArguments }),
      jsonSchema: { input: () => schema, output: () => schema }
    }
  }
}

async function callForgeTool(
  name: string,
  plan: CallPlan,
  props: AuthProps,
  formatResult: FormatToolResult,
  ctx: ServerContext,
  {
    connection,
    scopeChallenge,
    structured,
    run,
    maxBytes,
    bodyAsStructuredContent,
    answers,
    uploadToken
  }: {
    connection: Connection
    scopeChallenge: ScopeChallenge
    structured: boolean
    run: ApiRun | undefined
    /** The most of the response read; past it the call is an error. An App's own tools cap it (MAX_READ_BYTES). */
    maxBytes?: number
    /**
     * For an App's view: a JSON object body also as `structuredContent`, on success as the body and on an
     * error as `{ status, body }`, so the view never depends on the text, which a host may not pass on.
     */
    bodyAsStructuredContent?: boolean
    /** For an App's view: the POSTs whose listed error statuses are the product's answer ({@link answeredBody}). */
    answers?: ReadonlyArray<ReadPost>
    /** The upload JWT a Workers asset upload is sent with, in place of the session's token. */
    uploadToken?: string
  }
): Promise<CallToolResult | InputRequiredResult> {
  switch (plan.kind) {
    case 'unknown':
      return toolError(`Tool ${name} not found`, 'unknown_tool')
    case 'invalid':
      return notSentError(plan.message, 'invalid_arguments')
    case 'needs_account':
      return notSentError(
        missingAccountMessage(props, FORGE_ACCOUNT_DISCOVERY_GUIDANCE, plan.argument),
        'needs_account'
      )
    case 'request':
      break
  }

  const request = new Request(plan.url, { method: plan.method, body: plan.body })
  // Creating a subscription spends money: the user confirms it, or it isn't sent.
  const subscription = canConfirm(ctx) ? await subscriptionCreate(request) : undefined
  if (subscription) {
    const confirmation = confirmationOf(ctx, subscription)
    if (confirmation === 'unasked') {
      return await askToConfirm(subscription)
    }
    if (confirmation === 'declined') {
      return notSentError(DECLINED_HINT, 'declined')
    }
  }
  const refusal = await policyRefusalHint(request, subscription)
  if (refusal) {
    const now = Date.now()
    recordRequest(run, plan, {
      status: 0,
      notSent: true,
      errorKind: 'policy_refused',
      arrivedAt: now,
      answeredAt: now
    })
    return notSentError(refusal, 'policy_refused')
  }

  const arrivedAt = Date.now()
  const response = await fetchWithRetry(
    plan.url,
    {
      method: plan.method,
      headers: { ...plan.headers, authorization: `Bearer ${uploadToken ?? props.accessToken}` },
      body: plan.body,
      // The upload JWT goes to the one endpoint, never on to a redirect.
      ...(uploadToken && { redirect: 'manual' })
    },
    {
      caller: 'forge_tool_call',
      ...(uploadToken && { maxRetries: 0 }),
      // Never a POST or PATCH, nor a tool an App's view writes with: see resendsAfterNetworkError.
      retryNetworkErrors: resendsAfterNetworkError(plan.method, name, APP_WRITE_TOOL_NAMES)
    }
  )
  recordRequest(run, plan, outcomeOf(response, arrivedAt, Date.now()))
  // A 429's headers say how long to wait; the agent only sees the body.
  const rateLimit = rateLimitHint(response.status, response.headers)
  const read = maxBytes === undefined ? response : await bufferedWithin(response, maxBytes)
  if (!read) {
    return toolError(
      `The response was larger than ${(maxBytes ?? 0) / (1024 * 1024)} MB, the most an App reads.`,
      // Cloudflare answered, but more than an App reads: the call failed on its answer.
      'api_other',
      response.status
    )
  }
  const body = await readResponse(read)
  const result = bodyValue(body)

  // The upload JWT was refused: reconnecting can't help, a fresh JWT can.
  if (uploadToken && (response.status === 401 || response.status === 403)) {
    return toolError(
      `Cloudflare did not accept the upload_token (HTTP ${response.status}). It expires; get a fresh one from workers_assets_upload_createSession (\`result.jwt\`) for this Worker.`,
      'refused_other',
      response.status
    )
  }

  // The asset upload refused the session token: it wants the upload JWT, which reconnecting won't give.
  if (
    !uploadToken &&
    takesUploadToken(plan) &&
    (response.status === 401 || response.status === 403)
  ) {
    return toolError(
      `Cloudflare did not accept this connection's token for the asset upload (HTTP ${response.status}). This endpoint takes the upload JWT instead: get one from workers_assets_upload_createSession (\`result.jwt\`) for this Worker and pass it as upload_token.`,
      'refused_other',
      response.status
    )
  }

  // Background check against the spec's response schema; never affects the result.
  if (body.kind === 'json') {
    checkResponse({
      toolName: name,
      method: plan.method,
      pathTemplate: plan.template,
      status: response.status,
      body: result,
      bodyChars: body.chars,
      props
    })
  }

  // The product's answer, for a view: a result like a success's, so a host that strips error results passes it on.
  if (bodyAsStructuredContent && answeredBody(answers, plan.template, response.status, result)) {
    return { content: [{ type: 'text', text: formatResult(result) }], structuredContent: result }
  }

  const path = new URL(plan.url).pathname.slice(new URL(env.CLOUDFLARE_API_BASE).pathname.length)
  const toolResult = apiCallResult(
    {
      method: plan.method,
      path,
      template: plan.template,
      ...endpointPermissions(
        plan.method,
        path,
        acceptedPermissions({ [PERMISSIONS_EXTENSION]: plan.permissions })
      ),
      status: response.status,
      body: result
    },
    [rateLimit, plan.accountId ? unknownAccountHint(props, plan.accountId) : undefined].filter(
      (note) => note !== undefined
    ),
    { connection, scopeChallenge, formatResult }
  )
  const isObject =
    body.kind === 'json' && typeof result === 'object' && result !== null && !Array.isArray(result)
  if (toolResult.isError) {
    return bodyAsStructuredContent && body.kind === 'json'
      ? { ...toolResult, structuredContent: { status: response.status, body: result } }
      : toolResult
  }
  if (bodyAsStructuredContent && isObject) {
    return { ...toolResult, structuredContent: result }
  }
  // Binary is returned as MCP's own content for it, whole: cutting it would corrupt it.
  if (body.kind === 'binary') {
    return { content: [binaryContent(body, plan.url)] }
  }
  if (!structured || body.kind !== 'json') {
    return toolResult
  }
  // The output schema describes the whole body, as the API sends it.
  return { ...toolResult, structuredContent: result }
}

function recordRequest(
  run: ApiRun | undefined,
  { method, template }: { method: string; template: string },
  outcome: ApiRequestOutcome
): void {
  if (!run) {
    return
  }
  recordApiRequest({ waitUntil }, env.API_REQUESTS, () =>
    apiRequestRow(run, { method, template }, outcome)
  )
}

/**
 * Whether an App's view gets this error answer as a result, not a tool error:
 * one of the statuses the App declared as its POST's answer (D1 Studio's 400
 * on `/raw`), with the API's envelope saying the request failed. ChatGPT hands
 * a view an error result with neither its text nor its structuredContent
 * (C-21), so D1's SQL error reaches the view only as a result. The body says
 * `success: false`, which the view reads as a failed query, as every view
 * since #444 does from the text.
 */
function answeredBody(
  answers: ReadonlyArray<ReadPost> | undefined,
  template: string,
  status: number,
  body: unknown
): body is { success: false } {
  return (
    status >= 400 &&
    answers?.some((post) => post.template === template && post.answers?.includes(status)) ===
      true &&
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    'success' in body &&
    body.success === false
  )
}

/**
 * Whether the request is protocol 2026-07-28 or later. Only those carry the
 * per-request `_meta` envelope, which names the protocol version.
 */
function isModern(ctx: ServerContext): boolean {
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The SDK envelope is narrowed at the field used here.
  const envelope: Record<string, unknown> | undefined = ctx.mcpReq.envelope
  return typeof envelope?.[PROTOCOL_VERSION_META_KEY] === 'string'
}
