import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { SkillCatalog, SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import type {
  Skill,
  SkillCacheScope,
  SkillCatalogOptions,
  SkillFiles,
  SkillReadResult,
  SkillResourceEntry,
  SkillSource,
  SkillSourceOptions,
  SkillWarning
} from '@modelcontextprotocol/server/ext/skills'

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
const CURSOR_PATTERN = /^[1-9]\d*$/
const DEFAULT_TTL_MS = 5 * 60 * 1000
const DEFAULT_MAX_MEMORY_BYTES = 16 * 1024 * 1024
const DEFAULT_PAGE_SIZE = 100
const DEFAULT_PUT_CONCURRENCY = 16
const MAX_DELETE_BATCH = 1000
const DEFAULT_IMMUTABLE_CACHE_HINT_TTL_MS = 60 * 60 * 1000

const MIME_TYPES = new Map<string, string>([
  ['md', 'text/markdown'],
  ['markdown', 'text/markdown'],
  ['txt', 'text/plain'],
  ['json', 'application/json'],
  ['yaml', 'application/yaml'],
  ['yml', 'application/yaml'],
  ['sh', 'text/x-shellscript'],
  ['py', 'text/x-python'],
  ['js', 'text/javascript'],
  ['mjs', 'text/javascript'],
  ['ts', 'text/typescript'],
  ['html', 'text/html'],
  ['css', 'text/css'],
  ['csv', 'text/csv'],
  ['xml', 'application/xml'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['pdf', 'application/pdf']
])

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true })

/** Minimal R2 object body shape needed to read manifests and skill blobs. */
export interface R2SkillsObjectBody {
  json<T = unknown>(): Promise<T>
  arrayBuffer(): Promise<ArrayBuffer>
}

/** Minimal read-only R2 bucket shape accepted by {@link r2Skills}. */
export interface R2SkillsBucket {
  get(key: string): Promise<R2SkillsObjectBody | null>
}

/** Minimal R2 list page shape used by {@link syncSkillsToR2}. */
export interface R2SkillsListResult {
  readonly objects: ReadonlyArray<{ readonly key: string }>
  readonly truncated: boolean
  readonly cursor?: string | undefined
}

/** Minimal read-write R2 bucket shape accepted by {@link syncSkillsToR2}. */
export interface R2SkillsWritableBucket extends R2SkillsBucket {
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: { readonly httpMetadata?: { readonly contentType?: string } }
  ): Promise<object | null | void>
  list(options?: {
    readonly prefix?: string
    readonly cursor?: string
  }): Promise<R2SkillsListResult>
  delete(keys: string | Array<string>): Promise<void>
}

/** Metadata for one served skill file in an {@link R2SkillsManifest}. */
export interface R2SkillFile {
  readonly uri: string
  readonly mimeType: string
  readonly digest: string
  /** `'text'` files are served as UTF-8 `text`, `'base64'` as binary bytes. */
  readonly encoding: 'text' | 'base64'
}

/** One skill entry and its served file metadata in an {@link R2SkillsManifest}. */
export interface R2SkillManifestEntry {
  readonly skill: Skill
  readonly files: ReadonlyArray<R2SkillFile>
}

/** Optional provenance metadata recorded in an {@link R2SkillsManifest}. */
export interface R2SkillsManifestSource {
  readonly repository: string
  readonly commit: string | null
}

/**
 * Precomputed skills manifest stored in R2 alongside content-addressed blobs
 * (`<blobsPrefix><sha256 hex>`). Compatible with the v2 manifest schema.
 */
export interface R2SkillsManifest {
  readonly version: 2
  readonly source?: R2SkillsManifestSource | undefined
  readonly syncedAt: string
  readonly skills: ReadonlyArray<R2SkillManifestEntry>
}

/** Options for {@link buildSkillsManifest}. */
export interface BuildSkillsManifestOptions extends SkillCatalogOptions {
  readonly source?: R2SkillsManifestSource | undefined
  readonly now?: Date | undefined
}

/** Result of {@link buildSkillsManifest}. */
export interface BuiltSkillsManifest {
  readonly manifest: R2SkillsManifest
  /** Raw bytes keyed by full digest (`sha256:<64 hex chars>`). */
  readonly blobs: ReadonlyMap<string, Uint8Array>
}

/** Options for {@link syncSkillsToR2}. */
export interface SyncSkillsToR2Options extends BuildSkillsManifestOptions {
  /** R2 object key where the manifest JSON is stored (e.g. `'skills/manifest.json'`). */
  readonly manifestKey: string
  /** R2 key prefix for content-addressed file blobs (e.g. `'skills/files/'`). */
  readonly blobsPrefix: string
  /** Maximum concurrent `bucket.put()` calls. Defaults to `16`. */
  readonly concurrency?: number | undefined
  /**
   * Keep blobs referenced by the previous manifest so warm isolates finish
   * serving in-flight reads before their TTL expires. Defaults to `true`.
   */
  readonly retainPrevious?: boolean | undefined
  /**
   * Delete unreferenced `<blobsPrefix><sha256>` blobs after writing the manifest.
   * Defaults to `true` when updating an existing manifest, and `false` on the
   * first sync to a new `manifestKey` so deploy-pinned manifests sharing a
   * `blobsPrefix` do not delete each other's blobs. Pass `false` whenever
   * multiple manifests share `blobsPrefix`.
   */
  readonly prune?: boolean | undefined
  /** Refuse to write a manifest with zero skills. Defaults to `true`. */
  readonly rejectEmpty?: boolean | undefined
}

/** Summary of changes applied by {@link syncSkillsToR2}. */
export interface SyncSkillsToR2Result {
  readonly changed: boolean
  readonly changedSkills: ReadonlyArray<string>
  readonly filesWritten: number
  readonly filesDeleted: number
  readonly manifest: R2SkillsManifest
}

/** Options for {@link r2Skills}. */
export interface R2SkillsOptions {
  /** R2 bucket binding, or a getter returning it (e.g. `() => env.SKILLS_BUCKET` via `cloudflare:workers`). */
  readonly bucket: R2SkillsBucket | (() => R2SkillsBucket)
  /** R2 object key of the precomputed manifest JSON (e.g. `'skills/manifest.json'`). */
  readonly manifestKey: string
  /** R2 key prefix for content-addressed file blobs (e.g. `'skills/files/'`). */
  readonly blobsPrefix: string
  /**
   * How long an isolate caches the parsed manifest before re-reading R2, in ms.
   * Defaults to `5 * 60 * 1000` (5 minutes). Pass `Infinity` for immutable
   * deploy-pinned manifests.
   */
  readonly ttlMs?: number | undefined
  /**
   * Maximum bytes of immutable skill file blobs to keep in an in-isolate LRU
   * cache. Defaults to `16 * 1024 * 1024` (16 MiB). Set to `0` to disable
   * in-memory blob caching so every `resources/read` reads directly from R2.
   */
  readonly maxMemoryBytes?: number | undefined
  /** Entries per `skills/list` page: a positive integer or `Infinity`. Defaults to `100`. */
  readonly pageSize?: number | undefined
  /** Base URI served by this extension (e.g. `'skill://acme/'`). Defaults to `'skill://'`. */
  readonly baseUri?: string | undefined
  /**
   * Cache hint advertised on SEP-2640 responses (`2026-07-28`).
   * Defaults to `{ ttlMs: finiteTtlMs, cacheScope: 'public' }`.
   */
  readonly cacheHint?: { readonly ttlMs: number; readonly cacheScope: SkillCacheScope } | undefined
  /** Where non-fatal warnings go. Defaults to `console.warn`. */
  readonly onWarning?: ((warning: SkillWarning) => void) | undefined
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Runtime validation of untrusted JSON manifests.
function isRecord(value: unknown): value is { [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function assertNonEmptyKey(name: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RangeError(`${name} must be a non-empty string`)
  }
}

function normalizeBlobsPrefix(prefix: string): string {
  if (typeof prefix !== 'string') {
    throw new RangeError('blobsPrefix must be a string')
  }
  if (prefix === '') {
    return ''
  }
  return prefix.endsWith('/') ? prefix : `${prefix}/`
}

function blobKey(normalizedPrefix: string, digest: string): string {
  return `${normalizedPrefix}${digest.slice('sha256:'.length)}`
}

function assertValidPageSize(pageSize: number | undefined): number {
  const value = pageSize ?? DEFAULT_PAGE_SIZE
  if (value !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new RangeError(
      `r2Skills pageSize must be a positive integer or Infinity (got ${String(value)})`
    )
  }
  return value
}

function assertValidTtlMs(ttlMs: number | undefined): number {
  const value = ttlMs ?? DEFAULT_TTL_MS
  if (value !== Number.POSITIVE_INFINITY && (!Number.isFinite(value) || value < 0)) {
    throw new RangeError(
      `r2Skills ttlMs must be a non-negative number or Infinity (got ${String(value)})`
    )
  }
  return value
}

function assertValidMaxMemoryBytes(maxMemoryBytes: number | undefined): number {
  const value = maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `r2Skills maxMemoryBytes must be a non-negative integer (got ${String(value)})`
    )
  }
  return value
}

function assertValidConcurrency(concurrency: number | undefined): number {
  const value = concurrency ?? DEFAULT_PUT_CONCURRENCY
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(
      `syncSkillsToR2 concurrency must be a positive integer (got ${String(value)})`
    )
  }
  return value
}

function skillsRoot(prefix = ''): string {
  const parts = prefix.split('/').filter((part) => part !== '' && part !== '.')
  return `skill://${parts.map((part) => `${encodeURIComponent(part)}/`).join('')}`
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return undefined
  }
}

function mimeTypeFor(path: string, isText: boolean): string {
  const slash = path.lastIndexOf('/')
  const name = slash >= 0 ? path.slice(slash + 1) : path
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return MIME_TYPES.get(ext) ?? (isText ? 'text/plain' : 'application/octet-stream')
}

function relativePathFromUri(uri: string, root: string): string {
  if (!uri.startsWith(root)) {
    throw new Error(`Skill resource URI ${uri} does not start with ${root}`)
  }
  return uri
    .slice(root.length)
    .split('/')
    .map((segment) => decodeURIComponent(segment))
    .join('/')
}

function parseManifest(raw: unknown): R2SkillsManifest {
  if (!isRecord(raw)) {
    throw new Error('Invalid R2 skills manifest: expected a JSON object')
  }
  if (raw.version !== 2) {
    throw new Error(`Invalid R2 skills manifest: unsupported version ${String(raw.version)}`)
  }
  if (typeof raw.syncedAt !== 'string') {
    throw new Error('Invalid R2 skills manifest: syncedAt must be a string')
  }

  let source: R2SkillsManifestSource | undefined
  if (raw.source !== undefined) {
    if (
      !isRecord(raw.source) ||
      typeof raw.source.repository !== 'string' ||
      (raw.source.commit !== null && typeof raw.source.commit !== 'string')
    ) {
      throw new Error('Invalid R2 skills manifest: invalid source metadata')
    }
    source = { repository: raw.source.repository, commit: raw.source.commit }
  }

  if (!Array.isArray(raw.skills)) {
    throw new Error('Invalid R2 skills manifest: skills must be an array')
  }

  const skills: Array<R2SkillManifestEntry> = []
  const seenSkillUris = new Set<string>()
  const seenFileUris = new Set<string>()
  for (const entry of raw.skills) {
    if (!isRecord(entry) || !isRecord(entry.skill) || !Array.isArray(entry.files)) {
      throw new Error('Invalid R2 skills manifest: malformed skill entry')
    }
    const { skill: rawSkill, files: rawFiles } = entry
    if (
      typeof rawSkill.uri !== 'string' ||
      !isRecord(rawSkill.frontmatter) ||
      typeof rawSkill.frontmatter.name !== 'string' ||
      typeof rawSkill.frontmatter.description !== 'string' ||
      !Array.isArray(rawSkill.resources)
    ) {
      throw new Error('Invalid R2 skills manifest: malformed skill metadata')
    }
    if (seenSkillUris.has(rawSkill.uri)) {
      throw new Error(`Invalid R2 skills manifest: duplicate skill URI ${rawSkill.uri}`)
    }
    seenSkillUris.add(rawSkill.uri)

    const resources: Array<SkillResourceEntry> = []
    for (const res of rawSkill.resources) {
      if (
        !isRecord(res) ||
        typeof res.uri !== 'string' ||
        typeof res.digest !== 'string' ||
        !DIGEST_PATTERN.test(res.digest) ||
        typeof res.size !== 'number' ||
        !Number.isSafeInteger(res.size) ||
        res.size < 0
      ) {
        throw new Error('Invalid R2 skills manifest: malformed skill resource entry')
      }
      resources.push({ uri: res.uri, digest: res.digest, size: res.size })
    }

    const files: Array<R2SkillFile> = []
    for (const file of rawFiles) {
      if (
        !isRecord(file) ||
        typeof file.uri !== 'string' ||
        typeof file.mimeType !== 'string' ||
        typeof file.digest !== 'string' ||
        !DIGEST_PATTERN.test(file.digest) ||
        (file.encoding !== 'text' && file.encoding !== 'base64')
      ) {
        throw new Error('Invalid R2 skills manifest: malformed skill file entry')
      }
      if (seenFileUris.has(file.uri)) {
        throw new Error(`Invalid R2 skills manifest: duplicate file URI ${file.uri}`)
      }
      seenFileUris.add(file.uri)
      files.push({
        uri: file.uri,
        mimeType: file.mimeType,
        digest: file.digest,
        encoding: file.encoding
      })
    }

    const skill: Skill = {
      uri: rawSkill.uri,
      frontmatter: {
        ...rawSkill.frontmatter,
        name: rawSkill.frontmatter.name,
        description: rawSkill.frontmatter.description
      },
      resources
    }
    skills.push({ skill, files })
  }

  return source === undefined
    ? { version: 2, syncedAt: raw.syncedAt, skills }
    : { version: 2, source, syncedAt: raw.syncedAt, skills }
}

/**
 * Validate skills from a {@link SkillFiles} adapter and produce an
 * {@link R2SkillsManifest} plus content-addressed file blobs keyed by digest.
 */
export async function buildSkillsManifest(
  files: SkillFiles,
  options: BuildSkillsManifestOptions = {}
): Promise<BuiltSkillsManifest> {
  const { source, now = new Date(), ...catalogOptions } = options
  const bytesByPath = new Map<string, Uint8Array>()
  const recordingFiles: SkillFiles = {
    list: (dir) => files.list(dir),
    async read(path) {
      const bytes = await files.read(path)
      bytesByPath.set(path, bytes)
      return bytes
    }
  }

  const catalog = await SkillCatalog.load(recordingFiles, {
    ...catalogOptions,
    strict: catalogOptions.strict ?? true
  })

  const root = skillsRoot(catalogOptions.prefix)
  const entries: Array<R2SkillManifestEntry> = []
  const blobs = new Map<string, Uint8Array>()

  for (const skill of catalog.entries) {
    if (!Array.isArray(skill.resources)) {
      continue
    }
    const skillFiles: Array<R2SkillFile> = []
    for (const resource of skill.resources) {
      const relPath = relativePathFromUri(resource.uri, root)
      const bytes = bytesByPath.get(relPath) ?? (await files.read(relPath))
      const isText = decodeUtf8(bytes) !== undefined
      skillFiles.push({
        uri: resource.uri,
        mimeType: mimeTypeFor(relPath, isText),
        digest: resource.digest,
        encoding: isText ? 'text' : 'base64'
      })
      if (!blobs.has(resource.digest)) {
        blobs.set(resource.digest, bytes)
      }
    }
    entries.push({ skill, files: skillFiles })
  }

  const manifest: R2SkillsManifest =
    source === undefined
      ? { version: 2, syncedAt: now.toISOString(), skills: entries }
      : { version: 2, source, syncedAt: now.toISOString(), skills: entries }

  return { manifest, blobs }
}

function diffSkills(
  before: ReadonlyArray<R2SkillManifestEntry>,
  after: ReadonlyArray<R2SkillManifestEntry>
): Array<string> {
  const beforeByUri = new Map(before.map((entry) => [entry.skill.uri, JSON.stringify(entry)]))
  const afterByUri = new Map(after.map((entry) => [entry.skill.uri, JSON.stringify(entry)]))
  const names = new Set<string>()
  for (const { skill } of [...before, ...after]) {
    if (beforeByUri.get(skill.uri) !== afterByUri.get(skill.uri)) {
      names.add(skill.frontmatter.name)
    }
  }
  return [...names].toSorted(compareCodeUnits)
}

async function readStoredManifest(
  bucket: R2SkillsBucket,
  manifestKey: string,
  onWarning?: (warning: SkillWarning) => void
): Promise<R2SkillsManifest | undefined> {
  const object = await bucket.get(manifestKey)
  if (!object) {
    return undefined
  }
  // Read body outside try/catch so transient R2 I/O failures abort the sync
  // rather than silently disabling previous-manifest blob retention.
  const rawBytes = new Uint8Array(await object.arrayBuffer())
  try {
    return parseManifest(JSON.parse(utf8.decode(rawBytes)))
  } catch (error) {
    const message = `Ignoring unreadable previous skills manifest: ${error instanceof Error ? error.message : String(error)}`
    if (onWarning !== undefined) {
      onWarning({ path: manifestKey, message })
    } else {
      console.warn(message)
    }
    return undefined
  }
}

function isManagedBlobKey(normalizedPrefix: string, key: string): boolean {
  if (!key.startsWith(normalizedPrefix)) {
    return false
  }
  return SHA256_HEX_PATTERN.test(key.slice(normalizedPrefix.length))
}

async function listStoredKeys(
  bucket: R2SkillsWritableBucket,
  prefix: string
): Promise<Set<string>> {
  const keys = new Set<string>()
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  do {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor })
    for (const object of page.objects) {
      keys.add(object.key)
    }
    if (!page.truncated) {
      cursor = undefined
    } else {
      if (page.cursor === undefined || seenCursors.has(page.cursor)) {
        throw new Error('R2 bucket.list() truncated without advancing cursor')
      }
      seenCursors.add(page.cursor)
      cursor = page.cursor
    }
  } while (cursor !== undefined)
  return keys
}

/**
 * Sync skills into R2 using content-addressed blobs and a precomputed manifest:
 *
 * 1. Builds and validates the manifest from `files`.
 * 2. Skips writes when no skill entry changed and every referenced blob exists.
 * 3. Uploads only blobs R2 does not already hold.
 * 4. Writes `manifestKey` after all referenced blobs exist.
 * 5. Deletes unreferenced content-addressed blobs (`<blobsPrefix><sha256 hex>`),
 *    retaining the previous manifest's blobs by default so warm isolates finish
 *    in-flight reads. Unrelated keys under `blobsPrefix` are never deleted.
 *
 * Callers should serialize concurrent syncs and space updates further apart
 * than `r2Skills`'s `ttlMs` so warm isolates do not outlive the 1-generation
 * retention window.
 */
export async function syncSkillsToR2(
  bucket: R2SkillsWritableBucket,
  files: SkillFiles,
  options: SyncSkillsToR2Options
): Promise<SyncSkillsToR2Result> {
  const {
    manifestKey,
    blobsPrefix,
    concurrency: rawConcurrency,
    retainPrevious = true,
    prune,
    rejectEmpty = true,
    ...buildOptions
  } = options

  assertNonEmptyKey('manifestKey', manifestKey)
  const normalizedPrefix = normalizeBlobsPrefix(blobsPrefix)
  const concurrency = assertValidConcurrency(rawConcurrency)

  const { manifest, blobs } = await buildSkillsManifest(files, buildOptions)
  if (rejectEmpty && manifest.skills.length === 0) {
    throw new Error('Refusing to sync an empty skills manifest (pass rejectEmpty: false to allow)')
  }

  const previous = await readStoredManifest(bucket, manifestKey, buildOptions.onWarning)
  const changedSkills = diffSkills(previous?.skills ?? [], manifest.skills)
  const stored = await listStoredKeys(bucket, normalizedPrefix)
  const missing = [...blobs].filter(([digest]) => !stored.has(blobKey(normalizedPrefix, digest)))

  if (previous !== undefined && changedSkills.length === 0 && missing.length === 0) {
    return {
      changed: false,
      changedSkills: [],
      filesWritten: 0,
      filesDeleted: 0,
      manifest: previous
    }
  }

  for (let index = 0; index < missing.length; index += concurrency) {
    await Promise.all(
      missing
        .slice(index, index + concurrency)
        .map(([digest, bytes]) => bucket.put(blobKey(normalizedPrefix, digest), bytes))
    )
  }

  if (previous !== undefined && changedSkills.length === 0) {
    return {
      changed: true,
      changedSkills: [],
      filesWritten: missing.length,
      filesDeleted: 0,
      manifest: previous
    }
  }

  await bucket.put(manifestKey, JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' }
  })

  const shouldPrune = prune ?? previous !== undefined
  let filesDeleted = 0
  if (shouldPrune) {
    const referenced = new Set<string>()
    const retained = retainPrevious && previous !== undefined ? [manifest, previous] : [manifest]
    for (const m of retained) {
      for (const entry of m.skills) {
        for (const file of entry.files) {
          referenced.add(blobKey(normalizedPrefix, file.digest))
        }
      }
    }

    const unreferenced = [...stored].filter(
      (key) =>
        key !== manifestKey && isManagedBlobKey(normalizedPrefix, key) && !referenced.has(key)
    )
    for (let index = 0; index < unreferenced.length; index += MAX_DELETE_BATCH) {
      await bucket.delete(unreferenced.slice(index, index + MAX_DELETE_BATCH))
    }
    filesDeleted = unreferenced.length
  }

  return {
    changed: true,
    changedSkills,
    filesWritten: missing.length,
    filesDeleted,
    manifest
  }
}

interface R2SkillsIndex {
  readonly skills: ReadonlyArray<Skill>
  readonly skillsByUri: ReadonlyMap<string, Skill>
  readonly filesByUri: ReadonlyMap<string, R2SkillFile>
}

const EMPTY_INDEX: R2SkillsIndex = {
  skills: [],
  skillsByUri: new Map(),
  filesByUri: new Map()
}

function createBlobLru(maxBytes: number) {
  const entries = new Map<string, Uint8Array>()
  let totalBytes = 0

  return {
    get(key: string): Uint8Array | undefined {
      const hit = entries.get(key)
      if (hit === undefined) {
        return undefined
      }
      entries.delete(key)
      entries.set(key, hit)
      return hit
    },
    set(key: string, bytes: Uint8Array): Uint8Array {
      if (maxBytes === 0 || bytes.byteLength > maxBytes) {
        return bytes
      }
      const existing = entries.get(key)
      if (existing !== undefined) {
        totalBytes -= existing.byteLength
        entries.delete(key)
      }
      while (totalBytes + bytes.byteLength > maxBytes) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) {
          break
        }
        const oldestBytes = entries.get(oldest)
        entries.delete(oldest)
        if (oldestBytes !== undefined) {
          totalBytes -= oldestBytes.byteLength
        }
      }
      entries.set(key, bytes)
      totalBytes += bytes.byteLength
      return bytes
    }
  }
}

/**
 * Create a manifest-backed {@link SkillsExtension} that serves Agent Skills
 * from an R2 bucket with content-addressed file blobs.
 *
 * - `skills/list` and `skills/get` read only the precomputed manifest JSON
 *   (cached per isolate for `ttlMs`, default 5 minutes).
 * - `resources/read` lazily fetches immutable file bytes by SHA-256 digest and
 *   caches them in a bounded in-isolate LRU (`maxMemoryBytes`, default 16 MiB;
 *   set to `0` to read directly from R2 on every request).
 * - If a blob referenced by a cached manifest is no longer in R2, the cached
 *   manifest is evicted so the next request reloads the latest manifest.
 */
export function r2Skills(options: R2SkillsOptions): SkillsExtension {
  assertNonEmptyKey('manifestKey', options.manifestKey)
  const normalizedPrefix = normalizeBlobsPrefix(options.blobsPrefix)
  const ttlMs = assertValidTtlMs(options.ttlMs)
  const maxMemoryBytes = assertValidMaxMemoryBytes(options.maxMemoryBytes)
  const pageSize = assertValidPageSize(options.pageSize)
  const { bucket } = options
  const getBucket: () => R2SkillsBucket = typeof bucket === 'function' ? bucket : () => bucket

  let cached: { readonly index: R2SkillsIndex; readonly expiresAt: number } | undefined
  const blobCache = createBlobLru(maxMemoryBytes)

  async function loadManifest(): Promise<R2SkillsIndex> {
    const now = Date.now()
    if (cached !== undefined && now < cached.expiresAt) {
      return cached.index
    }

    const object = await getBucket().get(options.manifestKey)
    let index: R2SkillsIndex
    if (!object) {
      index = EMPTY_INDEX
    } else {
      const manifest = parseManifest(await object.json())
      const sortedEntries = [...manifest.skills].toSorted((a, b) =>
        compareCodeUnits(a.skill.uri, b.skill.uri)
      )
      index = {
        skills: sortedEntries.map((entry) => entry.skill),
        skillsByUri: new Map(sortedEntries.map((entry) => [entry.skill.uri, entry.skill])),
        filesByUri: new Map(
          sortedEntries.flatMap((entry) => entry.files.map((file) => [file.uri, file] as const))
        )
      }
    }

    if (ttlMs > 0 && (object !== null || Number.isFinite(ttlMs))) {
      const expiresAt = Number.isFinite(ttlMs) ? Date.now() + ttlMs : Number.POSITIVE_INFINITY
      cached = { index, expiresAt }
    } else {
      cached = undefined
    }
    return index
  }

  const source: SkillSource = {
    async list({ cursor }) {
      const { skills } = await loadManifest()
      if (pageSize === Number.POSITIVE_INFINITY || skills.length <= pageSize) {
        if (cursor !== undefined) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown cursor')
        }
        return { skills: [...skills] }
      }

      let offset = 0
      if (cursor !== undefined) {
        if (!CURSOR_PATTERN.test(cursor)) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown cursor')
        }
        offset = Number.parseInt(cursor, 10)
        if (!Number.isSafeInteger(offset) || offset >= skills.length || offset % pageSize !== 0) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown cursor')
        }
      }

      const slice = skills.slice(offset, offset + pageSize)
      const nextOffset = offset + slice.length
      return nextOffset < skills.length
        ? { skills: slice, nextCursor: String(nextOffset) }
        : { skills: slice }
    },

    async get(uri) {
      return (await loadManifest()).skillsByUri.get(uri)
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const index = await loadManifest()
      const file = index.filesByUri.get(uri)
      if (file === undefined) {
        return undefined
      }

      const key = blobKey(normalizedPrefix, file.digest)
      let bytes = blobCache.get(key)
      if (bytes === undefined) {
        const object = await getBucket().get(key)
        if (!object) {
          if (cached?.index === index) {
            cached = undefined
          }
          throw new Error(`Skill file ${uri} is missing from R2; reload the skill entry`)
        }
        bytes = blobCache.set(key, new Uint8Array(await object.arrayBuffer()))
      }

      return file.encoding === 'text'
        ? { text: utf8.decode(bytes), mimeType: file.mimeType }
        : { bytes, mimeType: file.mimeType }
    },

    async listResources() {
      const { skills } = await loadManifest()
      return skills.map((skill) => ({
        uri: skill.uri,
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
        mimeType: 'text/markdown'
      }))
    }
  }

  const cacheHint = options.cacheHint ?? {
    ttlMs: Number.isFinite(ttlMs) ? ttlMs : DEFAULT_IMMUTABLE_CACHE_HINT_TTL_MS,
    cacheScope: 'public' as const
  }

  const extensionOptions: SkillSourceOptions = {
    source,
    cacheHint
  }
  if (options.baseUri !== undefined) {
    extensionOptions.baseUri = options.baseUri
  }
  if (options.onWarning !== undefined) {
    extensionOptions.onWarning = options.onWarning
  }

  return new SkillsExtension(extensionOptions)
}
