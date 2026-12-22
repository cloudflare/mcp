import { describe, expect, it } from 'vitest'
import { SkillsExtension, r2SkillFiles } from '../../src/skills/index.js'
import type { R2ObjectsLike } from '../../src/skills/index.js'
import { createMockR2Bucket } from './helpers.js'

function scriptedPages(...pages: Array<Partial<R2ObjectsLike>>) {
  return r2SkillFiles({
    async list() {
      const page = pages.shift()
      if (!page) {
        throw new Error('Unexpected extra page')
      }
      return { objects: [], delimitedPrefixes: [], truncated: false, ...page }
    },
    async get() {
      return null
    }
  })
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
    expect(await files.list('')).toEqual([
      { name: 'a-skill', kind: 'directory' },
      { name: 'z-skill', kind: 'directory' }
    ])
    expect(await files.list('a-skill')).toEqual([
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

  it('rejects invalid prefixes, path traversal, and missing files', async () => {
    const bucket = createMockR2Bucket({})
    expect(() => r2SkillFiles(bucket, '/')).toThrow('Invalid R2 skill path: /')
    expect(() => r2SkillFiles(bucket, '../escape')).toThrow(/Invalid R2 skill path/)
    expect(() => r2SkillFiles(bucket, String.raw`a\b`)).toThrow(/Invalid R2 skill path/)

    const files = r2SkillFiles(bucket)
    await expect(files.list('../escape')).rejects.toThrow(/Invalid R2 skill path/)
    await expect(files.read('a//b')).rejects.toThrow(/Invalid R2 skill path/)
    await expect(files.read('missing/SKILL.md')).rejects.toThrow(/Missing R2 skill file/)
  })

  it.each([
    { label: 'missing', cursors: [undefined] },
    { label: 'repeated', cursors: ['same', 'same'] },
    { label: 'cyclic', cursors: ['A', 'B', 'A'] }
  ])('rejects $label cursors', async ({ cursors }) => {
    const files = scriptedPages(...cursors.map((cursor) => ({ truncated: true, cursor })))
    await expect(files.list('')).rejects.toThrow(/R2 listing stalled/)
  })

  it('rejects out-of-prefix keys', async () => {
    const files = scriptedPages({ objects: [{ key: 'other/a.txt' }] })
    await expect(files.list('')).rejects.toThrow(/Unexpected R2 skill key/)
  })
  it('rejects malformed prefixes', async () => {
    const files = scriptedPages({ delimitedPrefixes: ['skills/no-trailing-slash'] })
    await expect(files.list('')).rejects.toThrow(/Unexpected R2 skill prefix/)
  })
  it('rejects file/directory collisions', async () => {
    const files = scriptedPages({
      objects: [{ key: 'skills/foo' }],
      delimitedPrefixes: ['skills/foo/']
    })
    await expect(files.list('')).rejects.toThrow(/Unexpected R2 skill key/)
  })
})
