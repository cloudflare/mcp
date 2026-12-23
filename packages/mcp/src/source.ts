import type { Prompt } from './prompt.js'
import type { Resource, ResourceTemplate } from './resource.js'
import type { SkillsOption } from './skills/loader.js'
import type { Tool } from './tool.js'

/**
 * Tools, resources, resource templates, prompts and skills to add to a server
 * through its `sources` option.
 */
export interface Source {
  readonly tools?: ReadonlyArray<Tool>
  readonly resources?: ReadonlyArray<Resource>
  readonly resourceTemplates?: ReadonlyArray<ResourceTemplate>
  readonly prompts?: ReadonlyArray<Prompt>
  /**
   * Agent Skills served via the MCP Skills extension (`io.modelcontextprotocol/skills`).
   * Accepts a `SkillFiles` adapter (such as a Vite `?mcp-skills` import,
   * `packedSkillFiles(...)`, or `memorySkillFiles(...)`), a `{ files, ...options }` catalog configuration,
   * a preloaded `SkillsExtension` / `SkillCatalog`, or a per-request factory
   * receiving {@link HandleContext}.
   */
  readonly skills?: SkillsOption
}
