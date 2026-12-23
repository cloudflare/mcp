import type { EventMatcher, EventOccurrence, EventSpec } from './event.js'

// Filter arguments cross a JSON boundary when the hub persists or reuses them.
// Reject rather than silently coercing a transform result (e.g. Date to string).
export function isJsonFilter(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0)
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    return false
  }

  const array = Array.isArray(value)
  const prototype: unknown = Object.getPrototypeOf(value)
  if (
    array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
  ) {
    return false
  }
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) {
    return false
  }
  ancestors.add(value)
  for (const [i, key] of keys.entries()) {
    if (array && key === 'length') {
      continue
    }
    if (typeof key !== 'string' || (array && key !== String(i))) {
      return false
    }
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field?.enumerable || !('value' in field) || !isJsonFilter(field.value, ancestors)) {
      return false
    }
  }
  ancestors.delete(value)
  return true
}

/** Re-evaluate a registered matcher against the same JSON consumed by a cold hub. */
export function canonicalMatcher(definition: EventSpec) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases the event's schema-specific types after validation.
  const matches = definition.matches as EventMatcher<unknown, unknown> | undefined
  if (!matches) {
    return undefined
  }
  return (canonicalArgs: string, occurrence: EventOccurrence): boolean => {
    let args: unknown
    try {
      args = JSON.parse(canonicalArgs)
    } catch {
      return false
    }
    return matches({ args, occurrence })
  }
}
