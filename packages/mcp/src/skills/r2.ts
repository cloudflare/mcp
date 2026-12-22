import type { SkillFileEntry, SkillFiles } from '@modelcontextprotocol/server/ext/skills'

/** Minimal object entry returned by an R2 bucket listing. */
export interface R2ObjectLike {
  readonly key: string
}

/** Minimal object body returned by an R2 bucket read. */
export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>
}

/** Minimal paginated listing result returned by an R2 bucket. */
export interface R2ObjectsLike {
  readonly objects: ReadonlyArray<R2ObjectLike>
  readonly delimitedPrefixes: ReadonlyArray<string>
  readonly truncated: boolean
  readonly cursor?: string | undefined
}

/** Minimal listing options accepted by an R2 bucket. */
export interface R2ListOptionsLike {
  readonly prefix?: string
  readonly delimiter?: string
  readonly cursor?: string
}

/**
 * Structural subset of Cloudflare Workers' `R2Bucket` needed by
 * {@link r2SkillFiles}. Accepts any real `R2Bucket` binding without requiring
 * `@cloudflare/workers-types`.
 */
export interface R2BucketLike {
  list(options?: R2ListOptionsLike): Promise<R2ObjectsLike>
  get(key: string): Promise<R2ObjectBodyLike | null>
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function relativePath(path: string): string {
  if (
    path.includes('\\') ||
    path.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error(`Invalid R2 skill path: ${path}`)
  }
  return path
}

function normalizePrefix(prefix: string): string {
  if (prefix === '') {
    return ''
  }
  const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  if (trimmed === '') {
    throw new Error(`Invalid R2 skill path: ${prefix}`)
  }
  return `${relativePath(trimmed)}/`
}

/**
 * Creates a {@link SkillFiles} storage adapter backed by a Cloudflare R2 bucket.
 *
 * Use a dedicated, immutable key prefix for each published catalog release so
 * listings and file reads stay consistent while a catalog is loaded.
 *
 * @param bucket An R2 bucket binding (or compatible structural object).
 * @param prefix Key prefix holding skill directories. Defaults to `'skills/'`.
 *   Pass `''` to read from the bucket root.
 */
export function r2SkillFiles(bucket: R2BucketLike, prefix = 'skills/'): SkillFiles {
  const root = normalizePrefix(prefix)

  return {
    async list(dir: string): Promise<Array<SkillFileEntry>> {
      const base = dir === '' ? root : `${root}${relativePath(dir)}/`
      const children = new Map<string, SkillFileEntry>()

      function add(key: string, kind: 'file' | 'directory'): void {
        if (!key.startsWith(base)) {
          throw new Error(`Unexpected R2 skill key: ${key}`)
        }
        const name = relativePath(key.slice(base.length))
        const existing = children.get(name)
        if (name.includes('/') || (existing !== undefined && existing.kind !== kind)) {
          throw new Error(`Unexpected R2 skill key: ${key}`)
        }
        children.set(name, { name, kind })
      }

      const seen = new Set<string>()
      let cursor: string | undefined
      for (;;) {
        const listOptions: R2ListOptionsLike =
          cursor === undefined
            ? { prefix: base, delimiter: '/' }
            : { prefix: base, delimiter: '/', cursor }
        const page = await bucket.list(listOptions)
        for (const { key } of page.objects) {
          if (key !== base) {
            add(key, 'file')
          }
        }
        for (const subdir of page.delimitedPrefixes) {
          if (!subdir.endsWith('/')) {
            throw new Error(`Unexpected R2 skill prefix: ${subdir}`)
          }
          add(subdir.slice(0, -1), 'directory')
        }
        if (!page.truncated) {
          return [...children.values()].toSorted((a, b) => compareCodeUnits(a.name, b.name))
        }
        if (!page.cursor || seen.has(page.cursor)) {
          throw new Error('R2 listing stalled')
        }
        seen.add(page.cursor)
        cursor = page.cursor
      }
    },

    async read(path: string): Promise<Uint8Array> {
      const object = await bucket.get(`${root}${relativePath(path)}`)
      if (!object) {
        throw new Error(`Missing R2 skill file: ${path}`)
      }
      return new Uint8Array(await object.arrayBuffer())
    }
  }
}
