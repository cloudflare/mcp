import type { Prompt } from './prompt.js'
import type { Resource, ResourceTemplate } from './resource.js'
import type { Tool } from './tool.js'

/**
 * Tools, resources, resource templates and prompts to add to a server through
 * its `sources` option.
 */
export interface Source {
  readonly tools?: ReadonlyArray<Tool>
  readonly resources?: ReadonlyArray<Resource>
  readonly resourceTemplates?: ReadonlyArray<ResourceTemplate>
  readonly prompts?: ReadonlyArray<Prompt>
}
