import type { EventFields } from './event.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { decodeBase64, encodeBase64 } from '../../openapi/bytes.js'

// A private per-request observation shared by the built-in runtimes and
// the extension. Fresh subscriptions reserve absence until activation.
export const refreshGuard = Symbol('refreshGuard')
export interface RefreshGuard {
  readonly [refreshGuard]?: { version?: string; reservation?: string; release?: () => void }
}

export const DEFAULT_MAX_JOURNAL_SIZE = 1000
export const DEFAULT_MAX_EVENTS = 100
export const DEFAULT_NEXT_POLL_MS = 30_000
export const DEFAULT_HEARTBEAT_MS = 15_000
export const MIN_HEARTBEAT_MS = 1000
export const MAX_HEARTBEAT_MS = 60_000
export const DEFAULT_DELIVERY_TIMEOUT_MS = 5000
export const DEFAULT_MAX_RETRY_ATTEMPTS = 4
export const DEFAULT_RETRY_BASE_DELAY_MS = 1000
export const DEFAULT_VERIFICATION_CACHE_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_VERIFICATION_THROTTLE = { maxAttempts: 10, windowMs: 60_000 } as const

/**
 * Default maximum serialized webhook delivery body size in bytes (256 KiB).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES = 256 * 1024

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

// oxlint-disable-next-line no-control-regex -- Reject control characters in protocol headers.
export const CONTROL_CHARS = /[\u0000-\u001F\u007F]/

export interface DecodedCursor {
  readonly epoch: string
  readonly event: string
  readonly seq: number
}

export function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function decodeBase64Url(value: string): string {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/')
  const padLen = (4 - (padded.length % 4)) % 4
  const bytes = decodeBase64(padded + '='.repeat(padLen))
  return utf8Decoder.decode(bytes)
}

export function encodeCursor(epoch: string, event: string, seq: number): string {
  return encodeBase64Url(utf8Encoder.encode(JSON.stringify({ v: 1, e: epoch, n: event, s: seq })))
}

export function decodeCursor(raw: string, expectedEvent: string): DecodedCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(decodeBase64Url(raw))
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor')
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Inspect the object fields after the runtime shape check.
  const obj = parsed as EventFields
  if (
    obj.v !== 1 ||
    typeof obj.e !== 'string' ||
    obj.e.length === 0 ||
    typeof obj.n !== 'string' ||
    obj.n !== expectedEvent ||
    typeof obj.s !== 'number' ||
    !Number.isSafeInteger(obj.s) ||
    obj.s < 0
  ) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor')
  }
  return { epoch: obj.e, event: obj.n, seq: obj.s }
}

export function resolveHeartbeatMs(
  requested: number | undefined,
  defaultHeartbeatMs = DEFAULT_HEARTBEAT_MS
): number {
  if (requested === undefined) {
    return defaultHeartbeatMs
  }
  const minMs = Math.min(MIN_HEARTBEAT_MS, defaultHeartbeatMs)
  const maxMs = Math.max(MAX_HEARTBEAT_MS, defaultHeartbeatMs)
  return Math.min(Math.max(requested, minMs), maxMs)
}

export function assertPositiveInt(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`)
  }
}

export function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`)
  }
}
