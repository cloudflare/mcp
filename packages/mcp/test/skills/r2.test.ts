import { describe, expect, it } from 'vitest'
import { SkillsExtension, r2SkillFiles } from '../../src/beta/skills/index.js'
import type {
  R2BucketLike,
  R2ListOptionsLike,
  R2ObjectLike,
  R2ObjectsLike
} from '../../src/beta/skills/index.js'

const encoder = new TextEncoder()

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? encoder.encode(value) : value
}

function createMockR2Bucket(
  entries: Readonly<Record<string, string | Uint8Array>>,
  options: { readonly pageLimit?: number } = {}
): R2BucketLike {
  const store = new Map<string, Uint8Array>(
    Object.entries(entries).map(([key, value]) => [key, toBytes(value)])
  )
  const pageLimit = options.pageLimit ?? 1000

  return {
    async list(listOptions: R2ListOptionsLike = {}): Promise<R2ObjectsLike> {
      const prefix = listOptions.prefix ?? ''
      const delimiter = listOptions.delimiter
      const matchedKeys = [...store.keys()].filter((k) => k.startsWith(prefix)).toSorted()

      const items: Array<{ readonly kind: 'object' | 'prefix'; readonly value: string }> = []
      const seenPrefixes = new Set<string>()
      for (const key of matchedKeys) {
        if (delimiter !== undefined && key !== prefix) {
          const rest = key.slice(prefix.length)
          const idx = rest.indexOf(delimiter)
          if (idx !== -1) {
            const sub = `${prefix}${rest.slice(0, idx + delimiter.length)}`
            if (!seenPrefixes.has(sub)) {
              seenPrefixes.add(sub)
              items.push({ kind: 'prefix', value: sub })
            }
            continue
          }
        }
        items.push({ kind: 'object', value: key })
      }

      const start = listOptions.cursor === undefined ? 0 : Number.parseInt(listOptions.cursor, 10)
      const slice = items.slice(start, start + pageLimit)
      const next = start + pageLimit
      const truncated = next < items.length

      const objects: Array<R2ObjectLike> = []
      const delimitedPrefixes: Array<string> = []
      for (const item of slice) {
        if (item.kind === 'object') {
          objects.push({ key: item.value })
        } else {
          delimitedPrefixes.push(item.value)
        }
      }

      return {
        objects,
        delimitedPrefixes,
        truncated,
        cursor: truncated ? String(next) : undefined
      }
    },

    async get(key: string) {
      const bytes = store.get(key)
      if (!bytes) {
        return null
      }
      const copy = bytes.slice()
      return {
        async arrayBuffer() {
          return copy.buffer
        }
      }
    }
  }
}

describe('r2SkillFiles', () => {
  it('lists directories and reads text and binary files across paginated R2 responses', async () => {
    const binary = new Uint8Array([0, 1, 2, 128, 255])
    const bucket = createMockR2Bucket(
      {
        'skills/': '',
        'skills/a-skill/': '',
        'skills/z-skill/SKILL.md': '---\nname: z-skill\ndescription: Last skill\n---\n# Z\n',
        'skills/a-skill/SKILL.md': '---\nname: a-skill\ndescription: First skill\n---\n# A\n',
        'skills/a-skill/references/guide.md': '# Guide\n',
        'skills/a-skill/sample.bin': binary,
        'other/ignored.txt': 'ignored'
      },
      { pageLimit: 1 }
    )

    const files = r2SkillFiles(bucket)
    const rootEntries = await files.list('')
    expect(rootEntries).toEqual([
      { name: 'a-skill', kind: 'directory' },
      { name: 'z-skill', kind: 'directory' }
    ])

    const aEntries = await files.list('a-skill')
    expect(aEntries).toEqual([
      { name: 'SKILL.md', kind: 'file' },
      { name: 'references', kind: 'directory' },
      { name: 'sample.bin', kind: 'file' }
    ])

    expect(await files.read('a-skill/sample.bin')).toEqual(binary)

    const catalog = await SkillsExtension.load(files, { strict: true })
    expect(catalog.entries.map((s) => s.uri)).toEqual([
      'skill://a-skill/SKILL.md',
      'skill://z-skill/SKILL.md'
    ])
  })

  it('supports empty prefix (bucket root) and nested release prefixes', async () => {
    const rootBucket = createMockR2Bucket({
      'triage/SKILL.md': '---\nname: triage\ndescription: Triage\n---\n# Triage\n'
    })
    const rootCatalog = await SkillsExtension.load(r2SkillFiles(rootBucket, ''), { strict: true })
    expect(rootCatalog.entries.map((s) => s.uri)).toEqual(['skill://triage/SKILL.md'])

    const nestedBucket = createMockR2Bucket({
      'releases/v1/triage/SKILL.md': '---\nname: triage\ndescription: Triage\n---\n# Triage\n'
    })
    const nestedCatalog = await SkillsExtension.load(r2SkillFiles(nestedBucket, 'releases/v1'), {
      strict: true
    })
    expect(nestedCatalog.entries.map((s) => s.uri)).toEqual(['skill://triage/SKILL.md'])
  })

  it('rejects invalid paths, traversal attempts, and missing files', async () => {
    const bucket = createMockR2Bucket({})
    expect(() => r2SkillFiles(bucket, '../escape')).toThrow(/Invalid R2 skill path/)
    expect(() => r2SkillFiles(bucket, String.raw`a\b`)).toThrow(/Invalid R2 skill path/)

    const files = r2SkillFiles(bucket)
    await expect(files.list('../escape')).rejects.toThrow(/Invalid R2 skill path/)
    await expect(files.read('a//b')).rejects.toThrow(/Invalid R2 skill path/)
    await expect(files.read('missing/SKILL.md')).rejects.toThrow(/Missing R2 skill file/)
  })

  it('detects stalled pagination, missing cursor, out-of-prefix keys, bad prefixes, and collisions', async () => {
    const stalledBucket: R2BucketLike = {
      async list() {
        return {
          objects: [{ key: 'skills/a.txt' }],
          delimitedPrefixes: [],
          truncated: true,
          cursor: 'same'
        }
      },
      async get() {
        return null
      }
    }
    await expect(r2SkillFiles(stalledBucket).list('')).rejects.toThrow(/stalled/i)

    const missingCursorBucket: R2BucketLike = {
      async list() {
        return {
          objects: [{ key: 'skills/a.txt' }],
          delimitedPrefixes: [],
          truncated: true,
          cursor: undefined
        }
      },
      async get() {
        return null
      }
    }
    await expect(r2SkillFiles(missingCursorBucket).list('')).rejects.toThrow(/stalled/i)

    const outOfPrefixBucket: R2BucketLike = {
      async list() {
        return {
          objects: [{ key: 'other/a.txt' }],
          delimitedPrefixes: [],
          truncated: false
        }
      },
      async get() {
        return null
      }
    }
    await expect(r2SkillFiles(outOfPrefixBucket).list('')).rejects.toThrow(
      /Unexpected R2 skill key/
    )

    const badSubdirBucket: R2BucketLike = {
      async list() {
        return {
          objects: [],
          delimitedPrefixes: ['skills/no-trailing-slash'],
          truncated: false
        }
      },
      async get() {
        return null
      }
    }
    await expect(r2SkillFiles(badSubdirBucket).list('')).rejects.toThrow(
      /Unexpected R2 skill prefix/
    )

    const collisionBucket: R2BucketLike = {
      async list() {
        return {
          objects: [{ key: 'skills/foo' }],
          delimitedPrefixes: ['skills/foo/'],
          truncated: false
        }
      },
      async get() {
        return null
      }
    }
    await expect(r2SkillFiles(collisionBucket).list('')).rejects.toThrow(/Unexpected R2 skill key/)
  })
})
