import { z } from 'zod'
import type { CallToolResult, Tool } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'

export type ToolMode = 'codemode' | 'direct'

export type RunFeedbackTool = (
  args: unknown,
  mode: ToolMode,
  props: AuthProps
) => Promise<CallToolResult>

export interface FeedbackTool {
  definition: Tool
  schema: z.ZodType
  runner: () => RunFeedbackTool | undefined
}

interface FeedbackToolSpec<Config> {
  name: string
  title: string
  description: string
  annotations: NonNullable<Tool['annotations']>
  schema: z.ZodType
  configured: () => Config | undefined
  run: (args: unknown, mode: ToolMode, props: AuthProps, config: Config) => Promise<CallToolResult>
}

const ListedInputSchema = z.looseObject({ type: z.literal('object') })

export function defineFeedbackTool<Config>(spec: FeedbackToolSpec<Config>): FeedbackTool {
  const { name, title, description, annotations, schema, configured, run } = spec
  return {
    definition: {
      name,
      title,
      description,
      inputSchema: ListedInputSchema.parse(
        schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' })
      ),
      annotations
    },
    schema,
    runner: () => {
      const config = configured()
      return config === undefined
        ? undefined
        : (args, mode, props) => run(args, mode, props, config)
    }
  }
}
