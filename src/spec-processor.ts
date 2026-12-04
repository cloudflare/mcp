const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

/**
 * Extract product from path - the segment after {account_id} or {zone_id}
 * e.g. /accounts/{account_id}/workers/scripts → "workers"
 * e.g. /zones/{zone_id}/dns_records → "dns_records"
 */
export function extractProduct(path: string): string | undefined {
  const accountMatch = path.match(/\/accounts\/\{[^}]+\}\/([^/]+)/)
  if (accountMatch) {
    return accountMatch[1]
  }

  const zoneMatch = path.match(/\/zones\/\{[^}]+\}\/([^/]+)/)
  if (zoneMatch) {
    return zoneMatch[1]
  }

  return undefined
}

/**
 * The spec lists operations that exist under both `/accounts/{account_id}` and
 * `/zones/{zone_id}` as one `/{account_or_zone}/{account_or_zone_id}` path too,
 * whose `account_or_zone` is `accounts` or `zones` (cloudflare/forge#59). Each
 * merged path is split back into its account and zone routes, unless the spec
 * lists the route itself, so Code Mode sees paths it can call as written and
 * the direct tools fill in `account_id` as they do for any account route.
 */
const ACCOUNT_OR_ZONE_PREFIX = '/{account_or_zone}/{account_or_zone_id}'

const SCOPES = [
  { segment: 'accounts', idParam: 'account_id' },
  { segment: 'zones', idParam: 'zone_id' }
] as const

type Scope = (typeof SCOPES)[number]

/** The concrete paths a spec path stands for, with the scope it was split into. */
export function concretePaths(path: string): Array<{ path: string; scope?: Scope }> {
  if (!path.startsWith(ACCOUNT_OR_ZONE_PREFIX)) {
    return [{ path }]
  }
  const rest = path.slice(ACCOUNT_OR_ZONE_PREFIX.length)
  return SCOPES.map((scope) => ({ path: `/${scope.segment}/{${scope.idParam}}${rest}`, scope }))
}

/** Rewrite a split operation's resolved parameters for its scope. */
// oxlint-disable-next-line quality/no-unknown-returns -- Inputs without a split scope retain their original OpenAPI parameter shape.
function scopeParameters(parameters: unknown, scope: Scope | undefined): unknown {
  if (!scope || !Array.isArray(parameters)) {
    return parameters
  }
  return parameters.flatMap((parameter: unknown) => {
    const { name, in: location } = (parameter ?? {}) as { name?: unknown; in?: unknown }
    if (location !== 'path') {
      return [parameter]
    }
    if (name === 'account_or_zone') {
      return []
    }
    if (name === 'account_or_zone_id') {
      // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- Renaming a path parameter preserves all of its other OpenAPI fields.
      return [{ ...(parameter as Record<string, unknown>), name: scope.idParam }]
    }
    return [parameter]
  })
}

export function resolveRefs(
  obj: unknown,
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A reference can target an arbitrary component of the OpenAPI document.
  spec: Record<string, unknown>,
  seen = new Set<string>()
  // oxlint-disable-next-line quality/no-unknown-returns -- A resolved reference can contain any OpenAPI value.
): unknown {
  if (obj === null || obj === undefined) {
    return obj
  }
  if (typeof obj !== 'object') {
    return obj
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => resolveRefs(item, spec, seen))
  }

  // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- At this point the walker has narrowed the node to a non-array object.
  const record = obj as Record<string, unknown>

  if ('$ref' in record && typeof record.$ref === 'string') {
    const ref = record.$ref
    if (seen.has(ref)) {
      // oxlint-disable-next-line quality/no-known-value-widening -- The circular marker is one possible value of the resolved schema.
      return { $circular: ref }
    }
    seen.add(ref)

    const parts = ref.replace('#/', '').split('/')
    let resolved: unknown = spec
    for (const part of parts) {
      // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- Each JSON pointer segment indexes an arbitrary schema node.
      resolved = (resolved as Record<string, unknown>)?.[part]
    }
    return resolveRefs(resolved, spec, seen)
  }

  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Each key and value comes from the OpenAPI node being copied.
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    result[key] = resolveRefs(value, spec, seen)
  }
  // oxlint-disable-next-line quality/no-known-value-widening -- The object is one possible value of the resolved schema.
  return result
}

interface OperationObject {
  summary?: string
  description?: string
  tags?: Array<string>
  parameters?: unknown
  requestBody?: unknown
  responses?: unknown
  'x-api-token-group'?: unknown
  'x-forge-oauth-scopes'?: unknown
}

/** Keep a permission or OAuth scope extension only when it is a list of non-empty strings. */
function stringList(value: unknown): Array<string> | undefined {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.length > 0)
    ? value
    : undefined
}

/**
 * Process a raw OpenAPI spec into the simplified format used by the search tool.
 * Resolves all $refs inline and extracts only the fields needed for search.
 */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The input is the raw OpenAPI document, with dynamic component names.
export function processSpec(spec: Record<string, unknown>): {
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The output paths keep the arbitrary schema fields used by consumers.
  paths: Record<string, Record<string, unknown>>
} {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The raw OpenAPI document is traversed one schema node at a time.
  const rawPaths = (spec.paths || {}) as Record<string, Record<string, OperationObject>>
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Path templates and methods come from the input document.
  const paths: Record<string, Record<string, unknown>> = {}

  for (const [rawPath, pathItem] of Object.entries(rawPaths)) {
    if (!pathItem) {
      continue
    }

    for (const { path, scope } of concretePaths(rawPath)) {
      paths[path] ??= {}

      for (const method of HTTP_METHODS) {
        // A method the spec also lists on the concrete path keeps that entry.
        if (scope && rawPaths[path]?.[method]) {
          continue
        }
        const op = pathItem[method]
        if (op) {
          const product = extractProduct(path)
          const tags = op.tags ? [...op.tags] : []
          if (product && !tags.some((t) => t.toLowerCase() === product.toLowerCase())) {
            tags.unshift(product)
          }
          paths[path][method] = {
            summary: op.summary,
            'x-api-token-group': stringList(op['x-api-token-group']),
            'x-forge-oauth-scopes': stringList(op['x-forge-oauth-scopes']),
            description: op.description,
            tags,
            parameters: scopeParameters(resolveRefs(op.parameters, spec), scope),
            requestBody: resolveRefs(op.requestBody, spec),
            responses: resolveRefs(op.responses, spec)
          }
        }
      }
    }
  }

  // oxlint-disable-next-line quality/no-known-value-widening -- This is the processed schema contract used by spec consumers.
  return { paths }
}

/**
 * Extract sorted product list from the spec paths.
 */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Only path names are needed from the raw OpenAPI document.
export function extractProducts(spec: Record<string, unknown>): Array<string> {
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- Path keys are read from the generated OpenAPI document.
  const rawPaths = spec.paths as Record<string, unknown> | undefined
  if (!rawPaths) {
    return []
  }

  const products = new Map<string, number>()
  const concrete = new Set(
    Object.keys(rawPaths).flatMap((path) => concretePaths(path).map((item) => item.path))
  )
  for (const path of [...concrete].sort()) {
    const product = extractProduct(path)
    if (product) {
      products.set(product, (products.get(product) || 0) + 1)
    }
  }

  return [...products.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p)
}
