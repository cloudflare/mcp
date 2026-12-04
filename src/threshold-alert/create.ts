import type { PolicyBody, SettingRef, ToolCall, WriteTarget } from './presets'
import { ALERTING_POLICY } from './presets'
import { z } from 'zod'
import { NOT_SENT_META } from '../tools/tool-error'

/**
 * The writes the App's buttons make, with the generated tools of the preset's
 * {@link WriteTarget}. Create: `POST …/alerting/v3/policies`. Save, on a setting the click just made:
 * the target's update. Undo: its delete. The direct tools list them for
 * everyone; Code Mode lists them for these Apps only (`appTools` in
 * `define.ts`), so no tool is added for the writes.
 */
export const CREATE_POLICY_TOOL = ALERTING_POLICY.tools[0]
export const UPDATE_POLICY_TOOL = ALERTING_POLICY.tools[1]
export const DELETE_POLICY_TOOL = ALERTING_POLICY.tools[2]
export const POLICY_WRITE_TOOLS: ReadonlyArray<string> = ALERTING_POLICY.tools

type ToolResult = {
  isError?: boolean
  content?: ReadonlyArray<{ type: string; text?: string }>
  /**
   * The body, as the server also sends it to a view: Cloudflare's JSON on success, `{ status, body }` on a
   * Cloudflare error. ChatGPT hands a view's `tools/call` only this, not the text, so it is read first.
   */
  structuredContent?: unknown
  /** Only {@link NOT_SENT_META} is read: the server refused the call before sending it. */
  _meta?: unknown
}
/** The host's `callServerTool`: `app.callServerTool` in the App, a direct `tools/call` in tests. */
export type CallTool = (call: ToolCall) => Promise<ToolResult>

/**
 * What a write did. `done`, with the setting it made or changed (its id);
 * `refused` with Cloudflare's reason and its HTTP status (`404`: no such
 * setting); `unavailable` when the connection lists no such tool.
 */
export type WriteResult =
  | { status: 'done'; ref?: SettingRef }
  | { status: 'refused'; error: string; httpStatus?: number }
  /** No answer from Cloudflare: the write may have been made, so it isn't safe to send again. */
  | { status: 'unknown'; error: string }
  | { status: 'unavailable' }

const textOf = (r: ToolResult) => r.content?.find((c) => c.type === 'text')?.text ?? ''

/** The server's `{ status, body }` for a view's call Cloudflare answered with an error. */
const ErrorAnswer = z.object({ status: z.number().int(), body: z.unknown() })

/** The step-up challenge the server puts on a scope refusal (src/scope-challenge.ts). */
const WWW_AUTHENTICATE = 'mcp/www_authenticate'
const challenged = (meta: unknown) =>
  typeof meta === 'object' && meta !== null && WWW_AUTHENTICATE in meta
/** A scope refusal with no other words, in the server's first-line form, so it reads as the plain sentence. */
const SCOPE_REFUSED = 'Cloudflare API error: returned HTTP 403 (insufficient_scope)'

/** Where a host may nest the result on a rejection's `data`. */
const NestedResult = z
  .object({
    result: z.unknown(),
    toolResult: z.unknown(),
    call_tool_result: z.unknown(),
    mcp_tool_result: z.unknown()
  })
  .partial()

/** A tool result a rejected call can carry. */
const CarriedResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  structuredContent: z.unknown().optional(),
  _meta: z.unknown().optional()
})

/**
 * The error result a host put on a rejected tools/call (the SDK's McpError:
 * `message`, and `data` from the JSON-RPC error), as #470 reads it for D1
 * Studio: the result itself or nested under a key, the server's
 * `{ status, body }`, or the result's text as the message. A scope refusal
 * named only in the message reads as one too. `undefined` when it carries no
 * answer from Cloudflare: a timeout, the host's own failure.
 */
function rejectedResult(error: unknown): ToolResult | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  const data: unknown = 'data' in error ? error.data : undefined
  const keys = NestedResult.safeParse(data)
  const candidates = keys.success
    ? [
        data,
        keys.data.result,
        keys.data.toolResult,
        keys.data.call_tool_result,
        keys.data.mcp_tool_result
      ]
    : []
  for (const candidate of candidates) {
    if (ErrorAnswer.safeParse(candidate).success) {
      return { isError: true, content: [], structuredContent: candidate }
    }
    const result = CarriedResult.safeParse(candidate)
    if (
      result.success &&
      (result.data.content?.length ||
        result.data.structuredContent !== undefined ||
        challenged(result.data._meta))
    ) {
      return { isError: true, ...result.data }
    }
  }
  const message = error instanceof Error ? error.message.replace(/^MCP error -?\d+:\s*/, '') : ''
  if (/returned HTTP \d{3}/.test(message)) {
    return { isError: true, content: [{ type: 'text', text: message }] }
  }
  return /\binsufficient_scope\b/.test(message)
    ? { isError: true, content: [{ type: 'text', text: SCOPE_REFUSED }] }
    : undefined
}

/**
 * The tool error's text, as the server writes it: its own text when the host passed it on (Claude,
 * Codex), else rebuilt from `{ status, body }` (ChatGPT) with the same first line, so the status and
 * Cloudflare's message read the same either way.
 */
function errorText(r: ToolResult): string {
  const own = textOf(r)
  const answer = own ? undefined : ErrorAnswer.safeParse(r.structuredContent)
  return answer?.success
    ? `Cloudflare API error: returned HTTP ${answer.data.status}\n\n${JSON.stringify(answer.data.body)}`
    : own
}
/** The server marked the error as a call it never sent to Cloudflare. */
const notSent = (meta: unknown) =>
  typeof meta === 'object' && meta !== null && NOT_SENT_META in meta && meta[NOT_SENT_META] === true
const notFound = (s: string) => /\btool\b.*\bnot found\b|unknown tool/i.test(s)

/** One call to a generated tool. Nothing is retried: each click is one request. */
async function write(call: CallTool, request: ToolCall): Promise<WriteResult> {
  let r: ToolResult
  try {
    r = await call(request)
  } catch (error) {
    // ChatGPT rejects a view's tools/call whose result is an error, rather than resolving it with isError
    // (C-08): read the result the rejection carries like any other. With none, there was no answer.
    const carried = rejectedResult(error)
    if (!carried) {
      const message = error instanceof Error ? error.message : String(error)
      return notFound(message) ? { status: 'unavailable' } : { status: 'unknown', error: message }
    }
    r = carried
  }
  if (r.isError) {
    // A step-up challenge comes only after Cloudflare refused the scope: nothing was written.
    const text = errorText(r) || (challenged(r._meta) ? SCOPE_REFUSED : '')
    if (notFound(text)) {
      return { status: 'unavailable' }
    }
    // The server refused the call before sending it (the write guard, a policy guard): nothing was written.
    if (notSent(r._meta)) {
      return { status: 'refused', error: text }
    }
    // Cloudflare refused: its 4xx answer is the tool error's first line. Anything else has no
    // answer the write wasn't made: a lost connection, a timeout, or a 5xx, which a gateway can
    // send after the API saved it.
    const first = text.split('\n', 1)[0]
    const httpStatus = Number(/\breturned HTTP (\d{3})\b/.exec(first)?.[1]) || undefined
    if (
      !first.startsWith('Cloudflare API error:') ||
      (httpStatus !== undefined && httpStatus >= 500)
    ) {
      return { status: 'unknown', error: text }
    }
    return httpStatus === undefined
      ? { status: 'refused', error: text }
      : { status: 'refused', error: text, httpStatus }
  }
  const ref = writtenRef(r.structuredContent) ?? writtenRef(jsonIn(textOf(r)))
  return ref ? { status: 'done', ref } : { status: 'done' }
}

/**
 * The JSON in a result's text: all of it, or the one `{…}` block in it when a
 * host or the server put words around it.
 */
// oxlint-disable-next-line quality/no-unknown-returns -- writtenRef checks the shape it reads.
function jsonIn(text: string): unknown {
  const whole = parseJson(text)
  if (whole !== undefined || !text) {
    return whole
  }
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  return from >= 0 && to > from ? parseJson(text.slice(from, to + 1)) : undefined
}

// oxlint-disable-next-line quality/no-unknown-returns -- writtenRef checks the shape it reads.
function parseJson(text: string): unknown {
  if (!text) {
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The setting in a write's result: the envelope's `result.id`, from the body
 * the server sends as structuredContent or as the text.
 */
function writtenRef(parsed: unknown): SettingRef | undefined {
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : undefined
  if (typeof result !== 'object' || result === null || !('id' in result)) {
    return undefined
  }
  const { id } = result
  if (typeof id !== 'string' || !id) {
    return undefined
  }
  return { id }
}

/**
 * Create the setting the user confirmed by clicking Create, exactly as the
 * App shows it. A connection that doesn't list the tool is `unavailable`, so
 * the App hands the setting to the chat instead.
 */
export function createSetting(
  call: CallTool,
  target: WriteTarget,
  accountId: string,
  body: PolicyBody
) {
  return write(call, target.create(accountId, body))
}

/** Save: replace the setting the App created with the one it now shows. */
export function updateSetting(
  call: CallTool,
  target: WriteTarget,
  accountId: string,
  ref: SettingRef,
  body: PolicyBody
) {
  return write(call, target.update(accountId, ref, body))
}

/** Undo: delete the setting the App just created, by the id its write returned. */
export function deleteSetting(
  call: CallTool,
  target: WriteTarget,
  accountId: string,
  ref: SettingRef
) {
  return write(call, target.remove(accountId, ref))
}

/** {@link createSetting} for a notification policy. */
export function createPolicy(call: CallTool, accountId: string, policy: PolicyBody) {
  return createSetting(call, ALERTING_POLICY, accountId, policy)
}

/** {@link updateSetting} for a notification policy. */
export function updatePolicy(
  call: CallTool,
  accountId: string,
  policyId: string,
  policy: PolicyBody
) {
  return updateSetting(call, ALERTING_POLICY, accountId, { id: policyId }, policy)
}

/** {@link deleteSetting} for a notification policy. */
export function deletePolicy(call: CallTool, accountId: string, policyId: string) {
  return deleteSetting(call, ALERTING_POLICY, accountId, { id: policyId })
}
