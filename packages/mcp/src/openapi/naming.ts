import type { HttpMethod, OperationObject } from './document.js'
import type { Operation } from './operations.js'

/** Pattern for valid MCP tool names. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/

const encoder = new TextEncoder()

/** Returns `true` if `character` can stay unescaped in a tool name. */
function isPlain(character: string, escape: string): boolean {
  return character !== escape && /^[A-Za-z0-9_.-]$/.test(character)
}

/**
 * Returns a tool namer based on each operation's `operationId`, escaping
 * disallowed characters so distinct IDs never collide.
 *
 * Allowed characters are kept as-is, `escape` is doubled, and any other
 * character is encoded as UTF-8 bytes prefixed by `escape` and two uppercase
 * hex digits. With the default `.`, `issues/create` becomes `issues.2Fcreate`
 * and `v1.users` becomes `v1..users`.
 *
 * `.` is the default escape character because it is the least common in public
 * `operationId` values. Throws if an operation has no `operationId`.
 */
export function byOperationId(
  escape: '.' | '_' | '-' = '.'
): (operation: OperationObject) => string {
  return ({ operationId }) => {
    if (typeof operationId !== 'string' || operationId === '') {
      throw new Error('it has no operationId')
    }
    let name = ''
    for (const character of operationId) {
      if (isPlain(character, escape)) {
        name += character
      } else if (character === escape) {
        name += escape + escape
      } else {
        for (const byte of encoder.encode(character)) {
          name += escape + byte.toString(16).toUpperCase().padStart(2, '0')
        }
      }
    }
    return name
  }
}

const defaultToolName = byOperationId()

/** Assigns and validates unique MCP tool names across a document's operations. */
export class ToolNames {
  readonly #toolName: (
    operation: OperationObject,
    endpoint: { readonly method: HttpMethod; readonly path: string }
  ) => string
  /** Maps assigned tool names to their `METHOD /path` endpoint for duplicate-name errors. */
  readonly #taken = new Map<string, string>()

  constructor(
    toolName: (
      operation: OperationObject,
      endpoint: { readonly method: HttpMethod; readonly path: string }
    ) => string = defaultToolName
  ) {
    this.#toolName = toolName
  }

  /**
   * Computes, validates, and records the tool name for `operation`.
   *
   * @throws If `toolName` throws, returns an invalid MCP tool name, or collides
   *   with an earlier operation's name.
   */
  name(operation: Operation): string {
    const endpoint = `${operation.method.toUpperCase()} ${operation.path}`
    let name: string
    try {
      name = this.#toolName(operation.object, { method: operation.method, path: operation.path })
    } catch (error) {
      throw new Error(
        `${endpoint} can't be named: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
    if (typeof name !== 'string' || !TOOL_NAME.test(name)) {
      throw new Error(
        `${endpoint} is named ${JSON.stringify(name)}, but a tool name is 1 to 128 of A-Z a-z 0-9 _ - .`
      )
    }
    const same = this.#taken.get(name)
    if (same !== undefined) {
      throw new Error(`${same} and ${endpoint} are both named ${name}`)
    }
    this.#taken.set(name, endpoint)
    return name
  }
}
