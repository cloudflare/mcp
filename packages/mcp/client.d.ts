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
