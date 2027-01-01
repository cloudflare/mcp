import type { Operation } from './openapi.js'

/** A name every client can call. MCP allows more, but some model APIs don't. */
const PORTABLE = /^[A-Za-z0-9_-]{1,64}$/

/** The name of the sample tool in `src/server.ts`. */
export const SAMPLE_TOOL = 'hello'

/** How the operations of a document become tool names. */
export interface ToolNaming {
  /** Whether `@cloudflare/mcp`'s default, the `operationId`, names every tool portably. */
  readonly byOperationId: boolean
  /** Names more than one tool would have, each with its endpoints. */
  readonly duplicates: ReadonlyMap<string, ReadonlyArray<string>>
}

export function nameTools(operations: ReadonlyArray<Operation>): ToolNaming {
  const byOperationId = operations.every(({ operationId }) => PORTABLE.test(operationId ?? ''))
  const endpoints = new Map([[SAMPLE_TOOL, ['the sample tool']]])
  for (const operation of operations) {
    const name = byOperationId ? (operation.operationId ?? '') : portableName(operation)
    const endpoint = `${operation.method.toUpperCase()} ${operation.path}`
    endpoints.set(name, [...(endpoints.get(name) ?? []), endpoint])
  }
  return {
    byOperationId,
    duplicates: new Map([...endpoints].filter(([, named]) => named.length > 1))
  }
}

// Keep in step with TOOL_NAME_OPTION, the same function as written into vite.config.ts.
function portableName({ operationId, method, path }: Operation): string {
  return (operationId || `${method}${path}`)
    .replaceAll(/[^A-Za-z0-9_-]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .slice(0, 64)
}

/** The `toolName` option in `vite.config.ts`, for a document whose operation IDs don't all make portable names. */
export const TOOL_NAME_OPTION: ReadonlyArray<string> = [
  "    // Some operations have no operationId, or one that not every client takes as a tool's name.",
  '    toolName: ({ operationId }, { method, path }) =>',
  '      (operationId || `${method}${path}`)',
  "        .replaceAll(/[^A-Za-z0-9_-]+/g, '_')",
  "        .replaceAll(/^_+|_+$/g, '')",
  '        .slice(0, 64)'
]
