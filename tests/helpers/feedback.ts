import type { CallToolResult } from '@modelcontextprotocol/server'
import type { AuthProps } from '../../src/auth/types'
import type { FeedbackTool, ToolMode } from '../../src/tools/define-feedback-tool'

export async function runFeedbackTool(
  tool: FeedbackTool,
  args: unknown,
  mode: ToolMode,
  props: AuthProps
): Promise<CallToolResult> {
  const run = tool.runner()
  if (!run) {
    throw new Error(`${tool.definition.name} is not configured`)
  }
  return run(args, mode, props)
}
