import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // workers-oauth-provider imports WorkerEntrypoint from the Workers runtime, which Node lacks.
    alias: {
      'cloudflare:workers': fileURLToPath(
        new URL('./test/stubs/cloudflare-workers.ts', import.meta.url)
      )
    }
  },
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/**/*.workerd.test.ts'],
    // Bundled by Vite, so the alias applies to its import.
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } }
  }
})
