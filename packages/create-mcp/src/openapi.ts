import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { isUrl } from './options.js'

type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | JsonObject

interface JsonObject {
  readonly [key: string]: JsonValue | undefined
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query']

/** An operation that becomes a tool. */
export interface Operation {
  readonly method: string
  readonly path: string
  readonly operationId: string | undefined
}

/** An OpenAPI document copied into a new project. */
export interface OpenApiDocument {
  /** Where it came from, as given: a path or URL. */
  readonly source: string
  /** Its file name under `src/`: `openapi.json` or `openapi.yaml`. */
  readonly fileName: 'openapi.json' | 'openapi.yaml'
  readonly contents: string
  /** The API's base URL, from the document's first server. */
  readonly baseUrl: string | undefined
  /** Whether `baseUrl` comes from where the document was downloaded, as its server URL is relative or missing. */
  readonly baseUrlInferred: boolean
  /** Its operations, without the deprecated ones, which new projects leave out. */
  readonly operations: ReadonlyArray<Operation>
  /** Files and URLs its `$ref`s name, which `@cloudflare/mcp` doesn't resolve. */
  readonly externalRefs: ReadonlyArray<string>
}

/**
 * Reads an OpenAPI 3.x or Swagger 2.0 document from a path (relative to
 * `cwd`) or an http(s) URL. Throws when it can't be read or isn't one.
 */
export async function loadOpenApi(
  source: string,
  cwd: string,
  send: typeof fetch = fetch
): Promise<OpenApiDocument> {
  const contents = isUrl(source) ? await download(source, send) : await readLocal(source, cwd)
  return parseOpenApi(source, contents)
}

async function download(url: string, send: typeof fetch): Promise<string> {
  let response: Response
  try {
    response = await send(url, {
      headers: { accept: 'application/json, application/yaml, text/yaml, */*' },
      signal: AbortSignal.timeout(30_000)
    })
  } catch (error) {
    throw new Error(`Couldn't download ${url}: ${messageOf(error)}`, { cause: error })
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Couldn't download ${url}: ${response.status} ${response.statusText}`)
  }
  return response.text()
}

async function readLocal(path: string, cwd: string): Promise<string> {
  try {
    return await readFile(resolve(cwd, path), 'utf8')
  } catch (error) {
    throw new Error(`Couldn't read ${path}: ${messageOf(error)}`, { cause: error })
  }
}

/** Checks that `contents` is an OpenAPI or Swagger document, and reads what a project needs from it. */
export function parseOpenApi(source: string, contents: string): OpenApiDocument {
  const text = contents.replace(/^\uFEFF/, '')
  const isJson = text.trimStart().startsWith('{')
  let document: unknown
  try {
    // The options @cloudflare/mcp's own parser uses.
    document = isJson ? JSON.parse(text) : parseYaml(text, { merge: true, maxAliasCount: 10_000 })
  } catch (error) {
    throw new Error(`${source} is not valid ${isJson ? 'JSON' : 'YAML'}: ${messageOf(error)}`, {
      cause: error
    })
  }
  if (!isJsonObject(document) || (!('openapi' in document) && !('swagger' in document))) {
    throw new Error(`${source} is not an OpenAPI document: it has no "openapi" or "swagger" field`)
  }
  return {
    source,
    fileName: isJson ? 'openapi.json' : 'openapi.yaml',
    contents: text,
    ...readBaseUrl(document, isUrl(source) ? source : undefined),
    operations: readOperations(document),
    externalRefs: readExternalRefs(document)
  }
}

/**
 * The first server's URL. One that is relative, or missing, is relative to
 * where the document was downloaded from, as OpenAPI and Swagger define.
 */
function readBaseUrl(
  document: JsonObject,
  downloadedFrom: string | undefined
): Pick<OpenApiDocument, 'baseUrl' | 'baseUrlInferred'> {
  const server = 'swagger' in document ? swaggerServer(document) : openApiServer(document)
  // A server URL with {variables} needs them filled in first.
  if (server === undefined || server.includes('{')) {
    return { baseUrl: undefined, baseUrlInferred: false }
  }
  const absolute = isUrl(server)
  if (!URL.canParse(server, downloadedFrom)) {
    return { baseUrl: undefined, baseUrlInferred: false }
  }
  const url = new URL(server, downloadedFrom)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { baseUrl: undefined, baseUrlInferred: false }
  }
  return { baseUrl: url.href.replace(/\/$/, ''), baseUrlInferred: !absolute }
}

function openApiServer({ servers }: JsonObject): string | undefined {
  if (!Array.isArray(servers) || servers.length === 0) {
    return '/'
  }
  const first: unknown = servers[0]
  return isJsonObject(first) && typeof first.url === 'string' ? first.url : undefined
}

function swaggerServer({ host, basePath, schemes }: JsonObject): string {
  const path = typeof basePath === 'string' ? basePath : '/'
  if (typeof host !== 'string') {
    return path
  }
  const scheme = Array.isArray(schemes) && typeof schemes[0] === 'string' ? schemes[0] : 'https'
  return `${scheme}://${host}${path}`
}

function readOperations({ paths }: JsonObject): Array<Operation> {
  const operations: Array<Operation> = []
  for (const [path, item] of Object.entries(isJsonObject(paths) ? paths : {})) {
    if (!isJsonObject(item)) {
      continue
    }
    for (const method of METHODS) {
      const operation = item[method]
      if (isJsonObject(operation) && operation.deprecated !== true) {
        const { operationId } = operation
        operations.push({
          method,
          path,
          operationId: typeof operationId === 'string' ? operationId : undefined
        })
      }
    }
  }
  return operations
}

/** The files and URLs `$ref`s name outside the document. */
function readExternalRefs(document: JsonObject): Array<string> {
  const found = new Set<string>()
  // YAML aliases can make a value appear many times, or contain itself.
  const seen = new Set<object>()
  const pending: Array<unknown> = [document]
  while (pending.length > 0) {
    const value = pending.pop()
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      continue
    }
    seen.add(value)
    if ('$ref' in value && typeof value.$ref === 'string' && !value.$ref.startsWith('#')) {
      found.add(value.$ref.split('#', 1)[0] ?? value.$ref)
    }
    const children: ReadonlyArray<unknown> = Object.values(value)
    pending.push(...children)
  }
  return [...found].toSorted()
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
