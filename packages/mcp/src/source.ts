import type { EventSpec } from './beta/events/event.js'
import type { Prompt } from './prompt.js'
import type { Resource, ResourceTemplate } from './resource.js'
import type { Tool } from './tool.js'

/**
 * Tools, resources, resource templates, prompts and events to add to a server
 * through its `sources` option.
 */
export interface Source {
  readonly tools?: ReadonlyArray<Tool>
  readonly resources?: ReadonlyArray<Resource>
  readonly resourceTemplates?: ReadonlyArray<ResourceTemplate>
  readonly prompts?: ReadonlyArray<Prompt>
  /**
   * Event types served via the MCP Events Beta extension (`io.modelcontextprotocol/events`).
   *
   * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
   */
  readonly events?: ReadonlyArray<EventSpec>
}
