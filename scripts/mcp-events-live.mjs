// Live MCP Events test against a per-PR preview that serves both the server and
// its test receiver (POST /events/test-receiver, which logs each delivery).
// For each type: list → subscribe → policy test → signed delivery → refresh →
// refresh with a new key → policy test → unsubscribe → ANS holds nothing.
// Exits 1 on the first failed check.
//
//   export MCP_URL=https://pr-<n>.mcp.cloudflare.com/mcp
//   export CLOUDFLARE_API_TOKEN=...   # the bearer the client signs in with
//   export CLOUDFLARE_ACCOUNT_ID=...
//   export EVENTS_PRODUCER_TOKEN=...  # optional: reads ANS and fires tests; defaults to the above
//   npm run events:live -- [--types tunnel_update_event,tunnel_health_event] [--filters '{"tunnel_id":["<uuid>"]}']
//   npm run events:live -- --cleanup  # delete every "MCP Events sub_…" policy and webhook in the account
//
// The preview's receiver keeps deliveries for an hour; the script reads them back
// with GET /events/test-receiver?subscription=<id> and checks each signature.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { parseArgs } from 'node:util'
import { Validator } from '@cfworker/json-schema'

const PROTOCOL = '2026-07-28'
const TEST_SPACING_MS = 61_000
const DELIVERY_WAIT_MS = 150_000

const { values: options } = parseArgs({
  options: {
    types: { type: 'string', default: 'tunnel_update_event' },
    filters: { type: 'string' },
    cleanup: { type: 'boolean', default: false }
  }
})
const endpoint = required('MCP_URL')
const token = required('CLOUDFLARE_API_TOKEN')
const accountId = required('CLOUDFLARE_ACCOUNT_ID')
const ansToken = process.env.EVENTS_PRODUCER_TOKEN ?? token
const origin = new URL(endpoint).origin
const preview = /^pr-(\d+)\.mcp\.cloudflare\.com$/.exec(new URL(endpoint).hostname)
const receiverUrl = process.env.RECEIVER_URL ?? `${origin}/events/test-receiver`
const ansBase = `https://api.cloudflare.com/client/v4/accounts/${accountId}/alerting/v3`

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name}`)
  return value
}

const log = (label, detail = '') =>
  console.log(`${new Date().toISOString().slice(11, 19)} ${label}`, detail)

function check(condition, message, detail) {
  if (!condition) {
    const error = new Error(`FAIL ${message}`)
    error.detail = detail
    throw error
  }
  log(`ok   ${message}`)
}

// --- MCP client ---------------------------------------------------------------
let nextId = 1
async function rpc(method, params = {}) {
  const id = nextId++
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL,
      'Mcp-Method': method,
      ...(params.name ? { 'Mcp-Name': params.name } : {})
    },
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
    : [JSON.parse(text)]
  const reply = messages.find((message) => message.id === id)
  if (!reply) throw new Error(`${method}: no reply (HTTP ${response.status})`)
  return reply
}

// --- ANS, read and driven with the producer token ------------------------------
async function ans(path, init = {}) {
  const response = await fetch(`${ansBase}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ansToken}`, 'Content-Type': 'application/json' }
  })
  const body = await response.json()
  return { status: response.status, body }
}

async function listAll(path) {
  const items = []
  for (let page = 1; page <= 20; page++) {
    const { body } = await ans(`${path}?page=${page}&per_page=100`)
    if (!body.success) throw new Error(`${path}: ${JSON.stringify(body.errors)}`)
    items.push(...body.result)
    if (page >= (body.result_info?.total_pages ?? 1)) break
  }
  return items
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
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
  const { status, body } = await ans(`/policies/${policyId}/test`, {
    method: 'POST',
    body: '{}'
  })
  lastTestAt = Date.now()
  check(body.success, 'ANS accepted the policy test', { status, errors: body.errors })
}

// --- Deliveries, read back from the preview's test receiver -------------------
async function deliveriesOf(subscriptionId) {
  const response = await fetch(`${receiverUrl}?subscription=${subscriptionId}`)
  if (!response.ok) throw new Error(`test receiver answered ${response.status}`)
  return (await response.json()).deliveries
}

/** Waits for a delivery to the subscription whose webhook-id isn't in `seen`. KV can lag a minute. */
async function waitForDelivery(subscriptionId, seen, predicate, label) {
  const deadline = Date.now() + DELIVERY_WAIT_MS
  while (Date.now() < deadline) {
    const found = (await deliveriesOf(subscriptionId)).find(
      (delivery) => !seen.has(delivery.headers['webhook-id']) && predicate(delivery)
    )
    if (found) {
      seen.add(found.headers['webhook-id'])
      return found
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  throw new Error(`FAIL no ${label} within ${DELIVERY_WAIT_MS / 1000} s`)
}

function signatureValid({ headers, body }, secret) {
  const key = Buffer.from(secret.slice(6), 'base64')
  const expected = createHmac('sha256', key)
    .update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`)
    .digest()
  return String(headers['webhook-signature'] ?? '')
    .split(' ')
    .some((signature) => {
      if (!signature.startsWith('v1,')) return false
      const actual = Buffer.from(signature.slice(3), 'base64')
      return actual.length === expected.length && timingSafeEqual(actual, expected)
    })
}

const isVerification = (delivery) => JSON.parse(delivery.body).type === 'verification'
const newSecret = () => `whsec_${randomBytes(32).toString('base64')}`

// --- One type, start to finish ---------------------------------------------------
async function runType(type, filters) {
  const name = `cloudflare.alert.${type}`
  const listed = await rpc('events/list')
  const event = listed.result?.events?.find((candidate) => candidate.name === name)
  check(event, `${name} is in events/list`, listed.error)
  const validator = new Validator(event.payloadSchema, '2020-12', false)

  const params = (secret) => ({
    name,
    arguments: { account_id: accountId, ...(filters ? { filters } : {}) },
    delivery: { mode: 'webhook', url: receiverUrl, ...(secret ? { secret } : {}) }
  })
  let secret = newSecret()
  const seen = new Set()
  const subscribed = await rpc('events/subscribe', params(secret))
  const id = subscribed.result?.id
  check(id, 'subscribe returned an id', subscribed.error)
  const cleanup = async () => {
    const removed = await rpc('events/unsubscribe', params())
    return removed
  }
  try {
    const verification = await waitForDelivery(id, seen, isVerification, 'verification challenge')
    check(signatureValid(verification, secret), 'the verification challenge is signed with our key')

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
        id,
        seen,
        (candidate) => !isVerification(candidate),
        label
      )
      const event = JSON.parse(delivery.body)
      check(signatureValid(delivery, key), `${label} is signed with the current key`)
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

    const refreshed = await rpc('events/subscribe', params(secret))
    const same = await managed(id)
    check(
      refreshed.result?.id === id &&
        same.webhooks.length === 1 &&
        same.webhooks[0].id === first.webhooks[0].id,
      'refresh with the same key keeps the subscription and its webhook',
      refreshed.error
    )

    secret = newSecret()
    const rotated = await rpc('events/subscribe', params(secret))
    const afterRotation = await managed(id)
    check(
      rotated.result?.id === id,
      'refresh with a new key keeps the subscription id',
      rotated.error
    )
    check(
      afterRotation.webhooks.length === 1 && afterRotation.webhooks[0].id !== first.webhooks[0].id,
      'a new key gets a new webhook and the old one is deleted',
      afterRotation.webhooks.map((webhook) => webhook.id)
    )
    const reverified = await waitForDelivery(
      id,
      seen,
      isVerification,
      'second verification challenge'
    )
    check(signatureValid(reverified, secret), 'the new webhook was verified with the new key')
    await expectEvent(secret, 'event after rotation')
  } finally {
    const removed = await cleanup()
    const left = await managed(id)
    check(!removed.error, 'unsubscribe succeeded', removed.error)
    check(
      left.policies.length === 0 && left.webhooks.length === 0,
      'ANS holds nothing for the subscription',
      { policies: left.policies.length, webhooks: left.webhooks.length }
    )
  }
}

async function cleanupAccount() {
  const prefix = /^MCP Events sub_[a-f0-9]{64}$/
  for (const [path, label] of [
    ['/policies', 'policy'],
    ['/destinations/webhooks', 'webhook']
  ]) {
    for (const item of (await listAll(path)).filter((candidate) => prefix.test(candidate.name))) {
      const { status } = await ans(`${path}/${item.id}`, { method: 'DELETE' })
      log(`deleted ${label} ${item.name}`, status)
    }
  }
}

try {
  if (options.cleanup) {
    await cleanupAccount()
  } else {
    if (!preview && !process.env.RECEIVER_URL) {
      throw new Error('MCP_URL must be a pr-<n>.mcp.cloudflare.com preview, or set RECEIVER_URL')
    }
    const filters = options.filters ? JSON.parse(options.filters) : undefined
    for (const type of options.types.split(',')) {
      log(`--- ${type}`)
      await runType(type.trim(), filters)
    }
    log('PASS')
  }
} catch (error) {
  console.error(error.message, error.detail ? JSON.stringify(error.detail) : '')
  process.exitCode = 1
}
