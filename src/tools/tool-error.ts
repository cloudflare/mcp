import type { CallToolResult } from '@modelcontextprotocol/server'

export function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * The `_meta` key on a tool error for a call the server refused before sending
 * anything to Cloudflare: bad arguments, a policy guard, the write guard, a
 * declined charge. An App reads it as refused, never as a write that may have
 * been made.
 */
export const NOT_SENT_META = 'cloudflare.com/notSent'

/** {@link toolError} for a call that sent no request, marked with {@link NOT_SENT_META}. */
export function notSentError(message: string): CallToolResult {
  return { ...toolError(message), _meta: { [NOT_SENT_META]: true } }
}
