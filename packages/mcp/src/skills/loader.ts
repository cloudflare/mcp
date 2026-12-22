import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import type { SkillCatalogOptions, SkillFiles } from '@modelcontextprotocol/server/ext/skills'
import type { HandleContext } from '../context.js'

/**
 * Options for loading a {@link SkillCatalog} from a {@link SkillFiles} adapter.
 */
export interface SkillsCatalogConfig extends SkillCatalogOptions {
  /** Storage adapter supplying skill directories and files. */
  readonly files: SkillFiles
}

/**
 * A static skills catalog, storage adapter, or storage adapter with catalog options.
 */
export type SkillsInput = SkillsExtension | SkillFiles | SkillsCatalogConfig

/**
 * Resolves skills per request from the request's {@link HandleContext}.
 */
export type SkillsFactory = (context: HandleContext) => SkillsInput | Promise<SkillsInput>

/**
 * Skills configuration accepted by {@link ServerOptions.skills}.
 */
export type SkillsOption = SkillsInput | SkillsFactory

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

interface SkillsResolver {
  readonly root?: string
  readonly load: (context: HandleContext) => Promise<SkillsExtension>
}

/** Match the SDK's relative prefix normalization, including trailing slashes. */
function skillsRoot(prefix = ''): string {
  const parts = prefix.split('/').filter((part) => part !== '' && part !== '.')
  return 'skill://' + parts.map((part) => encodeURIComponent(part) + '/').join('')
}

function normalize(input: SkillsInput): SkillsResolver {
  // oxlint-disable-next-line @nkzw/no-instanceof -- Preloaded extensions own their URI namespace.
  if (input instanceof SkillsExtension) {
    return { load: async () => input }
  }
  const { files, ...options } = isCatalogConfig(input) ? input : { files: input }
  assertValidPageSize(options.pageSize)
  return {
    root: skillsRoot(options.prefix),
    load: () => SkillsExtension.load(files, { ...options, strict: options.strict ?? true })
  }
}

/** Only settled catalogs can cross Workers request boundaries. */
export function createSkillsResolver(skills: SkillsOption): SkillsResolver {
  if (typeof skills === 'function') {
    return { load: async (context) => normalize(await skills(context)).load(context) }
  }
  const catalog = normalize(skills)
  let cached: SkillsExtension | undefined
  return {
    ...catalog,
    async load(context) {
      if (cached !== undefined) {
        return cached
      }
      const loaded = await catalog.load(context)
      return (cached ??= loaded)
    }
  }
}
