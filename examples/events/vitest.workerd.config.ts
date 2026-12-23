import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './test/workerd-entry.ts',
      miniflare: {
        compatibilityDate: '2026-10-23',
        compatibilityFlags: ['global_fetch_strictly_public', 'nodejs_compat'],
        durableObjects: { EVENT_HUB: { className: 'McpEventHub', useSQLite: true } },
        queueProducers: { EVENT_QUEUE: 'events-webhooks' },
        queueConsumers: {
          'events-webhooks': { maxBatchSize: 10, maxBatchTimeout: 0, maxRetries: 3 }
        },
        bindings: {
          MCP_EVENTS_SECRET: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
            'base64'
          ),
          UPSTREAM_WEBHOOK_SECRET: 'workerd-test-upstream-secret'
        }
      }
    })
  ],
  test: { include: ['test/workerd.test.ts'], testTimeout: 30000 }
})
