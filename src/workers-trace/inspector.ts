import { z } from 'zod'
import type { TraceSpan } from './contract'

export const TRACE_DETAILS_META = 'cloudflare.com/traceDetails'

const timing = z.number().nonnegative()
const scriptName = z.string().regex(/^[a-zA-Z0-9_-]{1,63}$/)
const handler = z.enum([
  'scheduled',
  'fetch',
  'queue',
  'jsrpc',
  'alarm',
  'trace',
  'hibernatableWebSocket',
  'email'
])
const outcome = z.enum([
  'ok',
  'exception',
  'exceededCpu',
  'exceededMemory',
  'canceled',
  'unknown',
  'responseStreamDisconnected',
  'scriptNotFound',
  'resourcesExceeded'
])

// The complete list of source fields the inspector can display and copy.
// A malformed field must not cost the user the rest of the span.
function field<T extends z.ZodType>(schema: T) {
  return schema.optional().catch(undefined)
}

const InspectorFields = z.object({
  'cloudflare.colo': field(z.string().regex(/^[A-Z]{3}$/)),
  'cloudflare.script_name': field(scriptName),
  'cloudflare.entrypoint': field(z.string().regex(/^[a-zA-Z_$][\w$]{0,119}$/)),
  'cloudflare.handler_type': field(handler),
  'cloudflare.outcome': field(outcome),
  'cloudflare.ray_id': field(z.string().regex(/^[\da-f]{16}$/i)),
  'faas.invocation_id': field(z.string().regex(/^[\da-f]{32}$/i)),
  'faas.cron': field(
    z
      .string()
      .max(100)
      .regex(/^[\d*,/\-A-Z#?]+(?: +[\d*,/\-A-Z#?]+){4}$/)
  ),
  'http.response.status_code': field(z.int().min(100).max(599)),
  cpu_time_ms: field(timing),
  wall_time_ms: field(timing)
})
export type SpanFields = z.infer<typeof InspectorFields>

/** Some telemetry responses use dotted names, others nest the same fields. */
export const SpanSource = field(
  z.looseObject({
    startTime: field(z.number()),
    endTime: field(z.number()),
    cloudflare: field(z.looseObject({})),
    faas: field(z.looseObject({})),
    http: field(z.object({ response: field(z.object({ status_code: field(z.number()) })) }))
  })
)

export function inspectorFields(
  source: z.infer<typeof SpanSource>,
  statusCode: number | undefined
): SpanFields {
  const values: Record<string, string | number> = {}
  for (const key of Object.keys(InspectorFields.shape)) {
    const [group, name] = key.split('.')
    const nested =
      group === 'cloudflare' || group === 'faas'
        ? source?.[group]?.[name]
        : group === 'http'
          ? source?.http?.response?.status_code
          : undefined
    const value = source?.[key] ?? nested
    if (typeof value === 'number' || typeof value === 'string') {
      values[key] = value
    }
  }
  if (statusCode !== undefined) {
    values['http.response.status_code'] = statusCode
  }
  const fields = InspectorFields.parse(values)
  if (!fields['cloudflare.handler_type']) {
    delete fields['cloudflare.script_name']
    delete fields['cloudflare.entrypoint']
  }
  return fields
}

const Details = z.array(z.object({ id: z.string(), fields: InspectorFields }))

export function traceDetails(metadata: unknown) {
  const parsed = Details.safeParse(metadata)
  return new Map(parsed.data?.map(({ id, fields }) => [id, fields]))
}

export function inspectorStatus(span: TraceSpan, fields: SpanFields) {
  const code = fields['http.response.status_code']
  const outcome = fields['cloudflare.outcome']
  const failure = outcome && outcome !== 'ok' && outcome !== 'unknown'
  const failed = failure || span.status === 'error' || (code !== undefined && code >= 500)
  const worker = outcome === 'ok' ? 'OK' : outcome
  if (code !== undefined) {
    return {
      label: `HTTP ${code}${worker ? ' · Worker ' + worker : ''}`,
      tone: failed ? 'error' : code >= 400 ? 'warning' : 'ok'
    }
  }
  if (failed) {
    return { label: failure ? outcome : 'Error', tone: 'error' }
  }
  const result = worker ?? (span.status === 'ok' ? 'OK' : 'Unknown')
  return { label: result, tone: result === 'OK' ? 'ok' : 'unknown' }
}
