import type { CallToolResult } from '@modelcontextprotocol/client'
import type { z } from 'zod'

/**
 * Where a result carries its view's whole value when the model gets less (`McpAppDefinition.modelStructured`):
 * `_meta[viewMetaKey(tool)]`. ChatGPT shows the model a result's `structuredContent` as well as its text, and hides
 * only `_meta` (C-12); the MCP Apps spec forwards `_meta` to the view in `ui/notifications/tool-result`. Shared by the
 * server (define.ts) and the view (app-shell/mount.tsx), so it imports nothing.
 */
export const viewMetaKey = (tool: string): string => `io.cloudflare/${tool}`

/**
 * A tool result's value for its view: `_meta[key]` when it matches the schema, else `structuredContent` (a host
 * that drops `_meta`, or a result with no `key`, has only that).
 */
export function viewValueOf<Output extends z.ZodType>(
  schema: Output,
  result: Pick<CallToolResult, '_meta' | 'structuredContent'>,
  key: string | undefined
): z.ZodSafeParseResult<z.output<Output>> {
  const whole = key === undefined ? undefined : schema.safeParse(result._meta?.[key])
  return whole?.success ? whole : schema.safeParse(result.structuredContent)
}
