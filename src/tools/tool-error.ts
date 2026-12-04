import type { CallToolResult } from '@modelcontextprotocol/server'
import { classified } from '../tool-errors'
import type { ToolErrorKind } from '../tool-errors'

/**
 * A tool error result with `message`, tagged with why it failed for metrics,
 * and the status of the Cloudflare answer that failed it, if one did.
 */
export function toolError(message: string, kind: ToolErrorKind, status?: number): CallToolResult {
  return classified({ content: [{ type: 'text', text: message }], isError: true }, kind, status)
}

/**
 * The `_meta` key on a tool error for a call the server refused before sending
 * anything to Cloudflare: bad arguments, a policy guard, the write guard, a
 * declined charge. An App reads it as refused, never as a write that may have
 * been made.
 */
export const NOT_SENT_META = 'cloudflare.com/notSent'

/** {@link toolError} for a call that sent no request, marked with {@link NOT_SENT_META}. */
export function notSentError(message: string, kind: ToolErrorKind): CallToolResult {
  return classified({ ...toolError(message, kind), _meta: { [NOT_SENT_META]: true } }, kind)
}
