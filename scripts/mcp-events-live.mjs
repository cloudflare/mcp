// Live MCP Events tests against a deployed server, ANS and a subscriber that
// checks every signature. Creates real ANS policies and webhooks in the account.
//
//   export MCP_URL=https://pr-<n>.mcp.cloudflare.com/mcp  # or a local Worker's public URL
//   export CLOUDFLARE_API_TOKEN=...   # the client's bearer, also used for ANS: Notifications Edit, Account Settings Read
//   export CLOUDFLARE_ACCOUNT_ID=...
//
//   npm run events:live -- list
//   npm run events:live -- run [--types a,b] [--filters '{...}'] [--arguments '{...}']
//   npm run events:live -- watch [--types a] [--filters '{...}'] [--arguments '{...}'] [--status 503]
//   npm run events:live -- cleanup --subscription sub_<64 hex>
//
// list     server/discover's events capability and every event events/list offers.
// run      for each type: subscribe → policy test → signed delivery → refresh →
//          refresh with a new key → policy test → unsubscribe → ANS holds nothing.
//          Prints each subscription ID as soon as it has one. Exits 1 on the first
//          failed check.
// watch    subscribes to one type, prints each delivery, refreshes before refreshBefore
//          and unsubscribes on Ctrl-C. For real alerts (policy tests skip filters), and
//          with --status 503 to watch ANS retry with the same event ID.
// cleanup  deletes the "MCP Events <id>" policies, then webhooks, of the one
//          subscription run or watch printed, and checks ANS holds nothing for it.
//          Exits 1 if a delete is refused, and 0 if nothing was there.
//
// --filters is shorthand for --arguments '{"filters":{...}}'; account_id is always set.
//
// --receiver picks the subscriber:
//   local (default)  a receiver in this process on 127.0.0.1:--port, reached through a
//                    cloudflared quick tunnel, or through RECEIVER_URL when you already
//                    forward a public HTTPS URL to that port.
//   remote           a receiver that keeps deliveries and returns them for
//                    GET ?subscription=<id> and answers events with ?status=<code>:
//                    RECEIVER_URL, else /events/test-receiver on MCP_URL's origin.

import { spawn } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { createServer } from 'node:http'
import { parseArgs } from 'node:util'
import { Validator } from '@cfworker/json-schema'

const PROTOCOL = '2026-07-28'
const TEST_SPACING_MS = 61_000
const DELIVERY_WAIT_MS = 150_000
const POLL_MS = 3000
const MOST_BODY_BYTES = 256 * 1024

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    types: { type: 'string', default: 'tunnel_update_event' },
    filters: { type: 'string' },
    arguments: { type: 'string' },
    receiver: { type: 'string', default: 'local' },
    port: { type: 'string', default: '8788' },
    status: { type: 'string' },
    subscription: { type: 'string' }
  }
})
const COMMANDS = ['list', 'run', 'watch', 'cleanup']
const command = positionals[0] ?? 'run'
if (!COMMANDS.includes(command)) {
  throw new Error(`Command must be one of ${COMMANDS.join(', ')}`)
}
if (command === 'cleanup' && !/^sub_[a-f0-9]{64}$/.test(options.subscription ?? '')) {
  throw new Error(
    'cleanup needs --subscription sub_<64 lowercase hex>, the ID run or watch printed'
  )
}
if (!['local', 'remote'].includes(options.receiver)) {
  throw new Error('--receiver must be local or remote')
}
const answerStatus = options.status === undefined ? undefined : Number(options.status)
if (
  answerStatus !== undefined &&
  !(Number.isInteger(answerStatus) && answerStatus >= 200 && answerStatus <= 599)
) {
  throw new Error('--status must be an HTTP status from 200 to 599')
}

const endpoint = required('MCP_URL')
const token = required('CLOUDFLARE_API_TOKEN')
const accountId = required('CLOUDFLARE_ACCOUNT_ID')
const ansBase = `https://api.cloudflare.com/client/v4/accounts/${accountId}/alerting/v3`

function required(name) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Set ${name}`)
  }
  return value
}

const log = (label, detail = '') =>
  console.log(
    `${new Date().toISOString().slice(11, 19)} ${label}`,
    typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)
  )
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function check(condition, message, detail) {
  if (!condition) {
    const error = new Error(`FAIL ${message}`)
    error.detail = detail
    throw error
  }
  log(`ok   ${message}`)
}

// --- MCP client: stateless 2026-07-28 requests, as ChatGPT sends them ---------------
let nextId = 1
async function rpc(method, params = {}) {
  const id = nextId++
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': PROTOCOL,
    'Mcp-Method': method
  }
  if (params.name) {
    headers['Mcp-Name'] = params.name
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'mcp-events-live', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {}
        }
      }
    })
  })
  const text = await response.text()
  const messages = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => JSON.parse(line.slice(5)))
    : [JSON.parse(text || '{}')]
  const reply = messages.find((message) => message.id === id)
  if (!reply) {
    throw new Error(`${method}: no reply (HTTP ${response.status})`)
  }
  return reply
}

/** Every event events/list offers, across its pages of accounts, by name. */
async function listEvents() {
  const events = new Map()
  let cursor
  for (let page = 0; page < 10; page++) {
    const reply = await rpc('events/list', cursor ? { cursor } : {})
    if (reply.error) {
      throw new Error(`events/list: ${JSON.stringify(reply.error)}`)
    }
    for (const event of reply.result.events) {
      if (!events.has(event.name)) {
        events.set(event.name, event)
      }
    }
    cursor = reply.result.nextCursor
    if (!cursor) {
      break
    }
  }
  return events
}

// --- ANS, read and driven with the client's token ------------------------------
async function ans(path, init = {}) {
  const response = await fetch(`${ansBase}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  })
  return { status: response.status, body: await response.json() }
}

const MOST_PAGES = 20

/** Every item, or an error: a partial list could hide what a check or cleanup looks for. */
async function listAll(path) {
  const items = []
  for (let page = 1; page <= MOST_PAGES; page++) {
    const { body } = await ans(`${path}?page=${page}&per_page=100`)
    if (!body.success) {
      throw new Error(`${path}: ${JSON.stringify(body.errors)}`)
    }
    items.push(...body.result)
    if (page >= (body.result_info?.total_pages ?? 1)) {
      return items
    }
  }
  throw new Error(`${path}: more than ${MOST_PAGES} pages, not all listed`)
}

async function managed(subscriptionId) {
  const name = `MCP Events ${subscriptionId}`
  const [policies, webhooks] = await Promise.all([
    listAll('/policies'),
    listAll('/destinations/webhooks')
  ])
  return {
    policies: policies.filter((policy) => policy.name === name),
    webhooks: webhooks.filter((webhook) => webhook.name === name)
  }
}

let lastTestAt = 0
async function firePolicyTest(policyId) {
  const wait = lastTestAt + TEST_SPACING_MS - Date.now()
  if (wait > 0) {
    log(`wait ${Math.ceil(wait / 1000)} s (one policy test a minute)`)
    await sleep(wait)
  }
  const { status, body } = await ans(`/policies/${policyId}/test`, { method: 'POST', body: '{}' })
  lastTestAt = Date.now()
  check(body.success, 'ANS accepted the policy test', { status, errors: body.errors })
}

// --- Signatures (Standard Webhooks, whsec_ keys) --------------------------------
const newSecret = () => `whsec_${randomBytes(32).toString('base64')}`

function signedWith({ headers, body }, secret) {
  const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`)
    .digest()
  return String(headers['webhook-signature'] ?? '')
    .split(' ')
    .some((signature) => {
      if (!signature.startsWith('v1,')) {
        return false
      }
      const actual = Buffer.from(signature.slice(3), 'base64')
      return actual.length === expected.length && timingSafeEqual(actual, expected)
    })
}

const isVerification = (delivery) => JSON.parse(delivery.body).type === 'verification'

const logSubscription = (id) =>
  log('subscription', `${id} (if interrupted: npm run events:live -- cleanup --subscription ${id})`)

// --- Receivers: { url, trust(secret), deliveriesOf(id), close() } -------------------
// A delivery is { receivedAt, headers, body }, as the preview's test receiver keeps it.

const KEPT_HEADERS = [
  'webhook-id',
  'webhook-timestamp',
  'webhook-signature',
  'x-mcp-subscription-id'
]

/** Answers the challenge and events only when signed with a trusted key in the last 5 minutes. */
async function localReceiver() {
  const port = Number(options.port)
  const secrets = new Set()
  const deliveries = new Map()
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      return response.writeHead(200).end('ok')
    }
    if (request.method !== 'POST') {
      return response.writeHead(405).end()
    }
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > MOST_BODY_BYTES) {
        return response.writeHead(413).end()
      }
      chunks.push(chunk)
    }
    const delivery = {
      receivedAt: Date.now(),
      headers: Object.fromEntries(
        KEPT_HEADERS.map((name) => [name, request.headers[name] ?? null])
      ),
      body: Buffer.concat(chunks).toString('utf8')
    }
    const subscription = delivery.headers['x-mcp-subscription-id'] ?? ''
    deliveries.set(subscription, [...(deliveries.get(subscription) ?? []), delivery])
    const timestamp = Number(delivery.headers['webhook-timestamp'])
    const trusted =
      Math.abs(Date.now() / 1000 - timestamp) <= 300 &&
      [...secrets].some((secret) => signedWith(delivery, secret))
    if (!trusted) {
      log('receiver refused a delivery: stale or not signed with a key it holds', subscription)
      return response.writeHead(401).end()
    }
    let message
    try {
      message = JSON.parse(delivery.body)
    } catch {
      return response.writeHead(400).end()
    }
    if (message.type === 'verification') {
      return response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ challenge: message.challenge }))
    }
    response.writeHead(answerStatus ?? 204).end()
  })
  await new Promise((resolve) => {
    server.listen(port, '127.0.0.1', resolve)
  })
  log(`receiver listening on http://127.0.0.1:${port}`)
  let tunnel
  try {
    tunnel = process.env.RECEIVER_URL ? undefined : await startTunnel(port)
  } catch (error) {
    server.close()
    throw error
  }
  const url = process.env.RECEIVER_URL ?? `${tunnel.url}/events`
  log('receiver URL', url)
  return {
    url,
    trust: (secret) => secrets.add(secret),
    deliveriesOf: async (id) => deliveries.get(id) ?? [],
    close: () => {
      tunnel?.child.kill()
      server.close()
    }
  }
}

function remoteReceiver() {
  const base = process.env.RECEIVER_URL ?? `${new URL(endpoint).origin}/events/test-receiver`
  const url = answerStatus === undefined ? base : `${base}?status=${answerStatus}`
  log('receiver URL', url)
  return {
    url,
    trust: () => {},
    deliveriesOf: async (id) => {
      const response = await fetch(`${base}?subscription=${id}`)
      if (!response.ok) {
        throw new Error(`receiver answered ${response.status} to GET`)
      }
      return (await response.json()).deliveries
    },
    close: () => {}
  }
}

/**
 * A cloudflared quick tunnel to the port, once its hostname resolves in public DNS,
 * where the server looks it up. The local resolver can cache an early NXDOMAIN for minutes.
 */
async function startTunnel(port) {
  const { child, url } = await new Promise((resolve, reject) => {
    const child = spawn(
      'cloudflared',
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
      {
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    const timer = setTimeout(() => reject(new Error('cloudflared not ready in 45 s')), 45_000)
    let url
    let registered = false
    // Wait for the URL and a registered edge connection: probing the hostname
    // earlier gets NXDOMAIN, which local resolvers then cache.
    const onData = (chunk) => {
      const text = String(chunk)
      url ??= /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text)?.[0]
      registered ||= text.includes('Registered tunnel connection')
      if (url && registered) {
        clearTimeout(timer)
        resolve({ child, url })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (error) =>
      reject(new Error(`cloudflared: ${error.message}. Install it, or set RECEIVER_URL`))
    )
  })
  const resolver = new Resolver()
  resolver.setServers(['1.1.1.1', '8.8.8.8'])
  let lastError
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await resolver.resolve4(new URL(url).hostname)
      return { child, url }
    } catch (error) {
      lastError = error.code ?? messageOf(error)
    }
    await sleep(1000)
  }
  child.kill()
  throw new Error(`Tunnel ${url} never resolved in public DNS: ${lastError}`)
}

/** Waits for a delivery to the subscription whose webhook-id isn't in `seen`. */
async function waitForDelivery(receiver, subscriptionId, seen, predicate, label) {
  const deadline = Date.now() + DELIVERY_WAIT_MS
  while (Date.now() < deadline) {
    const found = (await receiver.deliveriesOf(subscriptionId)).find(
      (delivery) => !seen.has(delivery.headers['webhook-id']) && predicate(delivery)
    )
    if (found) {
      seen.add(found.headers['webhook-id'])
      return found
    }
    await sleep(POLL_MS)
  }
  throw new Error(`FAIL no ${label} within ${DELIVERY_WAIT_MS / 1000} s`)
}

// --- Commands ---------------------------------------------------------------------
function subscriptionArguments() {
  const args = options.arguments ? JSON.parse(options.arguments) : {}
  if (options.filters) {
    args.filters = JSON.parse(options.filters)
  }
  args.account_id = accountId
  return args
}

/** Subscribe and refresh send the key; unsubscribe leaves it out. */
function paramsFor(name, receiver, secret) {
  const delivery = { mode: 'webhook', url: receiver.url }
  if (secret) {
    delivery.secret = secret
  }
  return { name, arguments: subscriptionArguments(), delivery }
}

async function offered(name) {
  const event = (await listEvents()).get(name)
  check(event, `${name} is in events/list`)
  return { event, validator: new Validator(event.payloadSchema, '2020-12', false) }
}

async function list() {
  const discover = await rpc('server/discover')
  if (discover.error) {
    throw new Error(`server/discover: ${JSON.stringify(discover.error)}`)
  }
  const capabilities = discover.result?.capabilities ?? {}
  log('server/discover events', {
    events: capabilities.events ?? 'MISSING',
    extension: capabilities.extensions?.['io.modelcontextprotocol/events'] ?? 'MISSING'
  })
  const events = [...(await listEvents()).keys()].sort((a, b) => a.localeCompare(b))
  log(`events/list: ${events.length} events`)
  for (const name of events) {
    console.log(`  ${name}`)
  }
}

async function runType(receiver, type) {
  const name = `cloudflare.alert.${type}`
  const { validator } = await offered(name)
  let secret = newSecret()
  receiver.trust(secret)
  const subscribed = await rpc('events/subscribe', paramsFor(name, receiver, secret))
  const id = subscribed.result?.id
  check(id, 'subscribe returned an id', subscribed.error)
  logSubscription(id)
  // The ID is deterministic, so a remote receiver can still hold an earlier run's
  // deliveries: only those signed with this run's key count.
  const seen = new Set()
  try {
    await waitForDelivery(
      receiver,
      id,
      seen,
      (delivery) => isVerification(delivery) && signedWith(delivery, secret),
      'verification challenge signed with our key'
    )
    log('ok   the verification challenge is signed with our key')

    const first = await managed(id)
    check(
      first.policies.length === 1 && first.policies[0].enabled && first.webhooks.length === 1,
      'ANS holds one enabled policy and one webhook',
      { policies: first.policies.length, webhooks: first.webhooks.length }
    )
    const policyId = first.policies[0].id

    const expectEvent = async (key, label) => {
      await firePolicyTest(policyId)
      const delivery = await waitForDelivery(
        receiver,
        id,
        seen,
        (candidate) => !isVerification(candidate) && signedWith(candidate, key),
        `${label} signed with the current key`
      )
      log(`ok   ${label} is signed with the current key`)
      const event = JSON.parse(delivery.body)
      check(event.eventId === delivery.headers['webhook-id'], `${label} eventId equals webhook-id`)
      check(event.name === name, `${label} is named ${name}`)
      const result = validator.validate(event.data)
      check(
        result.valid,
        `${label} data matches the advertised payloadSchema`,
        result.errors.slice(0, 3)
      )
      log(`info ${label} account_id ${'account_id' in event.data ? 'present' : 'absent'}`)
    }
    await expectEvent(secret, 'first event')

    const refreshed = await rpc('events/subscribe', paramsFor(name, receiver, secret))
    const same = await managed(id)
    check(
      refreshed.result?.id === id &&
        same.webhooks.length === 1 &&
        same.webhooks[0].id === first.webhooks[0].id,
      'refresh with the same key keeps the subscription and its webhook',
      refreshed.error
    )

    secret = newSecret()
    receiver.trust(secret)
    const rotated = await rpc('events/subscribe', paramsFor(name, receiver, secret))
    check(
      rotated.result?.id === id,
      'refresh with a new key keeps the subscription id',
      rotated.error
    )
    const afterRotation = await managed(id)
    check(
      afterRotation.webhooks.length === 1 && afterRotation.webhooks[0].id !== first.webhooks[0].id,
      'a new key gets a new webhook and the old one is deleted',
      afterRotation.webhooks.map((webhook) => webhook.id)
    )
    await waitForDelivery(
      receiver,
      id,
      seen,
      (delivery) => isVerification(delivery) && signedWith(delivery, secret),
      'verification challenge signed with the new key'
    )
    log('ok   the new webhook was verified with the new key')
    // Until KV shows the record with the new key, the callback answers record_pending and
    // an alert sent sooner waits for ANS's retry (docs/mcp-events.md).
    log('wait 65 s for the KV record of the new key')
    await sleep(65_000)
    await expectEvent(secret, 'event after rotation')
  } finally {
    const removed = await rpc('events/unsubscribe', paramsFor(name, receiver))
    const left = await managed(id)
    check(!removed.error, 'unsubscribe succeeded', removed.error)
    check(
      left.policies.length === 0 && left.webhooks.length === 0,
      'ANS holds nothing for the subscription',
      { policies: left.policies.length, webhooks: left.webhooks.length }
    )
  }
}

async function watch(receiver, type) {
  const name = `cloudflare.alert.${type}`
  const { validator } = await offered(name)
  const secret = newSecret()
  receiver.trust(secret)
  const params = paramsFor(name, receiver, secret)
  let id
  let refreshTimer
  const subscribe = async (label) => {
    const reply = await rpc('events/subscribe', params)
    if (reply.error) {
      throw new Error(`events/subscribe: ${JSON.stringify(reply.error)}`)
    }
    id = reply.result.id
    log(label, reply.result)
    // Like ChatGPT: refresh a little before refreshBefore.
    const delay = Math.max(Date.parse(reply.result.refreshBefore) - Date.now() - 120_000, 30_000)
    refreshTimer = setTimeout(async () => {
      try {
        await subscribe('refreshed')
      } catch (error) {
        log('refresh failed', messageOf(error))
      }
    }, delay)
  }
  await subscribe('subscribed')
  logSubscription(id)
  log(
    `watching ${name}${answerStatus ? `, answering events ${answerStatus}` : ''}. Ctrl-C unsubscribes.`
  )

  let stopping = false
  const stop = async () => {
    if (stopping) {
      return
    }
    stopping = true
    clearTimeout(refreshTimer)
    const removed = await rpc('events/unsubscribe', paramsFor(name, receiver))
    log(removed.error ? 'unsubscribe failed' : 'unsubscribed', removed.error ?? '')
    receiver.close()
    process.exit(removed.error ? 1 : 0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const printed = new Set()
  const eventIds = new Set()
  while (!stopping) {
    let deliveries = []
    try {
      deliveries = await receiver.deliveriesOf(id)
    } catch (error) {
      log('could not read deliveries', messageOf(error))
    }
    for (const delivery of deliveries) {
      const key = `${delivery.receivedAt}:${delivery.headers['webhook-id']}`
      if (printed.has(key) || delivery.receivedAt < startedAt) {
        continue
      }
      printed.add(key)
      const signed = signedWith(delivery, secret)
      if (isVerification(delivery)) {
        log(`verification challenge, ${signed ? 'signed with our key' : 'NOT signed with our key'}`)
        continue
      }
      const event = JSON.parse(delivery.body)
      const retry = eventIds.has(event.eventId)
      eventIds.add(event.eventId)
      const result = validator.validate(event.data)
      log(retry ? 'event again (a retry, same event ID)' : 'event', {
        signed,
        eventIdMatchesWebhookId: event.eventId === delivery.headers['webhook-id'],
        schemaErrors: result.errors.slice(0, 3),
        event
      })
    }
    await sleep(POLL_MS)
  }
}

/** Policies first: a webhook is deleted only once no policy of the subscription uses it. */
async function cleanup(id) {
  const found = await managed(id)
  log(`found ${found.policies.length} policies and ${found.webhooks.length} webhooks for ${id}`)
  for (const { path, label, items } of [
    { path: '/policies', label: 'policy', items: found.policies },
    { path: '/destinations/webhooks', label: 'webhook', items: found.webhooks }
  ]) {
    for (const item of items) {
      const { status, body } = await ans(`${path}/${encodeURIComponent(item.id)}`, {
        method: 'DELETE'
      })
      check(
        status >= 200 && status < 300 && body?.success === true,
        `delete ${label} ${item.id} (HTTP ${status})`,
        body?.errors
      )
    }
  }
  const left = await managed(id)
  check(left.policies.length === 0 && left.webhooks.length === 0, `ANS holds nothing for ${id}`, {
    policies: left.policies.length,
    webhooks: left.webhooks.length
  })
}

const startedAt = Date.now()
let receiver
try {
  if (command === 'list') {
    await list()
  } else if (command === 'cleanup') {
    await cleanup(options.subscription)
  } else {
    const types = options.types.split(',').map((type) => type.trim())
    if (command === 'watch' && types.length !== 1) {
      throw new Error('watch takes one type')
    }
    receiver = options.receiver === 'local' ? await localReceiver() : remoteReceiver()
    if (command === 'watch') {
      await watch(receiver, types[0])
    } else {
      for (const type of types) {
        log(`--- ${type}`)
        await runType(receiver, type)
      }
      log('PASS')
    }
  }
} catch (error) {
  console.error(error.message, error.detail ? JSON.stringify(error.detail) : '')
  process.exitCode = 1
} finally {
  receiver?.close()
}
