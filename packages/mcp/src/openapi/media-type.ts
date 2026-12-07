/** RFC 9110 HTTP token characters excluding `*` (so wildcards never match concrete types). */
const CONCRETE_TOKEN = "[!#$%&'+.^_`|~0-9A-Za-z-]+"

/** Matches a concrete `type/subtype` media type (with optional parameters, no `*`). */
const CONCRETE_MEDIA_TYPE = new RegExp(`^${CONCRETE_TOKEN}/${CONCRETE_TOKEN}(?:\\s*;.*)?$`)

function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}

/** Returns a lowercased media type without parameters (for example, `application/json; charset=utf-8` -> `application/json`). */
export function essenceOf(mediaType: string): string {
  const [essence = ''] = mediaType.split(';', 1)
  return essence.trim().toLowerCase()
}

/** Extracts the `charset` parameter from a `Content-Type` header value, if present. */
export function charsetOf(mediaType: string): string | undefined {
  const semi = mediaType.indexOf(';')
  if (semi === -1) {
    return undefined
  }
  for (const part of mediaType.slice(semi + 1).split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) {
      continue
    }
    if (part.slice(0, eq).trim().toLowerCase() !== 'charset') {
      continue
    }
    let value = part.slice(eq + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replaceAll(/\\(.)/g, '$1')
    }
    return value || undefined
  }
  return undefined
}

/** Returns `true` for `application/json` or any `+json` media type such as `application/problem+json`. */
export function isJson(mediaType: string): boolean {
  const essence = essenceOf(mediaType)
  return essence === 'application/json' || essence.endsWith('+json')
}

/** Returns `true` for `application/xml`, `text/xml`, or any `+xml` media type. */
export function isXml(mediaType: string): boolean {
  const essence = essenceOf(mediaType)
  return essence === 'application/xml' || essence === 'text/xml' || essence.endsWith('+xml')
}

/** Returns `true` for `text/*` media types and XML media types. */
export function isText(mediaType: string): boolean {
  const essence = essenceOf(mediaType)
  return essence.startsWith('text/') || isXml(essence)
}

/** Returns `true` if the media type's essence contains a `*` wildcard. */
export function isWildcard(mediaType: string): boolean {
  return essenceOf(mediaType).includes('*')
}

/** Splits a comma-separated media type list (as allowed by OpenAPI `encoding.contentType`). */
export function parseMediaTypeList(mediaTypes: string): Array<string> {
  return mediaTypes
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/**
 * Returns a JSON Schema `pattern` matching concrete HTTP media types that
 * satisfy a single OpenAPI media type range (such as `image/*`, `text/*`, or `image/png`).
 */
export function mediaTypePattern(range: string): string {
  const essence = essenceOf(range)
  if (essence === '*/*') {
    return `^${CONCRETE_TOKEN}/${CONCRETE_TOKEN}(?:\\s*;.*)?$`
  }
  const slash = essence.indexOf('/')
  if (slash !== -1 && essence.slice(slash + 1) === '*') {
    const type = essence.slice(0, slash)
    return `^${escapeRegex(type)}/${CONCRETE_TOKEN}(?:\\s*;.*)?$`
  }
  return `^${escapeRegex(essence)}(?:\\s*;.*)?$`
}

/**
 * Returns a JSON Schema `pattern` matching concrete HTTP media types that
 * satisfy any entry in a comma-separated OpenAPI media type list.
 */
export function mediaTypeListPattern(ranges: string): string {
  const list = parseMediaTypeList(ranges)
  if (list.length <= 1) {
    return mediaTypePattern(list[0] ?? '*/*')
  }
  return list.map((entry) => `(?:${mediaTypePattern(entry)})`).join('|')
}

/** Returns `true` if `concrete` is a valid concrete media type matching `ranges` (a single range or comma-separated list). */
export function matchesMediaTypeRange(concrete: string, ranges: string): boolean {
  const trimmed = concrete.trim()
  if (!CONCRETE_MEDIA_TYPE.test(trimmed)) {
    return false
  }
  const essence = essenceOf(trimmed)
  const [type] = essence.split('/', 1)
  for (const entry of parseMediaTypeList(ranges)) {
    const target = essenceOf(entry)
    if (target === '*/*' || target === essence) {
      return true
    }
    const slash = target.indexOf('/')
    if (slash !== -1 && target.slice(slash + 1) === '*' && target.slice(0, slash) === type) {
      return true
    }
  }
  return false
}
