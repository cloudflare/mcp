import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': decodeURIComponent(
        new URL('./test/cloudflare-workers-stub.ts', import.meta.url).pathname
      )
    }
  },
  test: {
    include: ['test/events.test.ts'],
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } }
  }
})
