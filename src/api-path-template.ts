/**
 * How the Cloudflare API's path templates, such as `/zones/{zone_id}/dns_records`,
 * are read. This is the only file that may spell out what a `{param}` looks
 * like: the `path-template/no-path-param-regex` lint rejects it anywhere else.
 */

const PATH_PARAM = /^\{[^}]+\}$/
const PATH_PARAMS = /\{[^}]+\}/g
const NAMED_PATH_PARAMS = /\{([^}]+)\}/g
const TRAILING_SLASHES = /\/+$/

/** Whether one segment of a template is a `{param}`. */
export function isPathParam(segment: string): boolean {
  return PATH_PARAM.test(segment)
}

/** The template or path with every `{param}` cut out. */
export function withoutPathParams(template: string): string {
  return template.replaceAll(PATH_PARAMS, '')
}

/** The path without its trailing slashes. */
export function trimTrailingSlashes(path: string): string {
  return path.replace(TRAILING_SLASHES, '')
}

/** The template with each `{name}` replaced by `valueOf(name)`. */
export function fillPathParams(template: string, valueOf: (name: string) => string): string {
  return template.replaceAll(NAMED_PATH_PARAMS, (_match, name: string) => valueOf(name))
}

/** The segments of a path, ignoring trailing slashes. A path with a leading `/` starts with an empty segment. */
export function pathSegments(path: string): Array<string> {
  return trimTrailingSlashes(path).split('/')
}

/**
 * The paths made of the first segments of `segments`, longest first, down to
 * the shortest that still has a segment after the leading `/`. Matching an
 * object key such as `/r2/buckets/{bucket}/objects/a/b` tries each in turn.
 */
export function pathPrefixes(segments: ReadonlyArray<string>): Array<string> {
  const prefixes: Array<string> = []
  for (let length = segments.length; length >= 2; length--) {
    prefixes.push(segments.slice(0, length).join('/'))
  }
  return prefixes
}

/**
 * The segment after `/accounts/{id}` or `/zones/{id}` in a template, such as
 * `workers` for `/accounts/{account_id}/workers/scripts`.
 */
export function productAfterScope(template: string): string | undefined {
  const segments = template.split('/')
  for (const scope of ['accounts', 'zones']) {
    for (let index = 1; index + 2 < segments.length; index++) {
      if (
        segments[index] === scope &&
        isPathParam(segments[index + 1]) &&
        segments[index + 2] !== ''
      ) {
        return segments[index + 2]
      }
    }
  }
  return undefined
}
