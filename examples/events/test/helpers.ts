import { EVENTS_EXTENSION_ID } from '@cloudflare/mcp/beta/events'

export const PROTOCOL_VERSION = '2026-07-28'

let nextRpcId = 1

export async function verifyWebhookSignature(input: {
  readonly secret: Uint8Array<ArrayBuffer>
  readonly webhookId: string
  readonly timestampSec: string
  readonly rawBody: string
  readonly signatureHeader: string
}): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    input.secret,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const payload = new TextEncoder().encode(
    `${input.webhookId}.${input.timestampSec}.${input.rawBody}`
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload))
  let binary = ''
  for (const byte of mac) {
    binary += String.fromCharCode(byte)
  }
  const expected = `v1,${btoa(binary)}`
  return input.signatureHeader.trim().split(/\s+/).includes(expected)
}

export function makeWebhookSecret(seed = 3): {
  readonly raw: string
  readonly bytes: Uint8Array<ArrayBuffer>
} {
  const bytes = new Uint8Array(32)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = (i * 17 + seed) & 0xff
  }
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return { raw: `whsec_${btoa(binary)}`, bytes }
}

export function makeBase64Key(seed = 7): string {
  const bytes = new Uint8Array(32)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = (i * 13 + seed) & 0xff
  }
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

export function buildMcpRequestInit(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string | null> = {}
): { readonly method: 'POST'; readonly headers: Record<string, string>; readonly body: string } {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL_VERSION,
    'mcp-method': method,
    'x-demo-user': 'user_alice'
  }

  for (const [key, value] of Object.entries(extraHeaders)) {
    const normalized = key.toLowerCase()
    if (value === null) {
      delete headers[normalized]
    } else {
      headers[normalized] = value
    }
  }

  if (
    (method === 'tools/call' ||
      method === 'events/poll' ||
      method === 'events/stream' ||
      method === 'events/subscribe' ||
      method === 'events/unsubscribe') &&
    typeof params.name === 'string'
  ) {
    headers['mcp-name'] = params.name
  }

  return {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: nextRpcId++,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientCapabilities': {
            extensions: {
              [EVENTS_EXTENSION_ID]: {}
            }
          }
        }
      }
    })
  }
}

export function mcpPost(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string | null> = {}
): Request {
  return new Request('http://localhost:5173/mcp', buildMcpRequestInit(method, params, extraHeaders))
}

export interface SseEvent {
  readonly event?: string
  readonly data: string
}

export async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number } = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const intervalMs = options.intervalMs ?? 50
  const deadline = Date.now() + timeoutMs
  let lastValue = await check()
  while (!predicate(lastValue)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    lastValue = await check()
  }
  return lastValue
}

/**
 * Incrementally parses `text/event-stream` SSE events from a streaming Response body.
 */
export function createSseReader(body: ReadableStream<Uint8Array>): {
  nextEvent(timeoutMs?: number): Promise<SseEvent>
  cancel(): Promise<void>
} {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const queued: Array<SseEvent> = []

  const drainBuffer = () => {
    while (true) {
      const normalized = buffer.replace(/\r\n/g, '\n')
      const splitIndex = normalized.indexOf('\n\n')
      if (splitIndex === -1) {
        buffer = normalized
        return
      }
      const block = normalized.slice(0, splitIndex)
      buffer = normalized.slice(splitIndex + 2)

      let eventName: string | undefined
      const dataLines: Array<string> = []
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) {
          continue
        }
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          const value = line.slice(5)
          dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
        }
      }
      if (dataLines.length > 0) {
        queued.push({
          ...(eventName !== undefined && { event: eventName }),
          data: dataLines.join('\n')
        })
      }
    }
  }

  return {
    async nextEvent(timeoutMs = 10_000): Promise<SseEvent> {
      drainBuffer()
      if (queued.length > 0) {
        return queued.shift()!
      }
      const deadline = Date.now() + timeoutMs
      while (queued.length === 0) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw new Error(`Timed out after ${timeoutMs}ms waiting for SSE frame`)
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const readResult = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE frame`)),
              remaining
            )
          })
        ]).finally(() => {
          if (timer !== undefined) {
            clearTimeout(timer)
          }
        })
        if (readResult.done) {
          throw new Error('SSE stream ended before expected event arrived')
        }
        buffer += decoder.decode(readResult.value, { stream: true })
        drainBuffer()
      }
      return queued.shift()!
    },
    async cancel(): Promise<void> {
      await reader.cancel().catch(() => {})
    }
  }
}
