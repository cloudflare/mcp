import { SKILLS_EXTENSION_ID, SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import type { SkillCatalogOptions, SkillFiles } from '@modelcontextprotocol/server/ext/skills'
import type { HandleContext } from '../../context.js'

const MIN_EXTENSIONS_PROTOCOL_VERSION = '2025-11-25'

/**
 * Options for loading a {@link SkillCatalog} from a {@link SkillFiles} adapter.
 *
 * @beta Both the MCP Skills wire spec and this API are Beta and may change with breaking updates.
 */
export interface SkillsCatalogConfig extends SkillCatalogOptions {
  /** Storage adapter supplying skill directories and files. */
  readonly files: SkillFiles
}

/**
 * A static skills catalog, storage adapter, or storage adapter with catalog options.
 *
 * @beta Both the MCP Skills wire spec and this API are Beta and may change with breaking updates.
 */
export type SkillsInput = SkillsExtension | SkillFiles | SkillsCatalogConfig

/**
 * Resolves skills per request from the request's {@link HandleContext}.
 *
 * @beta Both the MCP Skills wire spec and this API are Beta and may change with breaking updates.
 */
export type SkillsFactory = (context: HandleContext) => SkillsInput | Promise<SkillsInput>

/**
 * Skills configuration accepted by {@link ServerOptions.skills}.
 *
 * @beta Both the MCP Skills wire spec and this API are Beta and may change with breaking updates.
 */
export type SkillsOption = SkillsInput | SkillsFactory

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Internal representation of parsed JSON objects.
type JsonRecord = { [key: string]: unknown }

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCatalogConfig(value: SkillsInput): value is SkillsCatalogConfig {
  return 'files' in value && (!('list' in value) || typeof value.list !== 'function')
}

function assertValidPageSize(pageSize: number | undefined): void {
  if (
    pageSize !== undefined &&
    pageSize !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(pageSize) || pageSize <= 0)
  ) {
    throw new RangeError(
      `skills pageSize must be a positive integer or Infinity (got ${String(pageSize)})`
    )
  }
}

/**
 * Loads a {@link SkillsInput} into a {@link SkillsExtension}. Defaults to
 * `strict: true` when loading from a {@link SkillFiles} adapter unless the
 * caller sets `strict` explicitly.
 */
export async function loadSkillsExtension(input: SkillsInput): Promise<SkillsExtension> {
  // oxlint-disable-next-line @nkzw/no-instanceof -- SkillsExtension is a class from @modelcontextprotocol/server/ext/skills.
  if (input instanceof SkillsExtension) {
    return input
  }
  const { files, ...options } = isCatalogConfig(input) ? input : { files: input }
  assertValidPageSize(options.pageSize)
  return SkillsExtension.load(files, { ...options, strict: options.strict ?? true })
}

/**
 * Builds a resolver that returns a {@link SkillsExtension} for each request.
 * Static inputs are validated eagerly for invalid `pageSize`, then loaded once
 * and cached across requests (clearing the cache on failure so transient
 * storage errors can recover).
 */
export function createSkillsResolver(
  skills: SkillsOption
): (context: HandleContext) => Promise<SkillsExtension> {
  if (typeof skills === 'function') {
    return async (context) => loadSkillsExtension(await skills(context))
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- SkillsExtension is a class from @modelcontextprotocol/server/ext/skills.
  if (!(skills instanceof SkillsExtension) && isCatalogConfig(skills)) {
    assertValidPageSize(skills.pageSize)
  }
  let cached: Promise<SkillsExtension> | undefined
  return async () => {
    if (cached === undefined) {
      cached = loadSkillsExtension(skills).catch((error: unknown) => {
        cached = undefined
        throw error
      })
    }
    return cached
  }
}

function isJsonContentType(header: string | null): boolean {
  return header !== null && header.toLowerCase().includes('application/json')
}

function stripLegacySkillsCapability(message: unknown): JsonRecord | undefined {
  if (!isRecord(message) || !isRecord(message.result)) {
    return undefined
  }
  const { protocolVersion, capabilities } = message.result
  if (typeof protocolVersion !== 'string' || protocolVersion >= MIN_EXTENSIONS_PROTOCOL_VERSION) {
    return undefined
  }
  if (!isRecord(capabilities) || !isRecord(capabilities.extensions)) {
    return undefined
  }
  if (!(SKILLS_EXTENSION_ID in capabilities.extensions)) {
    return undefined
  }
  const nextExtensions = { ...capabilities.extensions }
  delete nextExtensions[SKILLS_EXTENSION_ID]
  const nextCapabilities = { ...capabilities }
  if (Object.keys(nextExtensions).length === 0) {
    delete nextCapabilities.extensions
  } else {
    nextCapabilities.extensions = nextExtensions
  }
  return {
    ...message,
    result: {
      ...message.result,
      capabilities: nextCapabilities
    }
  }
}

/**
 * Removes `capabilities.extensions['io.modelcontextprotocol/skills']` from
 * legacy `initialize` responses whose negotiated protocol version predates
 * MCP extensions (`< 2025-11-25`, such as `2025-03-26`).
 */
export async function gateLegacySkillsCapability(response: Response): Promise<Response> {
  if (response.status !== 200 || !isJsonContentType(response.headers.get('content-type'))) {
    return response
  }
  const rawText = await response.text()
  if (!rawText.includes(SKILLS_EXTENSION_ID)) {
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    return new Response(rawText, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    return new Response(rawText, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  let updated: JsonRecord | Array<unknown> | undefined
  if (Array.isArray(parsed)) {
    let changed = false
    const mapped: Array<unknown> = []
    for (const item of parsed as ReadonlyArray<unknown>) {
      const next = stripLegacySkillsCapability(item)
      if (next !== undefined) {
        changed = true
        mapped.push(next)
      } else {
        mapped.push(item)
      }
    }
    updated = changed ? mapped : undefined
  } else {
    updated = stripLegacySkillsCapability(parsed)
  }

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(updated === undefined ? rawText : JSON.stringify(updated), {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}
