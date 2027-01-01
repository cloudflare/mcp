declare module '*?source=openapi' {
  import type { OpenApiSourceFactory } from '@cloudflare/mcp/openapi'
  const createSource: OpenApiSourceFactory
  export default createSource
}

declare module '*&source=openapi' {
  import type { OpenApiSourceFactory } from '@cloudflare/mcp/openapi'
  const createSource: OpenApiSourceFactory
  export default createSource
}

declare module '*?mcp-skills' {
  import type { SkillFiles } from '@cloudflare/mcp/skills'
  const skills: SkillFiles
  export default skills
}

declare module '*&mcp-skills' {
  import type { SkillFiles } from '@cloudflare/mcp/skills'
  const skills: SkillFiles
  export default skills
}

declare module '*?mcp-skill' {
  import type { SkillFiles } from '@cloudflare/mcp/skills'
  const skill: SkillFiles
  export default skill
}

declare module '*&mcp-skill' {
  import type { SkillFiles } from '@cloudflare/mcp/skills'
  const skill: SkillFiles
  export default skill
}
