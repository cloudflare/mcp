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

declare module '*?source=skills' {
  import type { SkillFiles } from '@cloudflare/mcp/beta/skills'
  const skills: SkillFiles
  export default skills
}

declare module '*&source=skills' {
  import type { SkillFiles } from '@cloudflare/mcp/beta/skills'
  const skills: SkillFiles
  export default skills
}

declare module '*?source=skill' {
  import type { SkillFiles } from '@cloudflare/mcp/beta/skills'
  const skill: SkillFiles
  export default skill
}

declare module '*&source=skill' {
  import type { SkillFiles } from '@cloudflare/mcp/beta/skills'
  const skill: SkillFiles
  export default skill
}
