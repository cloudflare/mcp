import { z } from 'zod'

export const AccountId = z
  .string()
  .regex(/^[a-f0-9]{32}$/)
  .describe('Cloudflare account to monitor')

const FilterName = z.string().regex(/^[a-z][a-z0-9_]*$/)
const FilterValue = z.string().regex(/\S/)
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/** The subscription ID hashes the arguments, so order, repeats and a UUID's case must not make a second one. */
function canonicalFilterValues(values: Array<string>) {
  return [
    ...new Set(values.map((value) => (UUID.test(value) ? value.toLowerCase() : value)))
  ].sort()
}

// Unsubscribe and the sweep must read old arguments even after ANS removes a filter or type.
export const PolicyArguments = z.strictObject({
  account_id: AccountId,
  filters: z
    .record(FilterName, z.array(FilterValue).nonempty().transform(canonicalFilterValues))
    .optional()
})

const Filter = z.strictObject({
  type: z.literal('array'),
  items: z.strictObject({
    type: z.literal('string'),
    enum: z.array(FilterValue).nonempty().optional()
  }),
  minItems: z.int().nonnegative().optional(),
  maxItems: z.int().positive().optional(),
  description: z.string().optional()
})

const FiltersSchema = z.strictObject({
  type: z.literal('object'),
  additionalProperties: z.literal(false),
  properties: z.record(FilterName, Filter),
  required: z.array(FilterName).optional()
})

function tunnelHealthDescription(key: string) {
  if (key === 'tunnel_id') {
    return 'Tunnel UUIDs. Omit to monitor all current and future tunnels.'
  }
  if (key === 'new_status') {
    return 'Notify on transitions to TUNNEL_STATUS_TYPE_DOWN, TUNNEL_STATUS_TYPE_DEGRADED or TUNNEL_STATUS_TYPE_HEALTHY. Omit for all status changes.'
  }
  return undefined
}

/** Compile only ANS's supported filters_schema subset. The same schema describes and validates a call. */
export function compilePolicyFilters(alertType: string, input: unknown) {
  const parsed = FiltersSchema.safeParse(input)
  if (!parsed.success) {
    return undefined
  }
  const { properties, required = [] } = parsed.data
  if (required.some((key) => !Object.hasOwn(properties, key))) {
    return undefined
  }
  const shape: Record<string, z.ZodType> = {}
  for (const [key, field] of Object.entries(properties)) {
    const minimum = Math.max(1, field.minItems ?? 1)
    if (field.maxItems !== undefined && field.maxItems < minimum) {
      return undefined
    }
    const item = field.items.enum ? z.enum(field.items.enum) : FilterValue
    let values = z.array(item).min(minimum)
    if (field.maxItems !== undefined) {
      values = values.max(field.maxItems)
    }
    const description =
      field.description ??
      (alertType === 'tunnel_health_event' && !field.items.enum
        ? tunnelHealthDescription(key)
        : undefined)
    if (description) {
      values = values.describe(description)
    }
    shape[key] = required.includes(key) ? values : values.optional()
  }
  const filters = z.strictObject(shape)
  const keys = Object.keys(properties)
  const argumentsSchema =
    keys.length === 0
      ? z.strictObject({ account_id: AccountId })
      : z.strictObject({
          account_id: AccountId,
          filters: required.length ? filters : filters.optional()
        })
  return { argumentsSchema, keys, required }
}
