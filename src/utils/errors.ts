import { classified } from '../tool-errors'
import type { ToolErrorKind } from '../tool-errors'

/**
 * Build the standard MCP error result for a tool callback, tagged with why it
 * failed for metrics (see `src/tool-errors.ts`).
 *
 * Accepts either a thrown value (whose message is extracted) or a plain message
 * string, and returns the `{ content, isError }` shape every tool uses to
 * signal failure — e.g. `return formatError(error, 'internal')` or
 * `return formatError('missing required path parameter: account_id', 'invalid_arguments')`.
 */
export function formatError(error: unknown, kind: ToolErrorKind, status?: number) {
  const message = error instanceof Error ? error.message : String(error)
  return classified(
    {
      content: [{ type: 'text' as const, text: `Error: ${message}` }],
      isError: true as const
    },
    kind,
    status
  )
}
