import { createContextKey } from '../../context.js'
import type { HandleContext, ContextKey, Context } from '../../context.js'
import type { ServerEvents } from './runtime.js'

/** @internal */
export const kServerEvents = createContextKey<ServerEvents | undefined>(undefined, {
  description: 'mcp server events'
})

/**
 * The {@link ServerEvents} facade for the current server, allowing static
 * `tool`, `resource`, `prompt`, and event handlers to call
 * `eventsOf(ctx).publish(...)` or `eventsOf(ctx).revoke(...)` without closing
 * over the `server` instance.
 *
 * @throws If called outside a server configured with MCP Events.
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function eventsOf(context: HandleContext): ServerEvents {
  const events = context.get(kServerEvents)
  if (!events) {
    throw new Error(
      'This call has no MCP Events configured: register events on createServer or createEventsExtension'
    )
  }
  return events
}

/**
 * Wraps `values` so `kServerEvents` resolves to `events` (unless already set)
 * without mutating a caller-supplied {@link Context}.
 *
 * @internal
 */
export function withServerEvents(values: Context, events: ServerEvents): Context {
  return {
    get<T>(key: ContextKey<T>): T {
      const value = values.get(key)
      if (value !== undefined || key.id !== kServerEvents.id) {
        return value
      }
      // oxlint-disable-next-line quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- The key identity above establishes the generic context value type.
      return events as unknown as T
    },
    set(key, value) {
      values.set(key, value)
      return this
    },
    delete(key) {
      values.delete(key)
      return this
    }
  }
}
