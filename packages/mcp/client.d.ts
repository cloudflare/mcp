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

declare module '*?mcp-app' {
  import type { AppResource } from '@cloudflare/mcp'
  const app: AppResource
  export default app
}

declare module '*&mcp-app' {
  import type { AppResource } from '@cloudflare/mcp'
  const app: AppResource
  export default app
}
