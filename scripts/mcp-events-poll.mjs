import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'

const PROTOCOL_VERSION = '2026-07-28'
const EVENTS_EXTENSION = 'io.modelcontextprotocol/events'
const DEFAULT_MCP_URL = 'http://localhost:2529/mcp'
const REQUEST_TIMEOUT_MS = 30_000
const MAX_REPLY_BYTES = 1024 * 1024
const MIN_POLL_MS = 1000
const MAX_DRAIN_POLLS = 20
const MAX_LIST_PAGES = 10
const MAX_RECENT = 1000
const USAGE = `Usage:
  npm run events:poll -- pages --project <name> [--environment production|preview] [--event started|succeeded|failed] [--smoke] [--checkpoint <path>]
  npm run events:poll -- issues [--service <worker>] [--smoke] [--checkpoint <path>]
Environment: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, MCP_URL (default ${DEFAULT_MCP_URL})`

class PollError extends Error {}
class UsageError extends PollError {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const Environment = z.enum(['production', 'preview'])
const PagesKind = z.enum(['started', 'succeeded', 'failed'])
const exactly = (value, fallback) => (value === undefined ? fallback : z.literal(value))

const SOURCES = {
  pages: {
    event: 'cloudflare.pages.deployment',
    options: z
      .object({
        project: z
          .string()
          .max(58)
          .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/),
        environment: Environment.optional(),
        event: PagesKind.optional()
      })
      .strict(),
    arguments: ({ project, environment, event }) => ({
      project_name: project,
      ...(environment && { environment }),
      ...(event && { event })
    }),
    payload: (args) =>
      z.strictObject({
        id: z.string().regex(UUID),
        project_name: z.literal(args.project_name),
        environment: exactly(args.environment, Environment),
        event: exactly(args.event, PagesKind)
      }),
    describe: (data) => `pages ${data.event} (${data.environment})`,
    refusal: 'allow Pages Metadata Read for the account and check the project name'
  },
  issues: {
    event: 'cloudflare.workers.issue_created',
    options: z.object({ service: z.string().trim().min(1).max(128).optional() }).strict(),
    arguments: ({ service }) => (service ? { service } : {}),
    payload: (args) =>
      z.strictObject({
        id: z.string().min(1),
        service: exactly(args.service, z.string()),
        title: z.string(),
        created: z.iso.datetime({ offset: true })
      }),
    describe: () => 'issue created',
    refusal:
      'allow Workers Observability Read for the account and check Workers Observability is on'
  }
}

const ERROR_NAMES = {
  [-32_601]: 'MethodNotFound',
  [-32_602]: 'InvalidParams',
  [-32_603]: 'InternalError',
  [-32_020]: 'HeaderMismatch',
  [-32_023]: 'NotFound',
  [-32_024]: 'Forbidden',
  [-32_026]: 'Unsupported'
}

const JsonRpcReply = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), data: z.unknown().optional() }).optional()
})
const DiscoverResult = z.object({
  capabilities: z.object({ extensions: z.record(z.string(), z.unknown()).optional() })
})
const ListResult = z.object({
  resultType: z.literal('complete'),
  events: z.array(z.object({ name: z.string(), delivery: z.array(z.string()) })),
  nextCursor: z.string().max(4096).optional()
})
const pollResult = (source, args) =>
  z.object({
    resultType: z.literal('complete'),
    events: z
      .array(
        z.object({
          eventId: z.string().min(1).max(512),
          name: z.literal(source.event),
          timestamp: z.iso.datetime({ offset: true }),
          data: source.payload(args)
        })
      )
      .max(100),
    cursor: z.string().min(1).max(4096),
    truncated: z.boolean(),
    hasMore: z.boolean(),
    nextPollMs: z.int().min(0).max(3_600_000)
  })

const Checkpoint = z.strictObject({
  version: z.literal(1),
  binding: z.strictObject({
    endpoint: z.string(),
    event: z.string(),
    account: z.string(),
    filters: z.record(z.string(), z.string())
  }),
  cursor: z.string().min(1).max(4096),
  recent: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(MAX_RECENT),
  nextPollAt: z.int().nonnegative()
})
function parse(schema, value, what) {
  const parsed = schema.safeParse(value)
  if (parsed.success) {
    return parsed.data
  }
  const [issue] = parsed.error.issues
  throw new PollError(
    `${what}: malformed reply at ${issue.path.join('.') || 'root'} (${issue.code})`
  )
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
function trustedEndpoint(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new UsageError('MCP_URL is not a URL')
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/mcp') {
    throw new UsageError('MCP_URL must end in /mcp without credentials, query or fragment')
  }
  const loopback =
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const cloudflare =
    url.protocol === 'https:' &&
    url.port === '' &&
    /^(?:pr-[1-9][0-9]*\.)?mcp\.cloudflare\.com$/.test(url.hostname)
  if (!loopback && !cloudflare) {
    throw new UsageError(
      'MCP_URL must be http on localhost, https://mcp.cloudflare.com or https://pr-<number>.mcp.cloudflare.com'
    )
  }
  return url
}

function parseConfig(argv, env) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        project: { type: 'string' },
        environment: { type: 'string' },
        event: { type: 'string' },
        service: { type: 'string' },
        smoke: { type: 'boolean' },
        checkpoint: { type: 'string' }
      }
    })
  } catch {
    throw new UsageError('unknown or incomplete option')
  }
  const { smoke = false, checkpoint, ...options } = parsed.values
  if (checkpoint !== undefined && !checkpoint.trim()) {
    throw new UsageError('--checkpoint needs a path')
  }
  const [name, ...extra] = parsed.positionals
  if (extra.length > 0 || !Object.hasOwn(SOURCES, name ?? '')) {
    throw new UsageError('name one event source: pages or issues')
  }
  const source = SOURCES[name]
  const checked = source.options.safeParse(options)
  if (!checked.success) {
    const [issue] = checked.error.issues
    throw new UsageError(`invalid option --${issue.keys?.[0] ?? issue.path[0]}`)
  }
  const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? ''
  if (!/^[a-f0-9]{32}$/.test(accountId)) {
    throw new UsageError('set CLOUDFLARE_ACCOUNT_ID to a 32-character account ID')
  }
  if (!/^[\u0021-\u007e]+$/.test(env.CLOUDFLARE_API_TOKEN ?? '')) {
    throw new UsageError('set CLOUDFLARE_API_TOKEN')
  }
  const filters = source.arguments(checked.data)
  return {
    source,
    filters,
    arguments: { account_id: accountId, ...filters },
    accountHash: sha256(accountId),
    token: env.CLOUDFLARE_API_TOKEN,
    endpoint: trustedEndpoint(env.MCP_URL || DEFAULT_MCP_URL),
    smoke,
    checkpoint
  }
}

async function readCapped(response) {
  if (!response.body) {
    throw new PollError('empty response')
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) {
      break
    }
    size += value.byteLength
    if (size > MAX_REPLY_BYTES) {
      // Cancellation of a tee can wait for the other reader.
      void reader.cancel().catch(() => {})
      throw new PollError('reply larger than 1 MiB')
    }
    chunks.push(value)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}
function replyTo(id, contentType, text) {
  const candidates = contentType.startsWith('text/event-stream')
    ? text.split(/\r?\n\r?\n/).map((frame) =>
        frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n')
      )
    : contentType.startsWith('application/json')
      ? [text]
      : []
  for (const candidate of candidates) {
    try {
      const reply = JsonRpcReply.safeParse(JSON.parse(candidate))
      if (
        reply.success &&
        reply.data.id === id &&
        (reply.data.result === undefined) !== (reply.data.error === undefined)
      ) {
        return reply.data
      }
    } catch {
      // Not JSON: another frame may hold the reply.
    }
  }
  return undefined
}

function createClient({ endpoint, token, source, signal }) {
  let nextId = 1
  return async function call(method, params = {}) {
    const id = nextId++
    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': PROTOCOL_VERSION,
          'Mcp-Method': method,
          ...(typeof params.name === 'string' && { 'Mcp-Name': params.name })
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
              'io.modelcontextprotocol/clientInfo': { name: 'mcp-events-poll', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: { [EVENTS_EXTENSION]: {} }
              }
            }
          }
        })
      })
    } catch (error) {
      signal.throwIfAborted()
      throw new PollError(
        error?.name === 'TimeoutError'
          ? `${method}: no reply within ${REQUEST_TIMEOUT_MS / 1000}s`
          : `${method}: request failed (network error or redirect)`
      )
    }
    const reply = replyTo(
      id,
      response.headers.get('content-type') ?? '',
      await readCapped(response)
    )
    if (reply?.error) {
      const name = ERROR_NAMES[reply.error.code] ?? `error ${reply.error.code}`
      const stepUp =
        typeof reply.error.data === 'object' &&
        reply.error.data &&
        'mcp/www_authenticate' in reply.error.data
      throw new PollError(
        `${method} refused: ${name}` +
          (name === 'Forbidden' ? `; ${source.refusal}` : '') +
          (stepUp ? ' (the server asks for a scope step-up)' : '')
      )
    }
    if (!response.ok) {
      const stepUp = /insufficient_scope/.test(response.headers.get('www-authenticate') ?? '')
      throw new PollError(
        `${method} refused: HTTP ${response.status}` +
          (stepUp ? `, insufficient_scope; ${source.refusal}` : '')
      )
    }
    if (!reply || !('result' in reply)) {
      throw new PollError(`${method}: malformed reply (no JSON-RPC result)`)
    }
    return reply.result
  }
}

async function discover(call, source) {
  const { capabilities } = parse(DiscoverResult, await call('server/discover'), 'server/discover')
  const settings = capabilities.extensions?.[EVENTS_EXTENSION]
  if (typeof settings !== 'object' || settings === null) {
    throw new PollError(`server/discover: the server does not declare ${EVENTS_EXTENSION}`)
  }
  let cursor
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const list = parse(
      ListResult,
      await call('events/list', cursor ? { cursor } : {}),
      'events/list'
    )
    const descriptor = list.events.find((event) => event.name === source.event)
    if (descriptor) {
      if (!descriptor.delivery.includes('poll')) {
        throw new PollError(`events/list: ${source.event} does not offer poll delivery`)
      }
      return
    }
    if (!list.nextCursor || list.nextCursor === cursor) {
      throw new PollError(`events/list: the server does not list ${source.event}`)
    }
    cursor = list.nextCursor
  }
  throw new PollError(`events/list: ${source.event} not found in ${MAX_LIST_PAGES} pages`)
}

async function loadCheckpoint(path, binding) {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }
    throw new PollError('checkpoint: cannot inspect file')
  }
  if (!info.isFile() || info.size > 128 * 1024) {
    throw new PollError('checkpoint: expected a small regular file')
  }
  if (info.mode & 0o077) {
    throw new PollError('checkpoint: other users can read it; use chmod 600')
  }
  let saved
  try {
    saved = Checkpoint.parse(JSON.parse(await readFile(path, 'utf8')))
  } catch {
    throw new PollError('checkpoint: invalid file; refusing to use or replace it')
  }
  for (const key of Object.keys(binding)) {
    if (!isDeepStrictEqual(saved.binding[key], binding[key])) {
      throw new PollError(`checkpoint: written for different ${key}; use another file`)
    }
  }
  return saved
}

async function saveCheckpoint(path, previous, state) {
  if (!isDeepStrictEqual(previous, await loadCheckpoint(path, state.binding))) {
    throw new PollError('checkpoint: file changed during polling')
  }
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    await rename(tmp, path)
  } catch {
    await unlink(tmp).catch(() => {})
    throw new PollError('checkpoint: could not save file')
  }
}

function nextIds(source, previous, page) {
  if (page.truncated) {
    throw new PollError('gap: the server says truncated; events may be missing')
  }
  if (!previous && (page.events.length || page.hasMore)) {
    throw new PollError('bootstrap: a null cursor must start from now')
  }
  if (
    (page.hasMore && !page.events.length) ||
    (page.events.length && page.cursor === previous?.cursor)
  ) {
    throw new PollError('no progress: expected events and a new cursor')
  }
  const ids = new Set(previous?.recent)
  for (const event of page.events) {
    const hash = sha256(event.eventId)
    if (ids.has(hash)) {
      throw new PollError(
        `duplicate: ${event.timestamp} ${source.describe(event.data)} was already delivered`
      )
    }
    ids.add(hash)
  }
  return [...ids].slice(-MAX_RECENT)
}

export async function run({
  argv,
  env,
  signal = new AbortController().signal,
  now = Date.now,
  sleep = (ms, abort) => delay(ms, undefined, { signal: abort }),
  write = console.log
}) {
  let config
  try {
    config = parseConfig(argv, env)
    const { source, checkpoint, smoke } = config
    const call = createClient({ ...config, signal })
    const schema = pollResult(source, config.arguments)
    const binding = {
      endpoint: config.endpoint.href,
      event: source.event,
      account: config.accountHash,
      filters: config.filters
    }
    let state = checkpoint ? await loadCheckpoint(checkpoint, binding) : null
    await discover(call, source)
    write(`discovered ${source.event} with poll delivery`)
    if (state) {
      write('resuming from the checkpoint')
    }
    let delivered = 0
    let drain = 0
    let round = 0
    while (true) {
      const remaining = (state?.nextPollAt ?? 0) - now()
      if (remaining > 3_600_000) {
        throw new PollError('checkpoint: next poll is more than an hour away')
      }
      if (remaining > 0) {
        await sleep(remaining, signal)
      }
      const request = {
        name: source.event,
        arguments: config.arguments,
        cursor: state?.cursor ?? null
      }
      const page = parse(schema, await call('events/poll', request), 'events/poll')
      const recent = nextIds(source, state, page)
      if (page.hasMore && ++drain >= MAX_DRAIN_POLLS) {
        throw new PollError('backlog did not drain')
      }
      const wait = page.hasMore ? 0 : Math.max(MIN_POLL_MS, page.nextPollMs)
      const next = { version: 1, binding, cursor: page.cursor, recent, nextPollAt: now() + wait }
      const bootstrap = !state
      if (checkpoint) {
        await saveCheckpoint(checkpoint, state, next)
      }
      state = next
      if (bootstrap) {
        write(`bootstrap ok: access checked, no history; next poll in ${wait / 1000}s`)
        continue
      }
      for (const event of page.events) {
        write(`event ${event.timestamp} ${source.describe(event.data)}`)
      }
      delivered += page.events.length
      if (page.hasMore) {
        continue
      }
      if (smoke) {
        write(
          delivered
            ? `smoke passed: resumed with ${delivered} event(s) delivered`
            : 'smoke passed: quiet, so no live event delivery was observed'
        )
        return 0
      }
      write(`round ${++round}: ${delivered || 'quiet'}; next poll in ${wait / 1000}s`)
      delivered = 0
      drain = 0
    }
  } catch (error) {
    if (signal.aborted) {
      write('stopped')
      return config?.smoke ? 130 : 0
    }
    if (error instanceof UsageError) {
      write(error.message + '\n' + USAGE)
      return 2
    }
    if (error instanceof PollError) {
      write(`FAIL ${error.message}`)
    } else {
      write('FAIL unexpected error reading response or checkpoint')
    }
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  process.exitCode = await run({
    argv: process.argv.slice(2),
    env: process.env,
    signal: controller.signal
  })
}
