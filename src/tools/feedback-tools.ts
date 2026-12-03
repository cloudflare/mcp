import type { McpServer, Tool } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'
import type { FeedbackTool, RunFeedbackTool } from './define-feedback-tool'
import { FEEDBACK_REPORTS_DELETE, FEEDBACK_REPORTS_GET } from './feedback-reports'
import { SUBMIT_FEEDBACK } from './submit-feedback'

export const FEEDBACK_TOOLS: ReadonlyArray<FeedbackTool> = [
  SUBMIT_FEEDBACK,
  FEEDBACK_REPORTS_GET,
  FEEDBACK_REPORTS_DELETE
]

interface ConfiguredFeedbackTool extends Pick<FeedbackTool, 'definition' | 'schema'> {
  run: RunFeedbackTool
}

function configuredFeedbackTools(): Array<ConfiguredFeedbackTool> {
  return FEEDBACK_TOOLS.flatMap(({ definition, schema, runner }) => {
    const run = runner()
    return run ? [{ definition, schema, run }] : []
  })
}

export function feedbackToolList(): Array<Tool> {
  return configuredFeedbackTools().map((tool) => tool.definition)
}

export function feedbackToolNamed(name: string): ConfiguredFeedbackTool | undefined {
  return configuredFeedbackTools().find((tool) => tool.definition.name === name)
}

export function registerFeedbackTools(server: McpServer, props: AuthProps): void {
  for (const tool of configuredFeedbackTools()) {
    const { name, title, description, annotations } = tool.definition
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: tool.schema,
        annotations: { ...annotations }
      },
      (input) => tool.run(input, 'codemode', props)
    )
  }
}
