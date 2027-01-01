import { z } from 'zod'

/** What every poll-only event shares: the `events/poll` params, errors and cursor encoding. */

export const NEXT_POLL_MS = 60_000
export const MOST_EVENTS_PER_POLL = 100
const MAX_CURSOR_LENGTH = 4096

export const PollParams = z
  .object({
    name: z.string().max(256),
    arguments: z.unknown(),
    cursor: z.string().nullable().optional(),
    maxAgeMs: z.number().int().nonnegative().optional(),
    maxEvents: z.number().int().positive().optional(),
    _meta: z.record(z.string(), z.unknown()).optional()
  })
  .strict()
export type PollParams = z.infer<typeof PollParams>

/** The event type exists, but not in the requested delivery mode. */
export class DeliveryModeUnsupported extends Error {
  readonly _tag = 'DeliveryModeUnsupported' as const

  constructor(readonly mode: 'poll' | 'webhook') {
    super(`This event does not offer ${mode} delivery`)
  }
}

/** Poll arguments or cursor that no poll of this event accepts. */
export class InvalidPollParams extends Error {
  readonly _tag = 'InvalidPollParams' as const
}

/**
 * A position in a list ordered by creation time, in milliseconds, then id.
 * `id: null` stands past every item of that millisecond.
 */
export interface Position {
  readonly created: number
  readonly id: string | null
}

/** Orders positions oldest first. */
export function comparePositions(left: Position, right: Position) {
  if (left.created !== right.created) {
    return left.created - right.created
  }
  if (left.id === right.id) {
    return 0
  }
  if (left.id === null || right.id === null) {
    return left.id === null ? 1 : -1
  }
  return left.id < right.id ? -1 : 1
}

/** Parse a cursor a previous poll returned. @throws {InvalidPollParams} When it is not one `schema` accepts. */
export function decodeCursor<T>(schema: z.ZodType<T>, value: string): T {
  try {
    if (value.length > MAX_CURSOR_LENGTH) {
      throw new Error('too long')
    }
    const json = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
    const bytes = Uint8Array.from(json, (character) => character.charCodeAt(0))
    return schema.parse(JSON.parse(new TextDecoder().decode(bytes)))
  } catch {
    throw new InvalidPollParams('Invalid cursor: pass the cursor a previous poll returned')
  }
}

export function encodeCursor<T>(cursor: T) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(cursor))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}
