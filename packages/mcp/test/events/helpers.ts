// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-known-value-widening, quality/no-unsafe-dictionary-type, typescript/no-explicit-any, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-type-assertion */
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { beforeAll, afterAll, afterEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { expect, vi } from 'vitest'
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server'
import { createContextKey, createContext, createServer } from '../../src/index.js'
import { EVENTS_EXTENSION_ID } from '../../src/beta/events/index.js'
import type { EventSpec } from '../../src/beta/events/index.js'
import {
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  verifyStandardWebhookSignature
} from '../../src/beta/events/webhook/index.js'
import { createEventHub, workersEventRuntime } from '../../src/beta/events/workers/index.js'
import type {
  WorkersEventRuntime,
  WorkersEventRuntimeOptions,
  WorkersQueueMessage
} from '../../src/beta/events/workers/index.js'
import type { McpEventHub } from '../../src/beta/events/workers/hub.js'
import type { workersSecretCipher } from '../../src/beta/events/workers/cipher.js'
import type {
  WorkersDurableObjectNamespace,
  WorkersDurableObjectState,
  WorkersMessage,
  WorkersQueue,
  WorkersSqlStorage,
  WorkersSqlStorageValue
} from '../../src/beta/events/workers/types.js'
import { encodeBase64 } from '../../src/openapi/bytes.js'

const realDateNow = Date.now.bind(Date)
export const MODERN_VERSION = '2026-07-28'
export const kUser = createContextKey<string | undefined>(undefined)

let modernRequestId = 1000

export const userContext = (user: string) => ({ context: createContext().set(kUser, user) })

export function base64Sentinel(value: string): string {
  return `=?base64?${encodeBase64(new TextEncoder().encode(value))}?=`
}

export const makeBytes = (seed: number, mult: number): Uint8Array =>
  Uint8Array.from({ length: 32 }, (_, i) => (seed + i * mult) & 0xff)

export const makeSecret = (seed: number) => {
  const bytes = makeBytes(seed, 7)
  return { header: `whsec_${encodeBase64(bytes)}`, bytes }
}

export const makeAesKey = (seed: number) => {
  const bytes = makeBytes(seed, 13)
  return { base64: encodeBase64(bytes), bytes }
}

export const SECRET_A = makeSecret(1).header
export const SECRET_B = makeSecret(2).header
export const SECRET_ROTATED = makeSecret(3).header

export function stubClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs
  vi.spyOn(Date, 'now').mockImplementation(() => currentMs)
  return {
    now: () => currentMs,
    advance: (deltaMs: number) => {
      currentMs += deltaMs
    }
  }
}

/**
 * Builds a 2026-07-28 Streamable HTTP JSON-RPC POST request with standard
 * SEP-2243 routing headers (`MCP-Protocol-Version`, `Mcp-Method`, and
 * `Mcp-Name` when `mcpName` is specified or inferred from `params.name`).
 */
export function modernRequest(
  method: string,
  params: Record<string, unknown> = {},
  init: {
    readonly id?: number | string
    readonly signal?: AbortSignal
    readonly headers?: Record<string, string | undefined>
    readonly mcpName?: string | null
    readonly mcpMethod?: string | null
    readonly protocolVersion?: string
  } = {}
): Request {
  const version = init.protocolVersion ?? MODERN_VERSION
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  headers.set('accept', 'application/json, text/event-stream')
  headers.set('mcp-protocol-version', version)

  if (init.mcpMethod !== null) {
    headers.set('mcp-method', init.mcpMethod ?? method)
  }

  const inferredName =
    init.mcpName !== undefined
      ? init.mcpName
      : (method === 'tools/call' ||
            method === 'events/poll' ||
            method === 'events/stream' ||
            method === 'events/subscribe' ||
            method === 'events/unsubscribe') &&
          typeof params.name === 'string'
        ? params.name
        : null
  if (inferredName !== null) {
    headers.set('mcp-name', inferredName)
  }

  for (const [key, value] of Object.entries(init.headers ?? {})) {
    if (value === undefined) {
      headers.delete(key)
    } else {
      headers.set(key, value)
    }
  }

  const body = {
    jsonrpc: '2.0',
    id: init.id ?? ++modernRequestId,
    method,
    params: {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: version,
        [CLIENT_CAPABILITIES_META_KEY]: {
          extensions: {
            [EVENTS_EXTENSION_ID]: {}
          }
        },
        ...(typeof params._meta === 'object' && params._meta !== null && params._meta)
      }
    }
  }

  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(init.signal !== undefined && { signal: init.signal })
  })
}

export type FetchableServer = { fetch(req: Request, opts?: any): Promise<Response> }

export async function sendModern(
  server: FetchableServer,
  method: string,
  params: Record<string, unknown> = {},
  init?: Parameters<typeof modernRequest>[2]
): Promise<{ readonly status: number; readonly response: Response; readonly body: any }> {
  const response = await server.fetch(modernRequest(method, params, init))
  const text = await response.text()
  const body = text.startsWith('{') ? JSON.parse(text) : text
  return { status: response.status, response, body }
}

export async function rpc(
  server: FetchableServer,
  method: string,
  params: Record<string, unknown> = {},
  user?: string
): Promise<any> {
  return (
    await server.fetch(modernRequest(method, params), user ? userContext(user) : undefined)
  ).json()
}

export function subscribeWebhook(
  server: FetchableServer,
  name: string,
  url: string,
  secret: string,
  opts: {
    user?: string
    arguments?: Record<string, unknown>
    cursor?: string | null
    maxAgeMs?: number
    ttlMs?: number | null
  } = {}
) {
  return rpc(
    server,
    'events/subscribe',
    {
      name,
      ...(opts.arguments !== undefined && { arguments: opts.arguments }),
      ...(opts.cursor !== undefined && { cursor: opts.cursor }),
      ...(opts.maxAgeMs !== undefined && { maxAgeMs: opts.maxAgeMs }),
      ...(opts.ttlMs !== undefined && { ttlMs: opts.ttlMs }),
      delivery: { mode: 'webhook', url, secret }
    },
    opts.user ?? 'alice'
  )
}

export function unsubscribeWebhook(
  server: FetchableServer,
  name: string,
  url: string,
  opts: { user?: string; arguments?: Record<string, unknown> } = {}
) {
  return rpc(
    server,
    'events/unsubscribe',
    {
      name,
      ...(opts.arguments !== undefined && { arguments: opts.arguments }),
      delivery: { mode: 'webhook', url }
    },
    opts.user ?? 'alice'
  )
}

export interface SseReader {
  next(timeoutMs?: number): Promise<any>
  nextOrEnd(timeoutMs?: number): Promise<any>
  drain(timeoutMs?: number): Promise<Array<any>>
  cancel(): Promise<void>
}

export function openSseReader(response: Response): SseReader {
  if (!response.body) {
    throw new Error('Expected SSE response with readable body')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let ended = false
  const queue: Array<any> = []

  function parseBlocks(): void {
    let idx = buffer.indexOf('\n\n')
    while (idx !== -1) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const dataLines: Array<string> = []
      for (const line of block.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
      if (dataLines.length > 0) {
        queue.push(JSON.parse(dataLines.join('\n')))
      }
      idx = buffer.indexOf('\n\n')
    }
  }

  async function readMore(timeoutMs: number): Promise<boolean> {
    if (ended) {
      return false
    }
    const deadline = realDateNow() + timeoutMs
    const remaining = Math.max(1, deadline - realDateNow())
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out waiting for SSE frame after ${timeoutMs}ms`)),
        remaining
      )
    })
    try {
      const result = await Promise.race([reader.read(), timeout])
      if (result.done) {
        ended = true
        buffer += decoder.decode()
        parseBlocks()
        return false
      }
      buffer += decoder.decode(result.value, { stream: true })
      parseBlocks()
      return true
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  return {
    async next(timeoutMs = 2000): Promise<any> {
      while (queue.length === 0) {
        const more = await readMore(timeoutMs)
        if (!more && queue.length === 0) {
          throw new Error('SSE stream ended before next frame arrived')
        }
      }
      return queue.shift()
    },
    async nextOrEnd(timeoutMs = 2000): Promise<any> {
      while (queue.length === 0) {
        const more = await readMore(timeoutMs)
        if (!more && queue.length === 0) {
          return undefined
        }
      }
      return queue.shift()
    },
    async drain(timeoutMs = 2000): Promise<Array<any>> {
      const out: Array<any> = []
      while (true) {
        while (queue.length > 0) {
          out.push(queue.shift())
        }
        if (ended) {
          return out
        }
        await readMore(timeoutMs)
      }
    },
    async cancel(): Promise<void> {
      ended = true
      await reader.cancel().catch(() => {})
    }
  }
}

export interface RecordedWebhook {
  readonly url: string
  readonly headers: Headers
  readonly rawBody: string
  readonly json: any
}

export function createEchoWebhookHandler(
  onDelivery?: (req: RecordedWebhook) => Response | Promise<Response>
): {
  readonly received: Array<RecordedWebhook>
  readonly deliveries: Array<RecordedWebhook>
  readonly verificationCalls: () => number
  readonly handler: (request: Request) => Promise<Response>
} {
  const received: Array<RecordedWebhook> = []
  const deliveries: Array<RecordedWebhook> = []
  let verifications = 0
  return {
    received,
    deliveries,
    verificationCalls: () => verifications,
    async handler(request: Request): Promise<Response> {
      const rawBody = await request.text()
      const json = JSON.parse(rawBody)
      const entry: RecordedWebhook = {
        url: request.url,
        headers: new Headers(request.headers),
        rawBody,
        json
      }
      received.push(entry)
      if (json.type === 'verification') {
        verifications += 1
        return Response.json({ challenge: json.challenge })
      }
      deliveries.push(entry)
      return onDelivery ? onDelivery(entry) : new Response('ok', { status: 200 })
    }
  }
}

const webhooks = setupServer()
// MSW clones the response for observers. Drain its branch so cancellation of
// the receiver's branch can finish under Node's Web Streams implementation.
webhooks.events.on('response:mocked', ({ response }) => {
  void response.arrayBuffer()
})
beforeAll(() => webhooks.listen({ onUnhandledRequest: 'error' }))
afterEach(() => webhooks.resetHandlers())
afterAll(() => webhooks.close())

export function interceptWebhook(handler: (request: Request) => Promise<Response>) {
  webhooks.use(http.post('*', ({ request }) => handler(request)))
}

export function mockVerifiedWebhook(
  onDelivery?: (req: RecordedWebhook) => Response | Promise<Response>
) {
  const echo = createEchoWebhookHandler(onDelivery)
  interceptWebhook(echo.handler)
  return {
    received: echo.received,
    deliveries: echo.deliveries,
    get verificationCalls() {
      return echo.verificationCalls()
    }
  }
}

export function verifySig(req: RecordedWebhook, secret: Uint8Array): Promise<boolean> {
  return verifyStandardWebhookSignature({
    secret,
    // oxlint-disable-next-line typescript/no-non-null-assertion -- The fixture always supplies this field.
    webhookId: req.headers.get(STANDARD_WEBHOOK_ID_HEADER)!,
    // oxlint-disable-next-line typescript/no-non-null-assertion -- The fixture always supplies this field.
    timestampSec: req.headers.get(STANDARD_WEBHOOK_TIMESTAMP_HEADER)!,
    rawBody: req.rawBody,
    // oxlint-disable-next-line typescript/no-non-null-assertion -- The fixture always supplies this field.
    signatureHeader: req.headers.get(STANDARD_WEBHOOK_SIGNATURE_HEADER)!
  })
}

function createSqliteStorage(db: DatabaseSync): WorkersSqlStorage {
  return {
    exec: <
      T extends Record<string, WorkersSqlStorageValue> = Record<string, WorkersSqlStorageValue>
    >(
      query: string,
      ...bindings: ReadonlyArray<unknown>
    ) => {
      const stmt = db.prepare(query)
      const normalized = bindings.map((v) => (v === undefined ? null : (v as never)))
      const trimmed = query.trimStart().toUpperCase()
      const rows =
        trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')
          ? stmt
              .all(...normalized)
              .map((r) => ({ ...(r as Record<string, WorkersSqlStorageValue>) }) as T)
          : (stmt.run(...normalized), [] as Array<T>)
      return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }
    }
  }
}

const EmptyEventHub = createEventHub()

export class SqlitePartition {
  readonly db = new DatabaseSync(':memory:')
  alarmTime: number | null = null
  instance: McpEventHub | undefined
  private txDepth = 0

  constructor(
    readonly name: string,
    private readonly hubFactory?: (state: WorkersDurableObjectState) => McpEventHub,
    private readonly onAlarmOp?: () => Promise<void>
  ) {}

  getInstance(): McpEventHub {
    if (!this.instance) {
      const state: WorkersDurableObjectState = {
        id: { toString: () => this.name, name: this.name },
        storage: {
          sql: createSqliteStorage(this.db),
          setAlarm: async (t: number | Date) => {
            // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
            this.alarmTime = t instanceof Date ? t.getTime() : t
            await this.onAlarmOp?.()
          },
          deleteAlarm: async () => {
            this.alarmTime = null
            await this.onAlarmOp?.()
          },
          getAlarm: async () => this.alarmTime,
          transactionSync: <T>(closure: () => T): T => {
            const sp = this.txDepth > 0 ? `sp_${this.txDepth}` : undefined
            this.txDepth += 1
            this.db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN')
            try {
              const result = closure()
              this.db.exec(sp ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT')
              return result
            } catch (error) {
              this.db.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}` : 'ROLLBACK')
              throw error
            } finally {
              this.txDepth -= 1
            }
          }
        }
      }
      this.instance = this.hubFactory ? this.hubFactory(state) : new EmptyEventHub(state, undefined)
    }
    return this.instance
  }

  restart(): void {
    this.instance = undefined
  }
}

export class SqliteHubNamespace implements WorkersDurableObjectNamespace<string> {
  readonly partitions = new Map<string, SqlitePartition>()

  constructor(
    private readonly hubFactory?: (state: WorkersDurableObjectState) => McpEventHub,
    private readonly onAlarmOp?: () => Promise<void>
  ) {}

  idFromName(name: string): string {
    return name
  }

  get(id: string) {
    let partition = this.partitions.get(id)
    if (!partition) {
      partition = new SqlitePartition(id, this.hubFactory, this.onAlarmOp)
      this.partitions.set(id, partition)
    }
    return {
      fetch: (input: Request | string, init?: RequestInit) =>
        // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
        partition.getInstance().fetch(input instanceof Request ? input : new Request(input, init))
    }
  }

  restartAll(): void {
    for (const p of this.partitions.values()) {
      p.restart()
    }
  }

  async triggerDueAlarms(currentMs: number): Promise<number> {
    let fired = 0
    for (const p of this.partitions.values()) {
      if (p.alarmTime !== null && p.alarmTime <= currentMs) {
        p.alarmTime = null
        await p.getInstance().alarm()
        fired += 1
      }
    }
    return fired
  }

  dumpAllSqlText(name: string): string {
    const p = this.partitions.get(name)
    if (!p) {
      return ''
    }
    const tables = p.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
    return JSON.stringify(
      Object.fromEntries(
        tables.map(({ name: t }) => [t, p.db.prepare(`SELECT * FROM "${t}"`).all()])
      )
    )
  }
}

export function wrapHub(
  base: WorkersDurableObjectNamespace<string>,
  intercept: (
    pathname: string,
    next: () => Promise<Response>,
    input: Request | string,
    init?: RequestInit
  ) => Promise<Response>
): WorkersDurableObjectNamespace<string> {
  return {
    idFromName: (n) => base.idFromName(n),
    get: (id) => {
      const stub = base.get(id)
      return {
        fetch: (input, init) =>
          intercept(
            new URL(typeof input === 'string' ? input : input.url).pathname,
            () => stub.fetch(input, init),
            input,
            init
          )
      }
    }
  }
}

export interface QueuedEntry {
  readonly id: string
  readonly body: unknown
  attempts: number
  availableAtMs: number
}

export class MockWorkersQueue implements WorkersQueue<WorkersQueueMessage> {
  readonly pending: Array<QueuedEntry> = []
  readonly allSent: Array<unknown> = []
  readonly ackedIds: Array<string> = []
  readonly retries: Array<{
    readonly id: string
    readonly attempt: number
    readonly delaySeconds: number | undefined
  }> = []
  private msgSeq = 0

  constructor(private readonly getNow: () => number) {}

  async send(
    message: WorkersQueueMessage,
    options?: { readonly delaySeconds?: number }
  ): Promise<void> {
    const cloned = structuredClone(message)
    this.allSent.push(cloned)
    this.pending.push({
      id: `qmsg_${++this.msgSeq}`,
      body: cloned,
      attempts: 1,
      availableAtMs: this.getNow() + (options?.delaySeconds ?? 0) * 1000
    })
  }

  async sendBatch(
    messages: Iterable<{ readonly body: WorkersQueueMessage; readonly delaySeconds?: number }>
  ): Promise<void> {
    for (const item of messages) {
      await this.send(
        item.body,
        item.delaySeconds !== undefined ? { delaySeconds: item.delaySeconds } : undefined
      )
    }
  }

  async deliverIndex(runtime: WorkersEventRuntime, index: number): Promise<void> {
    const entry = this.pending.splice(index, 1)[0]
    if (!entry) {
      throw new Error(`No queued message at index ${index}`)
    }
    await this.deliverEntries(runtime, [entry])
  }

  async drainDue(runtime: WorkersEventRuntime): Promise<number> {
    let delivered = 0
    while (true) {
      const currentMs = this.getNow()
      const due: Array<QueuedEntry> = []
      for (let i = 0; i < this.pending.length;) {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- The fixture always supplies this field.
        if (this.pending[i]!.availableAtMs <= currentMs) {
          // oxlint-disable-next-line typescript/no-non-null-assertion -- The fixture always supplies this field.
          due.push(this.pending.splice(i, 1)[0]!)
        } else {
          i += 1
        }
      }
      if (due.length === 0) {
        break
      }
      delivered += due.length
      await this.deliverEntries(runtime, due)
    }
    return delivered
  }

  async deliverRawBatch(runtime: WorkersEventRuntime, bodies: ReadonlyArray<unknown>) {
    const acked: Array<number> = []
    const retried: Array<{ readonly index: number; readonly delaySeconds: number | undefined }> = []
    await runtime.queue({
      queue: 'test-events',
      messages: bodies.map((body, idx) => ({
        id: `raw_${idx}`,
        body,
        attempts: 1,
        ack: () => acked.push(idx),
        retry: (opts) => retried.push({ index: idx, delaySeconds: opts?.delaySeconds })
      }))
    })
    return { acked, retried }
  }

  private async deliverEntries(
    runtime: WorkersEventRuntime,
    entries: Array<QueuedEntry>
  ): Promise<void> {
    const messages: Array<WorkersMessage<unknown>> = entries.map((entry) => ({
      id: entry.id,
      body: entry.body,
      attempts: entry.attempts,
      ack: () => {
        this.ackedIds.push(entry.id)
      },
      retry: (opts) => {
        this.retries.push({
          id: entry.id,
          attempt: entry.attempts,
          delaySeconds: opts?.delaySeconds
        })
        entry.attempts += 1
        entry.availableAtMs = this.getNow() + (opts?.delaySeconds ?? 0) * 1000
        this.pending.push(entry)
      }
    }))
    await runtime.queue({ messages, queue: 'test-events' })
  }
}

export function createWorkersHubFactory(
  events: ReadonlyArray<EventSpec>
): (state: WorkersDurableObjectState) => McpEventHub {
  const ConfiguredHub = createEventHub({ events })
  return (state) => new ConfiguredHub(state, undefined)
}

export function createWorkersFixture(opts: {
  readonly name: string
  readonly events: ReadonlyArray<EventSpec>
  readonly keySeed?: number
  readonly hub?: WorkersDurableObjectNamespace<string>
  readonly hubFactory?: (state: WorkersDurableObjectState) => McpEventHub
  readonly onAlarmOp?: () => Promise<void>
  readonly runtimeOptions?: Partial<WorkersEventRuntimeOptions>
  readonly onDelivery?: (req: RecordedWebhook) => Response | Promise<Response>
  readonly webhooks?: boolean
}) {
  const clock = stubClock()
  const hubFactory = opts.hubFactory ?? createWorkersHubFactory(opts.events)
  const baseHub = new SqliteHubNamespace(hubFactory, opts.onAlarmOp)
  const hub = opts.hub ?? baseHub
  const queue = new MockWorkersQueue(clock.now)
  const aesKey = makeAesKey(opts.keySeed ?? 42)
  const webhook = opts.webhooks === false ? undefined : mockVerifiedWebhook(opts.onDelivery)
  const runtime = workersEventRuntime({
    hub,
    ...(opts.webhooks !== false && { queue, secretKey: aesKey.base64, strictlyPublicFetch: true }),
    ...opts.runtimeOptions
  })
  const server = createServer({
    name: opts.name,
    version: '1.0.0',
    events: opts.events,
    eventRuntime: runtime,
    resolvePrincipal: (ctx) => ctx.get(kUser)
  })
  return { clock, baseHub, hub, queue, aesKey, runtime, server, webhook }
}

export async function seedHubSubscription(
  hub: WorkersDurableObjectNamespace<string>,
  cipher: ReturnType<typeof workersSecretCipher>,
  secret: Uint8Array,
  opts: {
    subscriptionId: string
    event: string
    serverName: string
    canonicalArgs: string
    url: string
    currentMs: number
    expiresAtMs: number | null
    principal?: string
  }
) {
  const stub = hub.get(hub.idFromName(opts.event))
  const principal = opts.principal ?? 'alice'
  const checkRes = await stub.fetch('https://mcp-event-hub/verification-check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subscriptionId: opts.subscriptionId,
      principal,
      event: opts.event,
      canonicalArgs: opts.canonicalArgs,
      canonicalUrl: opts.url,
      currentMs: opts.currentMs
    })
  })
  expect(checkRes.status).toBe(200)
  const check = (await checkRes.json()) as { operationId: string }
  const res = await stub.fetch('https://mcp-event-hub/subscribe-activate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...opts,
      operationId: check.operationId,
      principal,
      sealedSecret: await cipher.encrypt(secret, {
        serverName: opts.serverName,
        subscriptionId: opts.subscriptionId
      }),
      cursor: null,
      config: { maxJournalSize: 100 }
    })
  })
  expect(res.status).toBe(200)
}

export const publishToHub = async (
  hub: WorkersDurableObjectNamespace<string>,
  event: string,
  eventId: string,
  data: Record<string, unknown>,
  currentMs: number
) =>
  (await (
    await hub.get(hub.idFromName(event)).fetch('https://mcp-event-hub/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        occurrence: { eventId, name: event, timestamp: new Date(currentMs).toISOString(), data },
        currentMs
      })
    })
  ).json()) as {
    seq: number
    eventJobs: ReadonlyArray<{ subscriptionId: string; eventSeq: number }>
  }

let requestId = 0

/**
 * An HTTP request carrying one JSON-RPC request, as a stateless 2025-06-18 client sends it.
 */
export function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
  init: { readonly headers?: HeadersInit; readonly signal?: AbortSignal } = {}
): Request {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json')
  headers.set('accept', 'application/json, text/event-stream')
  if (!headers.has('mcp-protocol-version')) {
    headers.set('mcp-protocol-version', '2025-06-18')
  }
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
    ...(init.signal && { signal: init.signal })
  })
}
