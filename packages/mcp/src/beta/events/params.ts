import type { EventFields } from './event.js'
import type { StandardSchemaV1 } from '@modelcontextprotocol/server'

export interface EventTargetParams {
  readonly name: string
  readonly arguments?: EventFields
}

export interface PollEventsParams extends EventTargetParams {
  readonly cursor?: string | null
  readonly maxAgeMs?: number
  readonly maxEvents?: number
}

export interface StreamEventsParams extends EventTargetParams {
  readonly cursor?: string | null
  readonly maxAgeMs?: number
  readonly heartbeatMs?: number
}

export interface SubscribeEventsParams extends EventTargetParams {
  readonly delivery: EventFields
  readonly cursor?: string | null
  readonly maxAgeMs?: number
  readonly ttlMs?: number | null
}

export interface UnsubscribeEventsParams extends EventTargetParams {
  readonly delivery: EventFields
}

export function isObject(value: unknown): value is EventFields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function isSafeInt(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

function objectParamsSchema<T>(
  validateFields: (raw: EventFields, issues: Array<StandardSchemaV1.Issue>) => T
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: '@cloudflare/mcp',
      validate(value) {
        if (!isObject(value)) {
          return { issues: [{ message: 'params must be an object' }] }
        }
        const issues: Array<StandardSchemaV1.Issue> = []
        const result = validateFields(value, issues)
        return issues.length > 0 ? { issues } : { value: result }
      }
    }
  }
}

function validateEventTargetParams(
  raw: EventFields,
  issues: Array<StandardSchemaV1.Issue>
): EventTargetParams {
  if (typeof raw.name !== 'string' || raw.name.length === 0) {
    issues.push({ message: 'name must be a non-empty string', path: ['name'] })
  }
  if (raw.arguments !== undefined && !isObject(raw.arguments)) {
    issues.push({ message: 'arguments must be an object', path: ['arguments'] })
  }
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    ...(isObject(raw.arguments) && { arguments: raw.arguments })
  }
}

function validateReplayParams(raw: EventFields, issues: Array<StandardSchemaV1.Issue>) {
  if (
    raw.cursor !== undefined &&
    raw.cursor !== null &&
    (typeof raw.cursor !== 'string' || raw.cursor.length === 0)
  ) {
    issues.push({ message: 'cursor must be a non-empty string or null', path: ['cursor'] })
  }
  if (raw.maxAgeMs !== undefined && !isSafeInt(raw.maxAgeMs, 0)) {
    issues.push({ message: 'maxAgeMs must be a non-negative integer', path: ['maxAgeMs'] })
  }
  return {
    ...((typeof raw.cursor === 'string' || raw.cursor === null) && { cursor: raw.cursor }),
    ...(typeof raw.maxAgeMs === 'number' && { maxAgeMs: raw.maxAgeMs })
  }
}

export const listEventsParamsSchema = objectParamsSchema<{ readonly cursor?: string }>(
  (raw, issues) => {
    if (raw.cursor !== undefined && typeof raw.cursor !== 'string') {
      issues.push({ message: 'cursor must be a string', path: ['cursor'] })
    }
    return typeof raw.cursor === 'string' ? { cursor: raw.cursor } : {}
  }
)

export const pollEventsParamsSchema = objectParamsSchema<PollEventsParams>((raw, issues) => {
  const target = validateEventTargetParams(raw, issues)
  const replay = validateReplayParams(raw, issues)
  if (raw.maxEvents !== undefined && !isSafeInt(raw.maxEvents, 1)) {
    issues.push({ message: 'maxEvents must be a positive integer', path: ['maxEvents'] })
  }
  return {
    ...target,
    ...replay,
    ...(typeof raw.maxEvents === 'number' && { maxEvents: raw.maxEvents })
  }
})

export const streamEventsParamsSchema = objectParamsSchema<StreamEventsParams>((raw, issues) => {
  const target = validateEventTargetParams(raw, issues)
  const replay = validateReplayParams(raw, issues)
  if (raw.heartbeatMs !== undefined && !isSafeInt(raw.heartbeatMs, 1)) {
    issues.push({ message: 'heartbeatMs must be a positive integer', path: ['heartbeatMs'] })
  }
  return {
    ...target,
    ...replay,
    ...(typeof raw.heartbeatMs === 'number' && { heartbeatMs: raw.heartbeatMs })
  }
})

export const subscribeEventsParamsSchema = objectParamsSchema<SubscribeEventsParams>(
  (raw, issues) => {
    const target = validateEventTargetParams(raw, issues)
    if (!isObject(raw.delivery)) {
      issues.push({ message: 'delivery must be an object', path: ['delivery'] })
    }
    const replay = validateReplayParams(raw, issues)
    if (raw.ttlMs !== undefined && raw.ttlMs !== null && !isSafeInt(raw.ttlMs, 1)) {
      issues.push({ message: 'ttlMs must be a positive integer or null', path: ['ttlMs'] })
    }
    return {
      ...target,
      ...replay,
      delivery: isObject(raw.delivery) ? raw.delivery : {},
      ...((typeof raw.ttlMs === 'number' || raw.ttlMs === null) && { ttlMs: raw.ttlMs })
    }
  }
)

export const unsubscribeEventsParamsSchema = objectParamsSchema<UnsubscribeEventsParams>(
  (raw, issues) => {
    const target = validateEventTargetParams(raw, issues)
    if (!isObject(raw.delivery)) {
      issues.push({ message: 'delivery must be an object', path: ['delivery'] })
    }
    return { ...target, delivery: isObject(raw.delivery) ? raw.delivery : {} }
  }
)
