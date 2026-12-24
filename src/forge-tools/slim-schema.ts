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

function refDefName(node: JSONValue): string | undefined {
  if (!isSchemaObject(node) || typeof node.$ref !== 'string' || !node.$ref.startsWith('#/$defs/')) {
    return undefined
  }
  return node.$ref.slice('#/$defs/'.length)
}

interface ResolvedRef {
  node: JSONValue
  visiting: ReadonlySet<string>
  blocked: boolean
}

interface VariantEntry {
  schema: JSONValue
  visiting: ReadonlySet<string>
}

function resolveRef(
  node: JSONValue,
  defs: JSONObject | undefined,
  visiting: ReadonlySet<string>
): ResolvedRef {
  let current = node
  let nextVisiting = visiting
  while (defs) {
    const name = refDefName(current)
    if (!name || !(name in defs)) {
      return { node: current, visiting: nextVisiting, blocked: false }
    }
    if (nextVisiting.has(name)) {
      return { node: current, visiting: nextVisiting, blocked: true }
    }
    const target = defs[name]
    if (target === undefined) {
      return { node: current, visiting: nextVisiting, blocked: false }
    }
    const updated = new Set(nextVisiting)
    updated.add(name)
    nextVisiting = updated
    current = target
  }
  return { node: current, visiting: nextVisiting, blocked: false }
}

function flattenAllOf(
  node: JSONValue,
  defs: JSONObject | undefined,
  visiting: ReadonlySet<string>
): ResolvedRef {
  if (!isSchemaObject(node) || !Array.isArray(node.allOf)) {
    return { node, visiting, blocked: false }
  }
  const properties: SchemaMap = isSchemaObject(node.properties) ? { ...node.properties } : {}
  const required = new Set<string>(asStringArray(node.required))
  let mergedVisiting = visiting
  for (const part of node.allOf) {
    const resolved = resolveRef(part, defs, visiting)
    if (resolved.blocked) {
      return { node, visiting, blocked: true }
    }
    const flattenedPart = flattenAllOf(resolved.node, defs, resolved.visiting)
    if (flattenedPart.blocked) {
      return { node, visiting, blocked: true }
    }
    const target = flattenedPart.node
    if (
      !isSchemaObject(target) ||
      (!isSchemaObject(target.properties) && target.type !== 'object') ||
      Array.isArray(target.oneOf) ||
      Array.isArray(target.anyOf)
    ) {
      return { node, visiting, blocked: false }
    }
    if (flattenedPart.visiting !== visiting) {
      const combined = new Set(mergedVisiting)
      for (const name of flattenedPart.visiting) {
        combined.add(name)
      }
      mergedVisiting = combined
    }
    if (isSchemaObject(target.properties)) {
      Object.assign(properties, target.properties)
    }
    for (const req of asStringArray(target.required)) {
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
    node: {
      ...rest,
      type: 'object',
      properties,
      ...(required.size > 0 && { required: [...required] })
    },
    visiting: mergedVisiting,
    blocked: false
  }
}

function dedupeSchemas(schemas: ReadonlyArray<JSONValue>): Array<JSONValue> {
  const unique = new Map<string, JSONValue>()
  for (const item of schemas) {
    const key = JSON.stringify(item)
    if (!unique.has(key)) {
      unique.set(key, item)
    }
  }
  return [...unique.values()]
}

function flattenAnyOfVariants(schemas: ReadonlyArray<JSONValue>): Array<JSONValue> {
  const flattened: Array<JSONValue> = []
  for (const item of schemas) {
    if (isSchemaObject(item) && Array.isArray(item.anyOf) && Object.keys(item).length === 1) {
      flattened.push(...item.anyOf)
    } else {
      flattened.push(item)
    }
  }
  return dedupeSchemas(flattened)
}

function isMergeableObjectSchema(node: JSONValue): node is JSONObject {
  if (!isSchemaObject(node) || !isSchemaObject(node.properties)) {
    return false
  }
  if ('additionalProperties' in node && typeof node.additionalProperties !== 'boolean') {
    return false
  }
  if (
    'patternProperties' in node ||
    'allOf' in node ||
    'oneOf' in node ||
    'anyOf' in node ||
    'not' in node
  ) {
    return false
  }
  return true
}

function mergeRequiredLists(
  existing: JSONValue | undefined,
  incoming: JSONValue | undefined
): Array<string> {
  const merged = new Set<string>(asStringArray(existing))
  for (const item of asStringArray(incoming)) {
    merged.add(item)
  }
  return [...merged]
}

function hasConflictingKeys(target: SchemaMap, source: JSONObject): boolean {
  for (const [key, val] of Object.entries(source)) {
    if (key === 'properties' || key === 'required' || val === undefined) {
      continue
    }
    const existing = target[key]
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(val)) {
      return true
    }
  }
  return false
}

function hasCombinator(obj: JSONObject): boolean {
  return 'oneOf' in obj || 'anyOf' in obj || 'allOf' in obj || 'not' in obj || '$ref' in obj
}

function mergeSiblingProperty(existing: JSONValue, incoming: JSONValue): JSONValue {
  if (JSON.stringify(existing) === JSON.stringify(incoming)) {
    return existing
  }
  if (!isSchemaObject(existing) || !isSchemaObject(incoming)) {
    return { allOf: [existing, incoming] }
  }
  if (
    hasCombinator(existing) ||
    hasCombinator(incoming) ||
    hasConflictingKeys(existing, incoming)
  ) {
    return { allOf: [existing, incoming] }
  }
  const merged = { ...existing }
  mergeSchemaInto(merged, incoming)
  return merged
}

function mergeSchemaInto(target: SchemaMap, source: JSONObject): void {
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) {
      continue
    }
    if (key === 'properties' && isSchemaObject(val)) {
      const existingProps = isSchemaObject(target.properties) ? { ...target.properties } : {}
      for (const [propKey, propVal] of Object.entries(val)) {
        if (propVal === undefined) {
          continue
        }
        const current = existingProps[propKey]
        existingProps[propKey] =
          current !== undefined ? mergeSiblingProperty(current, propVal) : propVal
      }
      target.properties = existingProps
      continue
    }
    if (key === 'required') {
      const combined = mergeRequiredLists(target.required, val)
      if (combined.length > 0) {
        target.required = combined
      }
      continue
    }
    if (!(key in target)) {
      target[key] = val
    }
  }
}

function mergePropertyVariants(
  variants: ReadonlyArray<VariantEntry>,
  defs: JSONObject | undefined
): JSONValue {
  const literals = new Set<string | number | boolean>()
  let allLiteral = true
  for (const variant of variants) {
    const resolved = resolveRef(variant.schema, defs, variant.visiting)
    if (resolved.blocked || !isSchemaObject(resolved.node)) {
      allLiteral = false
      break
    }
    const target = resolved.node
    if (
      typeof target.const === 'string' ||
      typeof target.const === 'number' ||
      typeof target.const === 'boolean'
    ) {
      literals.add(target.const)
    } else if (Array.isArray(target.enum) && target.enum.length > 0) {
      for (const item of target.enum) {
        if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
          literals.add(item)
        } else {
          allLiteral = false
          break
        }
      }
      if (!allLiteral) {
        break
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

  const slimmedEntries: Array<VariantEntry> = variants.map((variant) => ({
    schema: slimValue(variant.schema, defs, false, variant.visiting),
    visiting: variant.visiting
  }))
  const uniqueByJson = new Map<string, VariantEntry>()
  for (const entry of slimmedEntries) {
    const key = JSON.stringify(entry.schema)
    if (!uniqueByJson.has(key)) {
      uniqueByJson.set(key, entry)
    }
  }
  const distinctEntries = [...uniqueByJson.values()]
  if (distinctEntries.length === 1) {
    return distinctEntries[0].schema
  }

  const mergedObjects = mergeDiscriminatedUnion(distinctEntries, defs)
  if (mergedObjects) {
    return mergedObjects
  }

  const anyOfVariants = flattenAnyOfVariants(distinctEntries.map((entry) => entry.schema))
  if (anyOfVariants.length === 1) {
    return anyOfVariants[0]
  }
  return { anyOf: anyOfVariants }
}

function mergeDiscriminatedUnion(
  branches: ReadonlyArray<VariantEntry>,
  defs: JSONObject | undefined
): JSONObject | null {
  if (branches.length < MIN_UNION_BRANCHES_TO_MERGE) {
    return null
  }
  const objects: Array<{ schema: JSONObject; visiting: ReadonlySet<string> }> = []
  for (const branch of branches) {
    const resolvedRef = resolveRef(branch.schema, defs, branch.visiting)
    if (resolvedRef.blocked) {
      return null
    }
    const flattened = flattenAllOf(resolvedRef.node, defs, resolvedRef.visiting)
    if (flattened.blocked) {
      return null
    }
    const candidate =
      isSchemaObject(flattened.node) &&
      (Array.isArray(flattened.node.oneOf) || Array.isArray(flattened.node.anyOf))
        ? slimValue(flattened.node, defs, false, flattened.visiting)
        : flattened.node
    if (!isMergeableObjectSchema(candidate)) {
      return null
    }
    objects.push({ schema: candidate, visiting: flattened.visiting })
  }
  const byProp = new Map<string, Array<VariantEntry>>()
  for (const branch of objects) {
    if (!isSchemaObject(branch.schema.properties)) {
      continue
    }
    for (const [key, val] of Object.entries(branch.schema.properties)) {
      if (val === undefined) {
        continue
      }
      const entry: VariantEntry = { schema: val, visiting: branch.visiting }
      const list = byProp.get(key)
      if (list) {
        list.push(entry)
      } else {
        byProp.set(key, [entry])
      }
    }
  }
  const properties: SchemaMap = {}
  for (const [key, variants] of byProp.entries()) {
    properties[key] = mergePropertyVariants(variants, defs)
  }
  const firstRequired = asStringArray(objects[0].schema.required)
  const commonRequired = firstRequired.filter((req) =>
    objects.every((branch) => asStringArray(branch.schema.required).includes(req))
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
  preserveDescription: boolean,
  visiting: ReadonlySet<string>
): JSONValue {
  if (Array.isArray(node)) {
    return node.map((item) => slimValue(item, defs, false, visiting))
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
      const merged = mergeDiscriminatedUnion(
        value.map((schema) => ({ schema, visiting })),
        defs
      )
      if (merged) {
        mergeSchemaInto(out, merged)
        continue
      }
      const cleaned = value.map((item) => slimValue(item, defs, false, visiting))
      const branches = dedupeSchemas(cleaned)
      if (
        branches.length === 1 &&
        isSchemaObject(branches[0]) &&
        !hasConflictingKeys(out, branches[0])
      ) {
        mergeSchemaInto(out, branches[0])
      } else {
        out[key] = branches
      }
      continue
    }
    if (key === 'properties' && isSchemaObject(value)) {
      const props: SchemaMap = {}
      for (const [propKey, propVal] of Object.entries(value)) {
        if (propVal !== undefined) {
          props[propKey] = slimValue(
            propVal,
            defs,
            PRESERVED_PATH_PARAM_KEYS.has(propKey),
            visiting
          )
        }
      }
      mergeSchemaInto(out, { properties: props })
      continue
    }
    if (key === 'required') {
      mergeSchemaInto(out, { required: value })
      continue
    }
    out[key] = slimValue(value, defs, false, visiting)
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
  const body = slimValue(root, rawDefs, false, new Set())
  if (!isSchemaObject(body)) {
    return schema
  }
  if (!rawDefs) {
    return { ...body, type: 'object' }
  }
  const slimDefs: SchemaMap = {}
  for (const [key, val] of Object.entries(rawDefs)) {
    if (val !== undefined) {
      slimDefs[key] = slimValue(val, rawDefs, false, new Set([key]))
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

const METHOD_LINE_RE = /^(?:GET|POST|PUT|PATCH|DELETE)\s+\//
const PRESERVED_NOTICE_RE = /^(?:Confirm with the user|This method is deprecated)/

function collapseWhitespace(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim()
}

function joinDescriptionParts(summary: string, notices: ReadonlyArray<string>): string {
  const parts: Array<string> = []
  if (summary.length > 0) {
    parts.push(summary)
  }
  for (const notice of notices) {
    if (parts.some((existing) => existing.includes(notice))) {
      continue
    }
    const last = parts.at(-1)
    if (last !== undefined && !/[.!?…]$/.test(last)) {
      parts.pop()
      parts.push(`${last}.`)
    }
    parts.push(notice)
  }
  return parts.join(' ')
}

function slimDescription(description: string | undefined, title: string | undefined): string {
  const raw = String(description ?? '').replaceAll('\r\n', '\n')
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const methodLine = lines.find((line) => METHOD_LINE_RE.test(line))
  const proseParagraphs: Array<string> = []
  const notices: Array<string> = []
  for (const block of raw.split(/\n\s*\n/)) {
    const blockLines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !METHOD_LINE_RE.test(line))
    if (blockLines.length === 0) {
      continue
    }
    const collapsed = collapseWhitespace(blockLines.join(' '))
    if (PRESERVED_NOTICE_RE.test(collapsed)) {
      notices.push(collapsed)
      continue
    }
    const proseLines: Array<string> = []
    for (const line of blockLines) {
      if (PRESERVED_NOTICE_RE.test(line)) {
        notices.push(collapseWhitespace(line))
      } else {
        proseLines.push(line)
      }
    }
    const prose = collapseWhitespace(proseLines.join(' '))
    if (prose.length > 0) {
      proseParagraphs.push(prose)
    }
  }
  const first = proseParagraphs[0] ?? title ?? methodLine ?? ''
  const summary =
    first.length > MAX_SUMMARY_CHARS ? `${first.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…` : first
  const combined = joinDescriptionParts(summary, notices)
  if (methodLine && !combined.includes(methodLine)) {
    return combined.length > 0 ? `${combined} (${methodLine})` : methodLine
  }
  return combined
}

export function slimForgeTool<T extends Omit<Tool, 'outputSchema'> | Tool>(tool: T): T {
  return {
    ...tool,
    description: slimDescription(tool.description, tool.title),
    inputSchema: slimInputSchema(tool.inputSchema)
  }
}
