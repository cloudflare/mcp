import { describe, expect, it } from 'vitest'
import {
  buildPreviewConfig,
  extractReservedPreviewTargets
} from '../scripts/preview-config-lib.mjs'

const SAMPLE_WRANGLER_JSONC = `{
  "name": "cloudflare-api-mcp",
  "kv_namespaces": [
    {
      "binding": "OAUTH_KV",
    }
  ],
  "env": {
    "staging": {
      "services": [
        {
          "binding": "FORGE_TOOLS",
          "service": "cloudflare-api-mcp-forge-tools-staging",
        }
      ],
      "kv_namespaces": [
        {
          "binding": "OAUTH_KV",
          "id": "cd658e2801ac4ae6b18082e375f176a3",
        }
      ],
      "r2_buckets": [
        {
          "binding": "SPEC_BUCKET",
          "bucket_name": "mcp-spec-staging",
        }
      ],
    },
    "production": {
      "services": [
        {
          "binding": "FORGE_TOOLS",
          "service": "cloudflare-api-mcp-forge-tools",
        }
      ],
      "kv_namespaces": [
        {
          "binding": "OAUTH_KV",
          "id": "c7d4e4f11dfe41e6a22228aa838a14f1",
        }
      ],
      "r2_buckets": [
        {
          "binding": "SPEC_BUCKET",
          "bucket_name": "mcp-spec-production",
        }
      ],
    },
  },
}`

describe('preview-config', () => {
  it('extracts staging and production OAUTH_KV IDs and production bucket/service targets', () => {
    const reserved = extractReservedPreviewTargets(SAMPLE_WRANGLER_JSONC)
    expect(reserved.oauthKvIds.has('cd658e2801ac4ae6b18082e375f176a3')).toBe(true)
    expect(reserved.oauthKvIds.has('c7d4e4f11dfe41e6a22228aa838a14f1')).toBe(true)
    expect(reserved.oauthKvIds.size).toBe(2)
    expect(reserved.productionBuckets.has('mcp-spec-production')).toBe(true)
    expect(reserved.productionBuckets.has('mcp-spec-staging')).toBe(false)
    expect(reserved.productionForgeToolsServices.has('cloudflare-api-mcp-forge-tools')).toBe(true)
    expect(
      reserved.productionForgeToolsServices.has('cloudflare-api-mcp-forge-tools-staging')
    ).toBe(false)
  })

  it('builds a locked-down preview wrangler config with traces enabled and a dedicated preview KV namespace', () => {
    const reservedTargets = extractReservedPreviewTargets(SAMPLE_WRANGLER_JSONC)
    const config = buildPreviewConfig({
      prNumber: '415',
      domainSuffix: 'mcp.cloudflare.com',
      kvId: 'preview-only-kv-namespace-id',
      bucketName: 'mcp-preview-bucket',
      forgeToolsService: 'cloudflare-api-mcp-forge-tools-staging',
      reservedTargets
    })

    expect(config.name).toBe('cloudflare-api-mcp-pr-415')
    expect(config.workers_dev).toBe(false)
    expect(config.preview_urls).toBe(false)
    expect(config.observability).toEqual({
      logs: { enabled: true },
      traces: { enabled: true }
    })
    expect(config.routes).toEqual([{ pattern: 'pr-415.mcp.cloudflare.com', custom_domain: true }])
    expect(config.kv_namespaces).toEqual([
      { binding: 'OAUTH_KV', id: 'preview-only-kv-namespace-id' }
    ])
    expect(config.vars.MCP_RESOURCE).toBe('https://pr-415.mcp.cloudflare.com/mcp')
  })

  it('rejects staging and production OAUTH_KV namespace IDs', () => {
    const reservedTargets = extractReservedPreviewTargets(SAMPLE_WRANGLER_JSONC)

    for (const kvId of ['cd658e2801ac4ae6b18082e375f176a3', 'c7d4e4f11dfe41e6a22228aa838a14f1']) {
      expect(() =>
        buildPreviewConfig({
          prNumber: '415',
          domainSuffix: 'mcp.cloudflare.com',
          kvId,
          bucketName: 'mcp-preview-bucket',
          forgeToolsService: 'cloudflare-api-mcp-forge-tools-staging',
          reservedTargets
        })
      ).toThrow(/dedicated preview-only OAUTH_KV namespace/)
    }
  })

  it('rejects production SPEC_BUCKET and production FORGE_TOOLS targets', () => {
    const reservedTargets = extractReservedPreviewTargets(SAMPLE_WRANGLER_JSONC)

    expect(() =>
      buildPreviewConfig({
        prNumber: '415',
        domainSuffix: 'mcp.cloudflare.com',
        kvId: 'preview-only-kv-namespace-id',
        bucketName: 'mcp-spec-production',
        forgeToolsService: 'cloudflare-api-mcp-forge-tools-staging',
        reservedTargets
      })
    ).toThrow(/production SPEC_BUCKET/)

    expect(() =>
      buildPreviewConfig({
        prNumber: '415',
        domainSuffix: 'mcp.cloudflare.com',
        kvId: 'preview-only-kv-namespace-id',
        bucketName: 'mcp-preview-bucket',
        forgeToolsService: 'cloudflare-api-mcp-forge-tools',
        reservedTargets
      })
    ).toThrow(/production FORGE_TOOLS/)
  })

  it('rejects non-numeric PR numbers', () => {
    expect(() =>
      buildPreviewConfig({
        prNumber: '../evil',
        domainSuffix: 'mcp.cloudflare.com',
        kvId: 'preview-only-kv-namespace-id',
        bucketName: 'mcp-preview-bucket',
        forgeToolsService: 'cloudflare-api-mcp-forge-tools-staging'
      })
    ).toThrow(/Usage:/)
  })
})
