function stripJsonc(text) {
  let out = ''
  let inString = false
  let escaped = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') {
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out.replace(new RegExp(',(\\s*[}\\]])', 'g'), '$1')
}

function collectOauthKvIds(section, target) {
  if (!section || typeof section !== 'object' || !Array.isArray(section.kv_namespaces)) {
    return
  }
  for (const entry of section.kv_namespaces) {
    if (
      entry &&
      typeof entry === 'object' &&
      entry.binding === 'OAUTH_KV' &&
      typeof entry.id === 'string' &&
      entry.id.length > 0
    ) {
      target.add(entry.id)
    }
  }
}

function collectBuckets(section, target) {
  if (!section || typeof section !== 'object' || !Array.isArray(section.r2_buckets)) {
    return
  }
  for (const entry of section.r2_buckets) {
    if (
      entry &&
      typeof entry === 'object' &&
      entry.binding === 'SPEC_BUCKET' &&
      typeof entry.bucket_name === 'string' &&
      entry.bucket_name.length > 0
    ) {
      target.add(entry.bucket_name)
    }
  }
}

function collectForgeToolsServices(section, target) {
  if (!section || typeof section !== 'object' || !Array.isArray(section.services)) {
    return
  }
  for (const entry of section.services) {
    if (
      entry &&
      typeof entry === 'object' &&
      entry.binding === 'FORGE_TOOLS' &&
      typeof entry.service === 'string' &&
      entry.service.length > 0
    ) {
      target.add(entry.service)
    }
  }
}

export function extractReservedPreviewTargets(wranglerJsoncText) {
  const parsed = JSON.parse(stripJsonc(wranglerJsoncText))
  const oauthKvIds = new Set()
  const productionBuckets = new Set()
  const productionForgeToolsServices = new Set()

  collectOauthKvIds(parsed, oauthKvIds)
  if (parsed && typeof parsed === 'object' && parsed.env && typeof parsed.env === 'object') {
    for (const [envName, envConfig] of Object.entries(parsed.env)) {
      collectOauthKvIds(envConfig, oauthKvIds)
      if (envName === 'production') {
        collectBuckets(envConfig, productionBuckets)
        collectForgeToolsServices(envConfig, productionForgeToolsServices)
      }
    }
  }

  return { oauthKvIds, productionBuckets, productionForgeToolsServices }
}

export function buildPreviewConfig({
  prNumber,
  domainSuffix,
  kvId,
  bucketName,
  forgeToolsService,
  reservedTargets
}) {
  if (
    !new RegExp('^\\d+$').test(prNumber ?? '') ||
    !domainSuffix ||
    !kvId ||
    !bucketName ||
    !forgeToolsService
  ) {
    throw new Error(
      'Usage: node scripts/preview-config.mjs <pr-number> <domain-suffix> <kv-id> <bucket-name> <forge-tools-service>'
    )
  }

  if (reservedTargets?.oauthKvIds?.has(kvId)) {
    throw new Error(
      'PREVIEW_KV_ID must be a dedicated preview-only OAUTH_KV namespace, not a staging or production namespace from wrangler.jsonc'
    )
  }

  if (reservedTargets?.productionBuckets?.has(bucketName)) {
    throw new Error('PREVIEW_BUCKET must not target the production SPEC_BUCKET from wrangler.jsonc')
  }

  if (reservedTargets?.productionForgeToolsServices?.has(forgeToolsService)) {
    throw new Error(
      'PREVIEW_FORGE_TOOLS_SERVICE must not target the production FORGE_TOOLS service from wrangler.jsonc'
    )
  }

  const name = `cloudflare-api-mcp-pr-${prNumber}`
  const hostname = `pr-${prNumber}.${domainSuffix}`

  return {
    name,
    main: '../src/index.ts',
    compatibility_date: '2026-06-17',
    compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
    workers_dev: false,
    preview_urls: false,
    observability: {
      logs: { enabled: true },
      traces: { enabled: true }
    },
    routes: [{ pattern: hostname, custom_domain: true }],
    ai: { binding: 'AI' },
    worker_loaders: [{ binding: 'LOADER' }],
    services: [
      { binding: 'GLOBAL_OUTBOUND', service: name, entrypoint: 'GlobalOutbound' },
      { binding: 'FORGE_TOOLS', service: forgeToolsService }
    ],
    kv_namespaces: [{ binding: 'OAUTH_KV', id: kvId }],
    r2_buckets: [{ binding: 'SPEC_BUCKET', bucket_name: bucketName }],
    analytics_engine_datasets: [{ binding: 'MCP_METRICS', dataset: 'mcp-metrics-preview' }],
    vars: {
      CLOUDFLARE_API_BASE: 'https://api.cloudflare.com/client/v4',
      CLOUDFLARE_OAUTH_DOMAIN: 'https://dash.cloudflare.com',
      MCP_RESOURCE: `https://${hostname}/mcp`,
      RESPONSE_VALIDATION_SAMPLE_RATE: '1'
    }
  }
}
