import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from '../../src/index.js'
import {
  buildSkillsManifest,
  memorySkillFiles,
  r2Skills,
  syncSkillsToR2
} from '../../src/skills/index.js'
import type {
  R2SkillsListResult,
  R2SkillsManifest,
  R2SkillsObjectBody,
  R2SkillsWritableBucket
} from '../../src/skills/index.js'
import { BINARY_SAMPLE, post2026, postJson, sampleFiles } from './helpers.js'

interface FakeR2Bucket extends R2SkillsWritableBucket {
  readonly store: Map<string, Uint8Array>
  readonly getCalls: Array<string>
  readonly putCalls: Array<{ readonly key: string; readonly contentType?: string | undefined }>
  readonly deleteCalls: Array<string>
}

function createFakeR2Bucket(): FakeR2Bucket {
  const store = new Map<string, Uint8Array>()
  const getCalls: Array<string> = []
  const putCalls: Array<{ readonly key: string; readonly contentType?: string | undefined }> = []
  const deleteCalls: Array<string> = []
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  return {
    store,
    getCalls,
    putCalls,
    deleteCalls,
    get(key: string): Promise<R2SkillsObjectBody | null> {
      getCalls.push(key)
      const bytes = store.get(key)
      if (bytes === undefined) {
        return Promise.resolve(null)
      }
      const copy = new Uint8Array(bytes)
      return Promise.resolve({
        json<T = unknown>() {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Fake R2ObjectBody.json matches the generic R2 signature in tests.
          return Promise.resolve(JSON.parse(decoder.decode(copy)) as T)
        },
        arrayBuffer() {
          return Promise.resolve(
            copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)
          )
        }
      })
    },
    put(
      key: string,
      value: string | ArrayBuffer | ArrayBufferView,
      options?: { readonly httpMetadata?: { readonly contentType?: string } }
    ): Promise<void> {
      putCalls.push({ key, contentType: options?.httpMetadata?.contentType })
      let bytes: Uint8Array
      if (typeof value === 'string') {
        bytes = encoder.encode(value)
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(
          value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        )
      } else {
        bytes = new Uint8Array(value.slice(0))
      }
      store.set(key, bytes)
      return Promise.resolve()
    },
    list(options?: {
      readonly prefix?: string
      readonly cursor?: string
    }): Promise<R2SkillsListResult> {
      const prefix = options?.prefix ?? ''
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).toSorted()
      return Promise.resolve({
        objects: keys.map((key) => ({ key })),
        truncated: false
      })
    },
    delete(keys: string | Array<string>): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const key of list) {
        deleteCalls.push(key)
        store.delete(key)
      }
      return Promise.resolve()
    }
  }
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Test helper for inspecting untyped JSON-RPC responses.
function asRecord(value: unknown): { [key: string]: unknown } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected object, got ${typeof value}`)
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- Narrowed immediately above.
  return value as { [key: string]: unknown }
}

function asArray(value: unknown): ReadonlyArray<unknown> {
  if (!Array.isArray(value)) {
    throw new Error(`Expected array, got ${typeof value}`)
  }
  return value
}

function asString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string, got ${typeof value}`)
  }
  return value
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

afterEach(() => {
  vi.useRealTimers()
})

describe('buildSkillsManifest', () => {
  it('builds a v2 manifest with text and binary file entries and content-addressed blobs', async () => {
    const now = new Date('2026-12-23T17:00:00.000Z')
    const { manifest, blobs } = await buildSkillsManifest(sampleFiles(), {
      source: { repository: 'cloudflare/skills', commit: 'abc123' },
      now
    })

    expect(manifest.version).toBe(2)
    expect(manifest.syncedAt).toBe('2026-12-23T17:00:00.000Z')
    expect(manifest.source).toEqual({ repository: 'cloudflare/skills', commit: 'abc123' })
    expect(manifest.skills.map((entry) => entry.skill.frontmatter.name)).toEqual([
      'release-notes',
      'triage'
    ])

    const releaseEntry = manifest.skills[0]
    expect(releaseEntry).toBeDefined()
    const binFile = releaseEntry?.files.find((f) => f.uri.endsWith('/sample.bin'))
    expect(binFile).toMatchObject({
      mimeType: 'application/octet-stream',
      encoding: 'base64'
    })
    expect(binFile?.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(blobs.get(binFile?.digest ?? '')).toEqual(BINARY_SAMPLE)

    const mdFile = releaseEntry?.files.find((f) => f.uri.endsWith('/SKILL.md'))
    expect(mdFile).toMatchObject({
      mimeType: 'text/markdown',
      encoding: 'text'
    })
    expect(blobs.size).toBe(4)
  })

  it('supports organizational URI prefix', async () => {
    const { manifest } = await buildSkillsManifest(sampleFiles(), { prefix: 'acme/docs' })
    expect(manifest.skills[0]?.skill.uri).toBe('skill://acme/docs/release-notes/SKILL.md')
  })
})

describe('syncSkillsToR2', () => {
  it('writes blobs before manifest, skips unchanged syncs, and retains previous generation blobs', async () => {
    const bucket = createFakeR2Bucket()
    const opts = { manifestKey: 'skills/manifest.json', blobsPrefix: 'skills/files/' }

    const first = await syncSkillsToR2(bucket, sampleFiles(), opts)
    expect(first.changed).toBe(true)
    expect(first.changedSkills).toEqual(['release-notes', 'triage'])
    expect(first.filesWritten).toBe(4)
    expect(first.filesDeleted).toBe(0)

    const lastPut = bucket.putCalls.at(-1)
    expect(lastPut).toEqual({ key: 'skills/manifest.json', contentType: 'application/json' })

    const putCountBefore = bucket.putCalls.length
    const second = await syncSkillsToR2(bucket, sampleFiles(), opts)
    expect(second.changed).toBe(false)
    expect(second.filesWritten).toBe(0)
    expect(second.filesDeleted).toBe(0)
    expect(bucket.putCalls.length).toBe(putCountBefore)

    const updatedV2 = memorySkillFiles({
      'triage/SKILL.md': '---\nname: triage\ndescription: Triage v2\n---\n# Triage v2\n'
    })
    const third = await syncSkillsToR2(bucket, updatedV2, opts)
    expect(third.changed).toBe(true)
    expect(third.changedSkills).toEqual(['release-notes', 'triage'])
    expect(third.filesWritten).toBe(1)
    expect(third.filesDeleted).toBe(0)

    const updatedV3 = memorySkillFiles({
      'triage/SKILL.md': '---\nname: triage\ndescription: Triage v3\n---\n# Triage v3\n'
    })
    const fourth = await syncSkillsToR2(bucket, updatedV3, opts)
    expect(fourth.changed).toBe(true)
    expect(fourth.filesWritten).toBe(1)
    expect(fourth.filesDeleted).toBe(4)
  })

  it('deletes unreferenced blobs immediately when retainPrevious is false', async () => {
    const bucket = createFakeR2Bucket()
    const opts = {
      manifestKey: 'skills/manifest.json',
      blobsPrefix: 'skills/files',
      retainPrevious: false
    }

    await syncSkillsToR2(bucket, sampleFiles(), opts)
    const v2 = await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'triage/SKILL.md': '---\nname: triage\ndescription: Only triage\n---\n# Triage\n'
      }),
      opts
    )
    expect(v2.filesWritten).toBe(1)
    expect(v2.filesDeleted).toBe(4)
  })

  it('refuses empty manifests by default and never deletes manifestKey if under blobsPrefix', async () => {
    const bucket = createFakeR2Bucket()
    await expect(
      syncSkillsToR2(bucket, memorySkillFiles({}), {
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/'
      })
    ).rejects.toThrow(/empty skills manifest/)

    await syncSkillsToR2(bucket, sampleFiles(), {
      manifestKey: 'skills/manifest.json',
      blobsPrefix: 'skills/',
      retainPrevious: false
    })
    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'triage/SKILL.md': '---\nname: triage\ndescription: Updated\n---\n# Updated\n'
      }),
      {
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/',
        retainPrevious: false
      }
    )
    expect(bucket.store.has('skills/manifest.json')).toBe(true)
  })

  it('handles paginated bucket.list() and rejects stalled cursors', async () => {
    const base = createFakeR2Bucket()
    const opts = { manifestKey: 'm.json', blobsPrefix: 'b/' }
    await syncSkillsToR2(base, sampleFiles(), opts)

    const stalledBucket: R2SkillsWritableBucket = {
      ...base,
      list: () => Promise.resolve({ objects: [], truncated: true, cursor: 'stuck' })
    }
    await expect(
      syncSkillsToR2(
        stalledBucket,
        memorySkillFiles({
          'triage/SKILL.md': '---\nname: triage\ndescription: Changed\n---\n# Changed\n'
        }),
        opts
      )
    ).rejects.toThrow(/truncated without advancing cursor/)
  })
})

describe('r2Skills', () => {
  it('serves skills/list, skills/get, resources/list, and resources/read (text and binary) end-to-end', async () => {
    const bucket = createFakeR2Bucket()
    await syncSkillsToR2(bucket, sampleFiles(), {
      manifestKey: 'skills/manifest.json',
      blobsPrefix: 'skills/files/'
    })
    bucket.getCalls.length = 0

    const server = createServer({
      name: 'r2-test',
      version: '1.0.0',
      skills: r2Skills({
        bucket: () => bucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/',
        pageSize: 1
      })
    })

    const page1Res = await post2026(server, 'skills/list')
    expect(page1Res.status).toBe(200)
    const page1 = asRecord(asRecord(page1Res.body).result)
    expect(asArray(page1.skills)).toHaveLength(1)
    expect(page1.nextCursor).toBe('1')
    expect(page1.ttlMs).toBe(5 * 60 * 1000)
    expect(page1.cacheScope).toBe('public')

    const page2Res = await post2026(server, 'skills/list', { cursor: '1' })
    const page2 = asRecord(asRecord(page2Res.body).result)
    expect(asArray(page2.skills)).toHaveLength(1)
    expect(page2.nextCursor).toBeUndefined()

    const badCursor = await post2026(server, 'skills/list', { cursor: '99' })
    expect(asRecord(asRecord(badCursor.body).error).code).toBe(-32_602)

    const getRes = await post2026(server, 'skills/get', { uri: 'skill://triage/SKILL.md' })
    expect(asRecord(asRecord(getRes.body).result).skill).toBeDefined()

    const listResourcesRes = await post2026(server, 'resources/list')
    const resources = asArray(asRecord(asRecord(listResourcesRes.body).result).resources)
    expect(resources.map((r) => asString(asRecord(r).uri))).toEqual([
      'skill://release-notes/SKILL.md',
      'skill://triage/SKILL.md'
    ])
    expect(bucket.getCalls).toEqual(['skills/manifest.json'])

    const textRes = await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    const textContents = asArray(asRecord(asRecord(textRes.body).result).contents)
    const firstText = asRecord(textContents[0])
    expect(firstText.mimeType).toBe('text/markdown')
    expect(asString(firstText.text)).toContain('# Triage')

    const binRes = await post2026(server, 'resources/read', {
      uri: 'skill://release-notes/sample.bin'
    })
    const binContents = asArray(asRecord(asRecord(binRes.body).result).contents)
    const firstBin = asRecord(binContents[0])
    expect(firstBin.mimeType).toBe('application/octet-stream')
    expect(decodeBase64(asString(firstBin.blob))).toEqual(BINARY_SAMPLE)

    const getsBeforeCachedRead = bucket.getCalls.length
    await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    expect(bucket.getCalls.length).toBe(getsBeforeCachedRead)

    const legacyRes = await postJson(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'skills/list',
      params: {}
    })
    const legacyResult = asRecord(asRecord(legacyRes.body).result)
    expect(legacyResult.ttlMs).toBeUndefined()
    expect(legacyResult.cacheScope).toBeUndefined()
  })

  it('reloads manifest after ttlMs while keeping v1 blobs readable without torn reads before expiry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T17:00:00.000Z'))

    const bucket = createFakeR2Bucket()
    const syncOpts = { manifestKey: 'skills/manifest.json', blobsPrefix: 'skills/files/' }
    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'triage/SKILL.md': '---\nname: triage\ndescription: Version 1\n---\n# Body V1\n'
      }),
      syncOpts
    )

    const server = createServer({
      name: 'r2-live',
      version: '1.0.0',
      skills: r2Skills({
        bucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/',
        ttlMs: 5 * 60 * 1000
      })
    })

    const list1 = await post2026(server, 'skills/list')
    const skills1 = asArray(asRecord(asRecord(list1.body).result).skills)
    expect(asRecord(asRecord(skills1[0]).frontmatter).description).toBe('Version 1')

    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'triage/SKILL.md': '---\nname: triage\ndescription: Version 2\n---\n# Body V2\n'
      }),
      syncOpts
    )

    const readV1 = await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    const contentsV1 = asArray(asRecord(asRecord(readV1.body).result).contents)
    expect(asString(asRecord(contentsV1[0]).text)).toContain('# Body V1')

    vi.advanceTimersByTime(5 * 60 * 1000 + 1)
    const list2 = await post2026(server, 'skills/list')
    const skills2 = asArray(asRecord(asRecord(list2.body).result).skills)
    expect(asRecord(asRecord(skills2[0]).frontmatter).description).toBe('Version 2')

    const readV2 = await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    const contentsV2 = asArray(asRecord(asRecord(readV2.body).result).contents)
    expect(asString(asRecord(contentsV2[0]).text)).toContain('# Body V2')
  })

  it('evicts cached manifest when a referenced blob is missing so the next request recovers', async () => {
    const bucket = createFakeR2Bucket()
    const syncOpts = {
      manifestKey: 'skills/manifest.json',
      blobsPrefix: 'skills/files/',
      retainPrevious: false
    }
    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'triage/SKILL.md': '---\nname: triage\ndescription: V1\n---\n# V1\n'
      }),
      syncOpts
    )

    const server = createServer({
      name: 'r2-recover',
      version: '1.0.0',
      skills: r2Skills({
        bucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/',
        ttlMs: 60 * 60 * 1000
      })
    })

    await post2026(server, 'skills/list')

    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'triage/SKILL.md': '---\nname: triage\ndescription: V2\n---\n# V2\n'
      }),
      syncOpts
    )

    const failed = await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    expect(asRecord(failed.body).error).toBeDefined()

    const recovered = await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    const contents = asArray(asRecord(asRecord(recovered.body).result).contents)
    expect(asString(asRecord(contents[0]).text)).toContain('# V2')
  })

  it('supports maxMemoryBytes: 0 (no in-memory blob cache) and LRU eviction under tight cap', async () => {
    const bucket = createFakeR2Bucket()
    await syncSkillsToR2(bucket, sampleFiles(), {
      manifestKey: 'skills/manifest.json',
      blobsPrefix: 'skills/files/'
    })

    const uncached = createServer({
      name: 'r2-uncached',
      version: '1.0.0',
      skills: r2Skills({
        bucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/',
        maxMemoryBytes: 0
      })
    })
    await post2026(uncached, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    const countAfterFirst = bucket.getCalls.length
    await post2026(uncached, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    expect(bucket.getCalls.length).toBe(countAfterFirst + 1)

    const tightBucket = createFakeR2Bucket()
    await syncSkillsToR2(tightBucket, sampleFiles(), {
      manifestKey: 'skills/manifest.json',
      blobsPrefix: 'skills/files/'
    })
    const lruServer = createServer({
      name: 'r2-lru',
      version: '1.0.0',
      skills: r2Skills({
        bucket: tightBucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/',
        maxMemoryBytes: 120
      })
    })
    await post2026(lruServer, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    await post2026(lruServer, 'resources/read', { uri: 'skill://release-notes/SKILL.md' })
    const getsAfterBoth = tightBucket.getCalls.length
    await post2026(lruServer, 'resources/read', { uri: 'skill://release-notes/SKILL.md' })
    expect(tightBucket.getCalls.length).toBe(getsAfterBoth)
    await post2026(lruServer, 'resources/read', { uri: 'skill://triage/SKILL.md' })
    expect(tightBucket.getCalls.length).toBe(getsAfterBoth + 1)
  })

  it('serves an empty catalog before first sync and supports immutable ttlMs: Infinity', async () => {
    const bucket = createFakeR2Bucket()
    const server = createServer({
      name: 'r2-empty',
      version: '1.0.0',
      skills: r2Skills({
        bucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/',
        ttlMs: Number.POSITIVE_INFINITY
      })
    })

    const res1 = await post2026(server, 'skills/list')
    expect(asRecord(asRecord(res1.body).result).skills).toEqual([])
    expect(asRecord(asRecord(res1.body).result).ttlMs).toBe(60 * 60 * 1000)

    await post2026(server, 'skills/list')
    expect(bucket.getCalls).toEqual(['skills/manifest.json'])
  })

  it('sees live R2 updates when composed with a static skills source', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T17:00:00.000Z'))

    const bucket = createFakeR2Bucket()
    const syncOpts = { manifestKey: 'skills/manifest.json', blobsPrefix: 'skills/files/' }
    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'remote-v1/SKILL.md': '---\nname: remote-v1\ndescription: Remote v1\n---\n# V1\n'
      }),
      syncOpts
    )

    const staticFiles = memorySkillFiles({
      'local/SKILL.md': '---\nname: local\ndescription: Local skill\n---\n# Local\n'
    })

    const server = createServer({
      name: 'composed-r2',
      version: '1.0.0',
      sources: [
        { skills: staticFiles },
        {
          skills: r2Skills({
            bucket,
            manifestKey: 'skills/manifest.json',
            blobsPrefix: 'skills/files/',
            ttlMs: 5 * 60 * 1000
          })
        }
      ]
    })

    const list1 = await post2026(server, 'skills/list')
    const names1 = asArray(asRecord(asRecord(list1.body).result).skills).map((s) =>
      asString(asRecord(asRecord(s).frontmatter).name)
    )
    expect(names1).toEqual(['local', 'remote-v1'])

    await syncSkillsToR2(
      bucket,
      memorySkillFiles({
        'remote-v2/SKILL.md': '---\nname: remote-v2\ndescription: Remote v2\n---\n# V2\n'
      }),
      syncOpts
    )

    vi.advanceTimersByTime(5 * 60 * 1000 + 1)
    const list2 = await post2026(server, 'skills/list')
    const names2 = asArray(asRecord(asRecord(list2.body).result).skills).map((s) =>
      asString(asRecord(asRecord(s).frontmatter).name)
    )
    expect(names2).toEqual(['local', 'remote-v2'])
  })

  it('rejects malformed manifests without caching failure and validates options eagerly', async () => {
    const bucket = createFakeR2Bucket()
    await bucket.put('skills/manifest.json', JSON.stringify({ version: 1, skills: [] }))

    expect(() => r2Skills({ bucket, manifestKey: '', blobsPrefix: 'skills/files/' })).toThrow(
      RangeError
    )
    expect(() => r2Skills({ bucket, manifestKey: 'm.json', blobsPrefix: 'b/', ttlMs: -1 })).toThrow(
      RangeError
    )
    expect(() =>
      r2Skills({ bucket, manifestKey: 'm.json', blobsPrefix: 'b/', maxMemoryBytes: -1 })
    ).toThrow(RangeError)
    expect(() =>
      r2Skills({ bucket, manifestKey: 'm.json', blobsPrefix: 'b/', pageSize: 0 })
    ).toThrow(RangeError)

    const server = createServer({
      name: 'r2-bad',
      version: '1.0.0',
      skills: r2Skills({
        bucket,
        manifestKey: 'skills/manifest.json',
        blobsPrefix: 'skills/files/'
      })
    })

    const bad = await post2026(server, 'skills/list')
    expect(asRecord(bad.body).error).toBeDefined()

    const valid: R2SkillsManifest = {
      version: 2,
      syncedAt: '2026-12-23T17:00:00.000Z',
      skills: []
    }
    await bucket.put('skills/manifest.json', JSON.stringify(valid))
    const ok = await post2026(server, 'skills/list')
    expect(asRecord(asRecord(ok.body).result).skills).toEqual([])
  })
})
