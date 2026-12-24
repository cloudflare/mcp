import type { SkillFileEntry, SkillFiles } from '@modelcontextprotocol/server/ext/skills'

/** Byte range `[offset, length]` of one file inside a packed `ArrayBuffer`. */
export type PackedSkillSpan = readonly [offset: number, length: number]

/**
 * Nested directory tree mapping each entry name to either a `[offset, length]`
 * byte span (file) or a child directory tree.
 */
export interface PackedSkillTree {
  readonly [name: string]: PackedSkillSpan | PackedSkillTree
}

function isSpan(node: PackedSkillSpan | PackedSkillTree): node is PackedSkillSpan {
  return Array.isArray(node)
}

function lookup(
  tree: PackedSkillTree,
  path: string
): PackedSkillSpan | PackedSkillTree | undefined {
  if (path === '') {
    return tree
  }
  let current: PackedSkillSpan | PackedSkillTree = tree
  for (const segment of path.split('/')) {
    if (segment === '' || isSpan(current) || !Object.hasOwn(current, segment)) {
      return undefined
    }
    const next: PackedSkillSpan | PackedSkillTree | undefined = current[segment]
    if (next === undefined) {
      return undefined
    }
    current = next
  }
  return current
}

/**
 * A {@link SkillFiles} adapter backed by a single contiguous `ArrayBuffer` and
 * a nested directory lookup tree. Each `read(path)` returns a zero-copy
 * `Uint8Array` view directly into `buffer`.
 */
export function packedSkillFiles(buffer: ArrayBuffer, tree: PackedSkillTree): SkillFiles {
  return {
    async list(dir: string): Promise<Array<SkillFileEntry>> {
      const node = lookup(tree, dir)
      if (node === undefined || isSpan(node)) {
        if (dir === '') {
          return []
        }
        throw new Error(`no such directory: ${dir}`)
      }
      return Object.entries(node).map(([name, entry]) => ({
        name,
        kind: isSpan(entry) ? 'file' : 'directory'
      }))
    },
    async read(path: string): Promise<Uint8Array> {
      const node = lookup(tree, path)
      if (node === undefined || !isSpan(node)) {
        throw new Error(`no such file: ${path}`)
      }
      const [offset, length] = node
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        offset + length > buffer.byteLength
      ) {
        throw new RangeError(`Invalid packed skill span for ${path}`)
      }
      return new Uint8Array(buffer, offset, length)
    }
  }
}
