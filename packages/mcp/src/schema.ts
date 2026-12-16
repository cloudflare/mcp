import { fromJsonSchema } from '@modelcontextprotocol/server'
import type { StandardSchemaV1, StandardSchemaWithJSON } from '@modelcontextprotocol/server'

/** A JSON Schema object, such as `{ "type": "object", "properties": { … } }`. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- JSON Schema keywords are open: any keyword, with any JSON value.
export type JsonSchema = { readonly [keyword: string]: unknown }

/**
 * A schema for tool arguments, tool results or prompt arguments. Use a schema
 * from any Standard Schema library that can describe itself as JSON Schema,
 * such as zod 4.2+, valibot or arktype, to type the handler's arguments. Or
 * use a JSON Schema object, and the handler gets a plain object.
 */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- JsonSchema is open by definition; see above.
export type Schema = StandardSchemaWithJSON | JsonSchema

/** The type a handler receives for a schema. It's a Standard Schema's output type, or a plain object for JSON Schema. */
export type Infer<S extends Schema> = S extends StandardSchemaWithJSON
  ? StandardSchemaV1.InferOutput<S>
  : // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A JSON Schema object gives its value no static type; it is validated at runtime.
    { [key: string]: unknown }

export function isStandardSchema(schema: Schema): schema is StandardSchemaWithJSON {
  return '~standard' in schema
}

/** The schema as JSON Schema 2020-12. */
export function toJsonSchema(schema: Schema, direction: 'input' | 'output' = 'input'): JsonSchema {
  if (!isStandardSchema(schema)) {
    return schema
  }
  return schema['~standard'].jsonSchema[direction]({ target: 'draft-2020-12' })
}

/** The result of validating a value: the validated value, or why it isn't valid. */
export type Validation = { readonly value: unknown } | { readonly issues: ReadonlyArray<string> }

function describeIssue(issue: StandardSchemaV1.Issue): string {
  const path: Array<string> = []
  for (const segment of issue.path ?? []) {
    path.push(String(typeof segment === 'object' ? segment.key : segment))
  }
  return path.length > 0 ? `${path.join('.')}: ${issue.message}` : issue.message
}

/**
 * A validator for a schema, built on first use. Compiling JSON Schemas is the
 * expensive part of serving a large API, and most tools are never called.
 */
export function lazyValidator(schema: Schema): (value: unknown) => Promise<Validation> {
  let standard: StandardSchemaV1 | undefined = isStandardSchema(schema) ? schema : undefined
  return async (value) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Not a Standard Schema, so a JSON Schema object, which fromJsonSchema checks as it compiles.
    standard ??= fromJsonSchema(schema as Parameters<typeof fromJsonSchema>[0])
    const result = await standard['~standard'].validate(value)
    if (!result.issues) {
      return { value: result.value }
    }
    const issues: Array<string> = []
    for (const issue of result.issues) {
      issues.push(describeIssue(issue))
    }
    return { issues }
  }
}
