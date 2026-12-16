/**
 * Oxlint rules for conventions AGENTS.md used to state in prose. They run from
 * `oxlint.repo-rules.config.ts`, as part of `npm run lint`.
 */

interface Node {
  type: string
  [key: string]: unknown
}

interface Identifier extends Node {
  name: string
}

interface Scope {
  type: string
  upper: Scope | null
  set: Map<string, unknown>
}

interface Context {
  report(descriptor: { node: Node; message: string }): void
  sourceCode: { getScope(node: Node): Scope }
}

interface Rule {
  meta: { type: 'problem'; docs: { description: string } }
  create(context: Context): Record<string, (node: any) => void>
}

const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window'])
const FETCH_LAYER = /(^|\/)fetch-retry(\.[cm]?[jt]s)?$/

function isIdentifier(node: Node | undefined, names?: ReadonlySet<string>): node is Identifier {
  return (
    node?.type === 'Identifier' && (names === undefined || names.has((node as Identifier).name))
  )
}

/** `globalThis.fetch`, `global.fetch`, `self.fetch` or `window.fetch`. */
function isGlobalFetch(node: Node): boolean {
  if (node.type !== 'MemberExpression') return false
  const { object, property, computed } = node as Node & {
    object: Node
    property: Node
    computed: boolean
  }
  return (
    isIdentifier(object, GLOBAL_OBJECTS) &&
    (computed ? stringValue(property) : (property as Identifier).name) === 'fetch'
  )
}

/** The method name of a `vi.<method>(...)` call, if it is one. */
function viMethod(callee: Node): string | undefined {
  if (callee.type !== 'MemberExpression') return undefined
  const { object, property, computed } = callee as Node & {
    object: Node
    property: Node
    computed: boolean
  }
  if (!isIdentifier(object) || object.name !== 'vi') return undefined
  // vi['stubGlobal'](...) is the same call; vi[fn](...) names no method we can know.
  return computed ? stringValue(property) : (property as Identifier).name
}

function stringValue(node: Node | undefined): string | undefined {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined
}

const MSW =
  'Mock outbound requests with MSW only: register a handler with server.use(http.get(...)) from tests/setup/msw.ts.'

/** AGENTS.md "Mocking outbound fetch": MSW is the only outbound mock. */
const mswOnlyOutboundMock: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Tests mock outbound requests with MSW, not the fetch layer or fetch itself'
    }
  },
  create(context) {
    return {
      CallExpression(node) {
        const [first, second] = node.arguments as Array<Node | undefined>
        const method = viMethod(node.callee)
        if (
          (method === 'mock' || method === 'doMock') &&
          FETCH_LAYER.test(stringValue(first) ?? '')
        ) {
          context.report({ node, message: `Don't mock src/utils/fetch-retry. ${MSW}` })
        }
        if (
          method === 'spyOn' &&
          isIdentifier(first, GLOBAL_OBJECTS) &&
          stringValue(second) === 'fetch'
        ) {
          context.report({ node, message: `Don't spy on fetch. ${MSW}` })
        }
        if (method === 'stubGlobal' && stringValue(first) === 'fetch') {
          context.report({ node, message: `Don't stub the global fetch. ${MSW}` })
        }
      },
      AssignmentExpression(node) {
        if (isGlobalFetch(node.left)) {
          context.report({ node, message: `Don't assign to the global fetch. ${MSW}` })
        }
      }
    }
  }
}

function startsEmpty(init: Node | null): boolean {
  if (init === null) return true
  if (init.type === 'Literal') return init.value === null
  return isIdentifier(init) && init.name === 'undefined'
}

function scopeDeclaring(scope: Scope, name: string): Scope | null {
  for (let current: Scope | null = scope; current; current = current.upper) {
    if (current.set.has(name)) return current
  }
  return null
}

/**
 * AGENTS.md "Isolate caching": a value built on first use and kept for the
 * isolate goes through `isolate` (src/lib/isolate.ts). A module-scope `let`
 * that starts empty and is assigned inside a function is that memo.
 */
const noModuleScopeMemo: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Keep per-isolate values in isolate.lazy/value/map, not a module-scope let'
    }
  },
  create(context) {
    const empty = new Set<string>()
    return {
      Program(program) {
        for (const statement of program.body as Node[]) {
          const declaration =
            statement.type === 'ExportNamedDeclaration'
              ? (statement.declaration as Node | null)
              : statement
          if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'let') continue
          for (const { id, init } of declaration.declarations as Array<{
            id: Node
            init: Node | null
          }>) {
            if (isIdentifier(id) && startsEmpty(init)) empty.add(id.name)
          }
        }
      },
      AssignmentExpression(node) {
        const { left } = node
        if (!isIdentifier(left) || !empty.has(left.name)) return
        const here = context.sourceCode.getScope(node)
        const declaring = scopeDeclaring(here, left.name)
        // Assigned in the module's own scope: initialisation, not a memo.
        if (declaring === null || declaring === here) return
        if (declaring.type !== 'module' && declaring.type !== 'global') return
        context.report({
          node,
          message: `'${left.name}' is module-scope state that lives as long as the isolate. Hold it in isolate.lazy, isolate.value or isolate.map (src/lib/isolate.ts), so isolate.resetAll() can reset it.`
        })
      }
    }
  }
}

export default {
  meta: { name: 'repo' },
  rules: {
    'msw-only-outbound-mock': mswOnlyOutboundMock,
    'no-module-scope-memo': noModuleScopeMemo
  }
}
