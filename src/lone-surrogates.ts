/**
 * Lone UTF-16 surrogates in tool results.
 *
 * A JavaScript string can hold half of a surrogate pair: a value Cloudflare
 * returned that way, or text cut in the middle of an emoji. `JSON.stringify`
 * writes it as an escape such as `\ud83d`, which strict JSON parsers refuse:
 * Codex's `serde_json` rejects the message and closes the connection. So every
 * `tools/call` result is repaired before it is sent, each lone surrogate
 * replaced with U+FFFD, the Unicode replacement character, as
 * `String.prototype.toWellFormed()` does. Sentry's MCP server hit the same
 * failure (getsentry/toolkit, `packages/mcp-core/src/server.ts`).
 */
import type { McpServer } from '@modelcontextprotocol/server'

// Without the `u` flag a regular expression matches UTF-16 code units, so it
// can find the halves of a pair that stand alone.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const REPLACEMENT_CHARACTER = '\uFFFD'

/** `text` with each lone surrogate replaced by U+FFFD; well-formed text is returned as it is. */
export function replaceLoneSurrogatesInText(text: string): string {
  return text.replaceAll(LONE_SURROGATE, REPLACEMENT_CHARACTER)
}

/**
 * A copy of a JSON value with each lone surrogate in its strings and object
 * keys replaced by U+FFFD. Copy-on-write: a value with none is returned as it
 * is, and only the arrays and objects on the way to a repaired string are
 * copied. Other values, such as class instances, are returned as they are.
 */
export function replaceLoneSurrogates<T>(value: T): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The copy has the same shape as the value.
  return repair(value) as T
}

// oxlint-disable-next-line quality/no-unknown-returns -- Returns the value it is given, repaired; the public wrapper restores its type.
function repair(value: unknown): unknown {
  if (typeof value === 'string') {
    return replaceLoneSurrogatesInText(value)
  }
  if (Array.isArray(value)) {
    const items: ReadonlyArray<unknown> = value
    let copy: Array<unknown> | undefined
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const repaired = repair(item)
      if (repaired !== item) {
        copy ??= [...items]
        copy[i] = repaired
      }
    }
    return copy ?? value
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    let changed = false
    const repairedEntries = entries.map(([key, item]): [string, unknown] => {
      const repairedKey = replaceLoneSurrogatesInText(key)
      const repaired = repair(item)
      changed ||= repairedKey !== key || repaired !== item
      return [repairedKey, repaired]
    })
    // `Object.fromEntries` keeps a `__proto__` key as data, where assignment would not.
    return changed ? Object.fromEntries(repairedEntries) : value
  }
  return value
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Any JSON object.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Repair every `tools/call` result `server` sends, in both tool modes. Call it
 * before any tool is registered: the Code Mode tools (`registerTool`) and the
 * direct tools both answer `tools/call` through the handler this wraps.
 */
export function replaceLoneSurrogatesInToolResults(server: McpServer): void {
  const protocol = server.server
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The wrapper keeps the SDK's runtime registration contract.
  const setRequestHandler = protocol.setRequestHandler.bind(protocol) as (
    method: string,
    ...rest: Array<unknown>
  ) => void
  // The handler is the last argument: `(method, handler)` or `(method, schemas, handler)`.
  protocol.setRequestHandler = (method: string, ...rest: Array<unknown>) => {
    const handler = rest.at(-1)
    if (method === 'tools/call' && isRequestHandler(handler)) {
      rest[rest.length - 1] = async (...args: Array<unknown>) =>
        replaceLoneSurrogates(await handler(...args))
    }
    setRequestHandler(method, ...rest)
  }
}

// oxlint-disable-next-line quality/no-unknown-returns -- Any SDK request handler; its result is only repaired, never read.
type RequestHandler = (...args: Array<unknown>) => unknown

function isRequestHandler(value: unknown): value is RequestHandler {
  return typeof value === 'function'
}
