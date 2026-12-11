export interface ReservedPreviewTargets {
  oauthKvIds: ReadonlySet<string>
  productionBuckets: ReadonlySet<string>
  productionForgeToolsServices: ReadonlySet<string>
}

export interface PreviewConfigInput {
  prNumber?: string
  domainSuffix?: string
  kvId?: string
  bucketName?: string
  forgeToolsService?: string
  reservedTargets?: ReservedPreviewTargets
}

export interface PreviewWranglerConfig {
  name: string
  main: string
  compatibility_date: string
  compatibility_flags: Array<string>
  workers_dev: boolean
  preview_urls: boolean
  observability: {
    logs: { enabled: boolean }
    traces: { enabled: boolean }
  }
  routes: Array<{ pattern: string; custom_domain: boolean }>
  ai: { binding: string }
  worker_loaders: Array<{ binding: string }>
  services: Array<{ binding: string; service: string; entrypoint?: string }>
  kv_namespaces: Array<{ binding: string; id: string }>
  r2_buckets: Array<{ binding: string; bucket_name: string }>
  analytics_engine_datasets: Array<{ binding: string; dataset: string }>
  vars: {
    CLOUDFLARE_API_BASE: string
    CLOUDFLARE_OAUTH_DOMAIN: string
    MCP_RESOURCE: string
    RESPONSE_VALIDATION_SAMPLE_RATE: string
  }
}

export function extractReservedPreviewTargets(wranglerJsoncText: string): {
  oauthKvIds: Set<string>
  productionBuckets: Set<string>
  productionForgeToolsServices: Set<string>
}

export function buildPreviewConfig(input: PreviewConfigInput): PreviewWranglerConfig
