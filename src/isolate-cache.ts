import { env } from 'cloudflare:workers'
import { isolate } from './lib/isolate'
import type { Tool } from '@modelcontextprotocol/server'
import bundledPermissions from './generated/spec/permissions.json.txt'
import bundledProducts from './generated/spec/products.json.txt'
import { SKILLS_MANIFEST_KEY, SkillsManifest, skillFileKey } from './skills/types'
import type { Skill, SkillFile } from './skills/types'
import { FEEDBACK_TOOL_NAMES } from './tools/feedback-tools'

/**
 * In-isolate cache for the two spec artifacts this Worker reads,
 * `products.json` and `permissions.json`, which ship in its bundle; for the
 * tool list the forge tools service serves (`search` runs in the service, so
 * this Worker never loads `spec.json`); and for the skills the scheduled
 * handler writes to R2 (the manifest and files).
 *
 * The MCP worker isolate stays warm across requests, so without this every
 * call re-read them. The spec changes only with a deploy, so its artifacts are
 * parsed once per isolate. The tool list and the skills are loaded over I/O
 * and reloaded hourly.
 */

const TTL_MS = 60 * 60 * 1000 // 1 hour

/** An artifact loaded once per isolate and refreshed hourly. */
function artifact<T>(load: () => Promise<T>) {
  return isolate.value(load, { ttlMs: TTL_MS })
}

/** The text of the spec artifacts this Worker reads. */
export interface SpecArtifacts {
  readonly products: string
  readonly permissions: string
}

/**
 * The pinned spec's artifacts, which `scripts/generate-tools.ts` writes
 * with the generated tools. They are text modules, so bundling them costs a
 * string until something reads them.
 */
const BUNDLED: SpecArtifacts = { products: bundledProducts, permissions: bundledPermissions }

let specArtifacts = BUNDLED

/**
 * Reads the spec artifacts from `artifacts`, or from the bundle again without
 * them, and empties the cache. For tests, which serve fixtures.
 */
export function setSpecArtifacts(artifacts?: SpecArtifacts): void {
  specArtifacts = artifacts ?? BUNDLED
  isolate.resetAll()
}

/**
 * Each operation's accepted permissions by path template and method, as
 * `permissions.json` lists them, in the spec's `x-api-token-group`: any one
 * is enough. Operations without permissions are listed too, so a request
 * still finds its template.
 */
export type PermissionPaths = Record<
  string,
  Record<string, { 'x-api-token-group'?: Array<string> }>
>

const permissionPaths = isolate.lazy(
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The pinned release ships this generated JSON shape.
  (): PermissionPaths => JSON.parse(specArtifacts.permissions) as PermissionPaths
)

/** Every operation's accepted permissions, for explaining a refused `execute` request. */
export function getPermissionPaths(): PermissionPaths {
  return permissionPaths()
}

/** Parses a forge listing, leaving out the tools our feedback tools replace, once per load. */
function parseForgeToolList(json: string): Array<Tool> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The pinned release ships this generated JSON shape.
  const tools = JSON.parse(json) as Array<Tool>
  return tools.filter((tool) => !FEEDBACK_TOOL_NAMES.has(tool.name))
}

const forgeToolList = artifact(async (): Promise<Array<Tool>> =>
  parseForgeToolList(await env.FORGE_TOOLS.listJson())
)

const forgeToolListWithOutput = artifact(async (): Promise<Array<Tool>> =>
  parseForgeToolList(await env.FORGE_TOOLS.listJson({ outputSchema: true }))
)

/**
 * The generated tools (`?codemode=false`) as
 * `tools/list` sends them, from the forge tools service. The service sends one
 * JSON string, which is parsed here once per isolate: decoding ~3,000 nested
 * objects over RPC costs every `tools/list` hundreds of milliseconds of CPU.
 * Tools named like one of our feedback tools are left out (`FEEDBACK_TOOL_NAMES`).
 *
 * @param outputSchema - Include each tool's generated output schema, a
 *   separate listing that is loaded only when asked for.
 */
export function getForgeToolList({ outputSchema = false } = {}): Promise<Array<Tool>> {
  return outputSchema ? forgeToolListWithOutput.get() : forgeToolList.get()
}

const products = isolate.lazy(
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The pinned release ships this generated JSON shape.
  (): Array<string> => JSON.parse(specArtifacts.products) as Array<string>
)

/** The product list backing the `search` tool description. */
export function getProducts(): Array<string> {
  return products()
}

/** The synced skills, indexed for `skills/get` and `resources/read`. */
export interface SkillsIndex {
  readonly skills: ReadonlyArray<Skill>
  readonly skillsByUri: ReadonlyMap<string, Skill>
  readonly filesByUri: ReadonlyMap<string, SkillFile>
}

const skills = artifact(async (): Promise<SkillsIndex> => {
  const object = await env.SPEC_BUCKET.get(SKILLS_MANIFEST_KEY)
  const entries = object ? SkillsManifest.parse(await object.json()).skills : []
  return {
    skills: entries.map((entry) => entry.skill),
    skillsByUri: new Map(entries.map((entry) => [entry.skill.uri, entry.skill])),
    filesByUri: new Map(entries.flatMap((entry) => entry.files.map((file) => [file.uri, file])))
  }
})

/**
 * The skills manifest written by the sync. Empty until the first sync,
 * which the Skills extension allows: hosts must not read an empty listing as
 * proof that a server has no skills.
 */
export function getSkills(): Promise<SkillsIndex> {
  return skills.get()
}

/**
 * Skill file bytes by R2 key. Files are content-addressed and never change, so
 * they need no TTL; the cap only bounds memory. The whole catalog is a few MB.
 */
const skillFileBytes = isolate.map<string, Uint8Array>({
  maxSize: 16 * 1024 * 1024,
  sizeOf: (bytes) => bytes.byteLength
})

/**
 * The bytes of one skill file, which always match `file.digest`.
 *
 * @throws If R2 no longer holds them, which only happens when a manifest
 *   cached here is older than the sync's retention window.
 */
export async function readSkillFile(file: SkillFile): Promise<Uint8Array> {
  const key = skillFileKey(file.digest)
  const hit = skillFileBytes.get(key)
  if (hit) {
    return hit
  }

  const object = await env.SPEC_BUCKET.get(key)
  if (!object) {
    skills.reset()
    throw new Error(`Skill file ${file.uri} is missing from R2; reload the skill entry`)
  }
  return skillFileBytes.set(key, new Uint8Array(await object.arrayBuffer()))
}
