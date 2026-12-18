import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isUrl } from './options.js'

type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | JsonObject

interface JsonObject {
  readonly [key: string]: JsonValue | undefined
}

/** An OpenAPI document copied into a new project. */
export interface OpenApiDocument {
  /** Where it came from, as given: a path or URL. */
  readonly source: string
  /** Its file name under `src/`: `openapi.json` or `openapi.yaml`. */
  readonly fileName: 'openapi.json' | 'openapi.yaml'
  readonly contents: string
  /** The API's base URL from the document's first server, when it names an absolute one. */
  readonly baseUrl: string | undefined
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
  if (text.trimStart().startsWith('{')) {
    let document: unknown
    try {
      document = JSON.parse(text)
    } catch (error) {
      throw new Error(`${source} is not valid JSON: ${messageOf(error)}`, { cause: error })
    }
    if (!isJsonObject(document) || (!('openapi' in document) && !('swagger' in document))) {
      throw new Error(
        `${source} is not an OpenAPI document: it has no "openapi" or "swagger" field`
      )
    }
    return { source, fileName: 'openapi.json', contents: text, baseUrl: jsonBaseUrl(document) }
  }
  if (!/^["']?(?:openapi|swagger)["']?\s*:/m.test(text)) {
    throw new Error(`${source} is not an OpenAPI document: it has no "openapi" or "swagger" field`)
  }
  return { source, fileName: 'openapi.yaml', contents: text, baseUrl: yamlBaseUrl(text) }
}

function jsonBaseUrl(document: JsonObject): string | undefined {
  const { servers, host, basePath, schemes } = document
  if (Array.isArray(servers)) {
    const first: unknown = servers[0]
    return isJsonObject(first) && typeof first.url === 'string' ? absolute(first.url) : undefined
  }
  if (typeof host === 'string') {
    const scheme = Array.isArray(schemes) && typeof schemes[0] === 'string' ? schemes[0] : 'https'
    return absolute(`${scheme}://${host}${typeof basePath === 'string' ? basePath : ''}`)
  }
  return undefined
}

// A best effort without a YAML parser: the first server's URL in block style,
// or Swagger's top-level host and basePath.
function yamlBaseUrl(text: string): string | undefined {
  const server = /^servers:\s*\n(?:\s*#.*\n)*\s*-\s*url:\s*["']?([^"'\s#]+)/m.exec(text)
  if (server?.[1]) {
    return absolute(server[1])
  }
  const host = /^host:\s*["']?([^"'\s#]+)/m.exec(text)?.[1]
  if (host) {
    const basePath = /^basePath:\s*["']?([^"'\s#]+)/m.exec(text)?.[1] ?? ''
    const scheme = /^schemes:\s*\n\s*-\s*["']?(https?)/m.exec(text)?.[1] ?? 'https'
    return absolute(`${scheme}://${host}${basePath}`)
  }
  return undefined
}

function absolute(url: string): string | undefined {
  // A server URL with {variables} needs them filled in first.
  if (!/^https?:\/\//i.test(url) || url.includes('{')) {
    return undefined
  }
  try {
    return new URL(url).href.replace(/\/$/, '')
  } catch {
    return undefined
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
