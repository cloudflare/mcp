import type { JSONObject, JSONValue } from '@modelcontextprotocol/server'
import type { Tool } from '../generated/forge-mcp/_/tool'

type SchemaMap = Record<string, JSONValue>

const DROPPED_SCHEMA_KEYS = new Set([
  'examples',
  'example',
  'title',
  'format',
  'default',
  'description',
  '$defs'
])

const PRESERVED_PATH_PARAM_KEYS = new Set(['account_id', 'account_or_zone_id'])

const MAX_SUMMARY_CHARS = 100
const MIN_UNION_BRANCHES_TO_MERGE = 2

function isSchemaObject(value: JSONValue | undefined): value is JSONObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toJsonValue(value: unknown): JSONValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue)
  }
  if (typeof value === 'object' && value !== null) {
    const out: SchemaMap = {}
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = toJsonValue(v)
      }
    }
    return out
  }
  return null
}

function asStringArray(value: JSONValue | undefined): Array<string> {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter((item): item is string => typeof item === 'string')
}

function resolveRef(node: JSONValue, defs: JSONObject | undefined): JSONValue {
  if (!isSchemaObject(node) || typeof node.$ref !== 'string' || !defs) {
    return node
  }
  const key = node.$ref.replace(/^#\/\$defs\//, '')
  const target = defs[key]
  return target !== undefined ? target : node
}

function flattenAllOf(node: JSONValue, defs: JSONObject | undefined): JSONValue {
  if (!isSchemaObject(node) || !Array.isArray(node.allOf)) {
    return node
  }
  const properties: SchemaMap = isSchemaObject(node.properties) ? { ...node.properties } : {}
  const required = new Set<string>(asStringArray(node.required))
  for (const part of node.allOf) {
    const resolved = resolveRef(part, defs)
    if (
      !isSchemaObject(resolved) ||
      (!isSchemaObject(resolved.properties) && resolved.type !== 'object')
    ) {
      return node
    }
    if (isSchemaObject(resolved.properties)) {
      Object.assign(properties, resolved.properties)
    }
    for (const req of asStringArray(resolved.required)) {
      required.add(req)
    }
  }
  const rest: SchemaMap = {}
  for (const [key, val] of Object.entries(node)) {
    if (key !== 'allOf' && val !== undefined) {
      rest[key] = val
    }
  }
  return {
    ...rest,
    type: 'object',
    properties,
    ...(required.size > 0 && { required: [...required] })
  }
}

function mergePropertyVariants(
  variants: ReadonlyArray<JSONValue>,
  defs: JSONObject | undefined
): JSONValue {
  const literals = new Set<string | number | boolean>()
  let allLiteral = true
  for (const variant of variants) {
    const resolved = resolveRef(variant, defs)
    if (!isSchemaObject(resolved)) {
      allLiteral = false
      break
    }
    if (
      typeof resolved.const === 'string' ||
      typeof resolved.const === 'number' ||
      typeof resolved.const === 'boolean'
    ) {
      literals.add(resolved.const)
    } else if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
      for (const item of resolved.enum) {
        if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
          literals.add(item)
        } else {
          allLiteral = false
          break
        }
      }
    } else {
      allLiteral = false
      break
    }
  }
  if (allLiteral && literals.size > 0) {
    const values = [...literals]
    const kind = typeof values[0]
    const sameKind = values.every((v) => typeof v === kind)
    return sameKind ? { type: kind, enum: values } : { enum: values }
  }

  const slimmed = variants.map((v) => slimValue(v, defs, false))
  const uniqueKeys = new Set(slimmed.map((v) => JSON.stringify(v)))
  if (uniqueKeys.size === 1) {
    return slimmed[0]
  }
  const allObjects = slimmed.every(
    (v) => isSchemaObject(v) && (v.type === 'object' || isSchemaObject(v.properties))
  )
  if (allObjects) {
    return { type: 'object' }
  }
  return slimmed[0]
}

function mergeDiscriminatedUnion(
  branches: ReadonlyArray<JSONValue>,
  defs: JSONObject | undefined
): JSONObject | null {
  if (branches.length < MIN_UNION_BRANCHES_TO_MERGE) {
    return null
  }
  const objects: Array<JSONObject> = []
  for (const branch of branches) {
    const resolved = flattenAllOf(resolveRef(branch, defs), defs)
    const candidate =
      isSchemaObject(resolved) && (Array.isArray(resolved.oneOf) || Array.isArray(resolved.anyOf))
        ? slimValue(resolved, defs, false)
        : resolved
    if (!isSchemaObject(candidate) || !isSchemaObject(candidate.properties)) {
      return null
    }
    objects.push(candidate)
  }
  const byProp = new Map<string, Array<JSONValue>>()
  for (const branch of objects) {
    if (!isSchemaObject(branch.properties)) {
      continue
    }
    for (const [key, val] of Object.entries(branch.properties)) {
      if (val === undefined) {
        continue
      }
      const list = byProp.get(key)
      if (list) {
        list.push(val)
      } else {
        byProp.set(key, [val])
      }
    }
  }
  const properties: SchemaMap = {}
  for (const [key, variants] of byProp.entries()) {
    properties[key] = mergePropertyVariants(variants, defs)
  }
  const firstRequired = asStringArray(objects[0].required)
  const commonRequired = firstRequired.filter((req) =>
    objects.every((branch) => asStringArray(branch.required).includes(req))
  )
  return {
    type: 'object',
    properties,
    ...(commonRequired.length > 0 && { required: commonRequired })
  }
}

function slimValue(
  node: JSONValue,
  defs: JSONObject | undefined,
  preserveDescription: boolean
): JSONValue {
  if (Array.isArray(node)) {
    return node.map((item) => slimValue(item, defs, false))
  }
  if (!isSchemaObject(node)) {
    return node
  }
  const out: SchemaMap = {}
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) {
      continue
    }
    if (key === 'description' && preserveDescription) {
      out[key] = value
      continue
    }
    if (DROPPED_SCHEMA_KEYS.has(key)) {
      continue
    }
    if (key === 'additionalProperties' && value === false) {
      continue
    }
    if ((key === 'oneOf' || key === 'anyOf') && Array.isArray(value)) {
      const merged = mergeDiscriminatedUnion(value, defs)
      if (merged) {
        Object.assign(out, merged)
        continue
      }
      const cleaned = value.map((item) => slimValue(item, defs, false))
      const unique = new Map<string, JSONValue>()
      for (const branch of cleaned) {
        unique.set(JSON.stringify(branch), branch)
      }
      const branches = [...unique.values()]
      if (branches.length === 1 && isSchemaObject(branches[0])) {
        Object.assign(out, branches[0])
      } else {
        out[key] = branches
      }
      continue
    }
    if (key === 'properties' && isSchemaObject(value)) {
      const props: SchemaMap = {}
      for (const [propKey, propVal] of Object.entries(value)) {
        if (propVal !== undefined) {
          props[propKey] = slimValue(propVal, defs, PRESERVED_PATH_PARAM_KEYS.has(propKey))
        }
      }
      out[key] = props
      continue
    }
    out[key] = slimValue(value, defs, false)
  }
  return out
}

function countRefUses(node: JSONValue, counts: Map<string, number>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      countRefUses(item, counts)
    }
    return
  }
  if (!isSchemaObject(node)) {
    return
  }
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/$defs/')) {
    const name = node.$ref.slice('#/$defs/'.length)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  for (const val of Object.values(node)) {
    if (val !== undefined) {
      countRefUses(val, counts)
    }
  }
}

function inlineSingleUseDefs(
  node: JSONValue,
  singleUse: ReadonlySet<string>,
  defs: SchemaMap,
  visiting: ReadonlySet<string>
): JSONValue {
  if (Array.isArray(node)) {
    return node.map((item) => inlineSingleUseDefs(item, singleUse, defs, visiting))
  }
  if (!isSchemaObject(node)) {
    return node
  }
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/$defs/')) {
    const name = node.$ref.slice('#/$defs/'.length)
    if (singleUse.has(name) && !visiting.has(name) && name in defs) {
      const nextVisiting = new Set(visiting)
      nextVisiting.add(name)
      return inlineSingleUseDefs(defs[name], singleUse, defs, nextVisiting)
    }
  }
  const out: SchemaMap = {}
  for (const [key, val] of Object.entries(node)) {
    if (val !== undefined) {
      out[key] = inlineSingleUseDefs(val, singleUse, defs, visiting)
    }
  }
  return out
}

function slimInputSchema(schema: Tool['inputSchema']): Tool['inputSchema'] {
  const root = toJsonValue(schema)
  if (!isSchemaObject(root)) {
    return schema
  }
  const rawDefs = isSchemaObject(root.$defs) ? root.$defs : undefined
  const body = slimValue(root, rawDefs, false)
  if (!isSchemaObject(body)) {
    return schema
  }
  if (!rawDefs) {
    return { ...body, type: 'object' }
  }
  const slimDefs: SchemaMap = {}
  for (const [key, val] of Object.entries(rawDefs)) {
    if (val !== undefined) {
      slimDefs[key] = slimValue(val, rawDefs, false)
    }
  }
  const reachableCounts = new Map<string, number>()
  const visitedDefs = new Set<string>()
  const queue: Array<string> = []
  const enqueueFrom = (target: JSONValue) => {
    const local = new Map<string, number>()
    countRefUses(target, local)
    for (const [name, count] of local.entries()) {
      reachableCounts.set(name, (reachableCounts.get(name) ?? 0) + count)
      if (!visitedDefs.has(name)) {
        visitedDefs.add(name)
        queue.push(name)
      }
    }
  }
  enqueueFrom(body)
  while (queue.length > 0) {
    const key = queue.shift()
    if (key && key in slimDefs) {
      enqueueFrom(slimDefs[key])
    }
  }

  const singleUse = new Set<string>()
  for (const [name, count] of reachableCounts.entries()) {
    if (count === 1) {
      singleUse.add(name)
    }
  }

  const inlinedBody = inlineSingleUseDefs(body, singleUse, slimDefs, new Set())
  if (!isSchemaObject(inlinedBody)) {
    return schema
  }

  const finalVisited = new Set<string>()
  const finalQueue: Array<string> = []
  const collectFinal = (target: JSONValue) => {
    const local = new Map<string, number>()
    countRefUses(target, local)
    for (const name of local.keys()) {
      if (!finalVisited.has(name)) {
        finalVisited.add(name)
        finalQueue.push(name)
      }
    }
  }
  collectFinal(inlinedBody)
  const keptDefs: SchemaMap = {}
  while (finalQueue.length > 0) {
    const key = finalQueue.shift()
    if (key && key in slimDefs) {
      const defVal = inlineSingleUseDefs(slimDefs[key], singleUse, slimDefs, new Set([key]))
      keptDefs[key] = defVal
      collectFinal(defVal)
    }
  }

  const merged: SchemaMap =
    Object.keys(keptDefs).length > 0 ? { ...inlinedBody, $defs: keptDefs } : { ...inlinedBody }
  return { ...merged, type: 'object' }
}

function slimDescription(description: string | undefined, title: string | undefined): string {
  const lines = String(description ?? '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const methodLine = lines.find((line) => /^(?:GET|POST|PUT|PATCH|DELETE)\s+\//.test(line))
  const first = lines[0] ?? title ?? ''
  const summary =
    first.length > MAX_SUMMARY_CHARS ? `${first.slice(0, MAX_SUMMARY_CHARS - 1)}…` : first
  if (methodLine && !summary.includes(methodLine)) {
    return `${summary} (${methodLine})`
  }
  return summary
}

export function slimForgeTool<T extends Omit<Tool, 'outputSchema'> | Tool>(tool: T): T {
  return {
    ...tool,
    description: slimDescription(tool.description, tool.title),
    inputSchema: slimInputSchema(tool.inputSchema)
  }
}
