import type { GetPromptResult, Icon } from '@modelcontextprotocol/server'
import type { HandleContext } from './context.js'
import type { Infer, JsonSchema, Schema } from './schema.js'

/**
 * A prompt template that clients can offer their users. Define one with
 * {@link prompt}. `Prompt` without type arguments is any prompt.
 */
export interface Prompt<Arguments extends Schema = Schema> {
  /** The prompt's name, unique within the server. */
  readonly name: string
  readonly title?: string
  readonly description?: string
  /**
   * The prompt's arguments, as an object schema whose properties are strings,
   * since MCP passes prompt arguments as strings. Clients list each property
   * as an argument, with its description and whether it's required.
   */
  readonly arguments?: Arguments
  readonly icons?: ReadonlyArray<Icon>
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- MCP's _meta is an open object whose keys and values the protocol leaves to each extension.
  readonly _meta?: { readonly [key: string]: unknown }
  /**
   * Returns the prompt's messages for validated arguments. The server refuses
   * invalid arguments with a protocol error before `handle` runs.
   */
  handle(args: Infer<Arguments>, context: HandleContext): GetPromptResult | Promise<GetPromptResult>
}

/**
 * Defines a prompt. With a Standard Schema such as a zod object as its
 * `arguments`, `handle` receives arguments of that schema's type.
 *
 * @example
 * ```ts
 * const review = prompt({
 *   name: 'review',
 *   arguments: z.object({ code: z.string().describe('The code to review') }),
 *   handle: ({ code }) => ({
 *     messages: [{ role: 'user', content: { type: 'text', text: `Review this code:\n\n${code}` } }]
 *   })
 * })
 * ```
 */
export function prompt<Arguments extends Schema = JsonSchema>(spec: Prompt<Arguments>): Prompt {
  return spec
}
