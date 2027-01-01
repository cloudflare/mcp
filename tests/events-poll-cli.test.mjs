import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { run } from '../scripts/mcp-events-poll.mjs'

const ACCOUNT = '0123456789abcdef0123456789abcdef'
const TOKEN = 'cfat_poll-cli-test-token'
const MCP_URL = 'http://localhost:2529/mcp'
const EXTENSION = 'io.modelcontextprotocol/events'
const PAGES = 'cloudflare.pages.deployment'
const ISSUES = 'cloudflare.workers.issue_created'
const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const PAGES_ARGS = ['pages', '--project', 'blog', '--environment', 'production']

const server = setupServer()
before(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
after(() => server.close())

let clock = T0
let dir
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'events-poll-cli-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const uuid = (n) => `12345678-1234-4234-8234-${String(n).padStart(12, '0')}`
const iso = (ms) => new Date(T0 + ms).toISOString()
const page = (cursor, events = [], extra = {}) => ({
  resultType: 'complete',
  events,
  cursor,
  truncated: false,
  hasMore: false,
  nextPollMs: 60_000,
  ...extra
})
const deployment = (n, event, environment = 'production') => ({
  eventId: `${ACCOUNT}:blog:${uuid(n)}:${event}`,
  name: PAGES,
  timestamp: iso(n * 1000),
  data: { id: uuid(n), project_name: 'blog', environment, event }
})
const issue = (n, service = 'checkout') => ({
  eventId: `${ACCOUNT}:issue-${n}`,
  name: ISSUES,
  timestamp: iso(n * 1000),
  data: { id: `issue-${n}`, service, title: 'SECRET TITLE', created: iso(n * 1000) }
})
const descriptor = (name, delivery = ['poll']) => ({
  name,
  delivery,
  inputSchema: {},
  payloadSchema: {}
})

function mcp({
  polls = [],
  lists = [[descriptor(PAGES), descriptor(ISSUES)]],
  extensions = { [EXTENSION]: { listChanged: false } },
  url = MCP_URL
} = {}) {
  const requests = []
  server.use(
    http.post(url, async ({ request }) => {
      const body = await request.json()
      requests.push({ at: clock, headers: Object.fromEntries(request.headers), body })
      const reply = (result) => HttpResponse.json({ jsonrpc: '2.0', id: body.id, result })
      if (body.method === 'server/discover') {
        return reply({ resultType: 'complete', capabilities: { extensions } })
      }
      if (body.method === 'events/list') {
        const index = body.params.cursor ? Number(body.params.cursor) : 0
        const nextCursor = index + 1 < lists.length ? String(index + 1) : undefined
        return reply({ resultType: 'complete', events: lists[index], nextCursor })
      }
      const next = body.method === 'events/poll' && polls.shift()
      if (!next) {
        return new HttpResponse(null, { status: 500 })
      }
      return typeof next === 'function' ? next(body) : reply(next)
    })
  )
  const polled = () => requests.filter((request) => request.body.method === 'events/poll')
  return { requests, polled }
}

/** Run the CLI on a controlled clock: each wait advances it, and the `stopAfter`th wait interrupts. */
async function cli(argv, { env = {}, start = T0, stopAfter } = {}) {
  clock = start
  const waits = []
  const lines = []
  const controller = new AbortController()
  const code = await run({
    argv,
    env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN, ...env },
    signal: controller.signal,
    now: () => clock,
    sleep: async (ms, signal) => {
      signal.throwIfAborted()
      waits.push(ms)
      clock += ms
      if (waits.length === stopAfter) {
        controller.abort()
      }
      signal.throwIfAborted()
    },
    write: (line) => lines.push(line)
  })
  const output = lines.join('\n')
  for (const secret of [ACCOUNT, TOKEN, 'SECRET TITLE', 'cursor-']) {
    assert.ok(!output.includes(secret), `output leaked ${secret}`)
  }
  return { code, waits, output }
}

const readCheckpoint = async (path) => JSON.parse(await readFile(path, 'utf8'))

describe('npm run events:poll', () => {
  it('smoke: bootstraps, waits nextPollMs, drains hasMore at once, and prints time and kind', async () => {
    const { polled } = mcp({
      polls: [
        page('cursor-0'),
        page('cursor-1', [deployment(1, 'started'), deployment(2, 'started')], { hasMore: true }),
        page('cursor-2', [deployment(1, 'failed')])
      ]
    })
    const { code, waits, output } = await cli([...PAGES_ARGS, '--smoke'])

    assert.equal(code, 0, output)
    assert.deepEqual(waits, [60_000])
    const polls = polled()
    assert.deepEqual(
      polls.map(({ at, body }) => [at - T0, body.params.cursor]),
      [
        [0, null],
        [60_000, 'cursor-0'],
        [60_000, 'cursor-1']
      ]
    )
    const [{ headers, body }] = polls
    assert.equal(headers.authorization, `Bearer ${TOKEN}`)
    assert.equal(headers['mcp-protocol-version'], '2026-07-28')
    assert.equal(headers['mcp-method'], 'events/poll')
    assert.equal(headers['mcp-name'], PAGES)
    assert.deepEqual(body.params.arguments, {
      account_id: ACCOUNT,
      project_name: 'blog',
      environment: 'production'
    })
    assert.equal(body.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28')
    assert.deepEqual(body.params._meta['io.modelcontextprotocol/clientCapabilities'], {
      extensions: { [EXTENSION]: {} }
    })
    assert.match(output, /bootstrap ok/)
    assert.match(output, /event 2026-12-01T00:00:01\.000Z pages failed \(production\)/)
    assert.match(output, /smoke passed: .* 3 event\(s\) delivered/)
  })

  it('smoke: a quiet resume passes without claiming live delivery', async () => {
    mcp({ polls: [page('cursor-0'), page('cursor-1')] })
    const { code, output } = await cli([...PAGES_ARGS, '--smoke'])
    assert.equal(code, 0, output)
    assert.match(output, /quiet, so no live event delivery was observed/)
    assert.doesNotMatch(output, /delivered/)
  })

  it('watch: waits nextPollMs between rounds, with a 1s floor, until interrupted', async () => {
    mcp({
      polls: [
        page('cursor-0', [], { nextPollMs: 0 }),
        page('cursor-1', [], { nextPollMs: 5000 }),
        page('cursor-2')
      ]
    })
    const { code, waits, output } = await cli(PAGES_ARGS, { stopAfter: 3 })
    assert.equal(code, 0, output)
    assert.deepEqual(waits, [1000, 5000, 60_000])
    assert.match(output, /round 1: quiet/)
    assert.match(output, /round 2: quiet/)
    assert.match(output, /stopped$/)
  })

  it('does not pass a smoke check interrupted before resume', async () => {
    mcp({ polls: [page('cursor-0')] })
    const { code, output } = await cli(['issues', '--smoke'], { stopAfter: 1 })
    assert.equal(code, 130)
    assert.doesNotMatch(output, /smoke passed/)
  })

  it('checkpoint: saves privately, resumes after a restart, and fails on a repeated event', async () => {
    const path = join(dir, 'blog.json')
    mcp({
      polls: [
        page('cursor-0', [], { nextPollMs: 30_000 }),
        page('cursor-1', [deployment(1, 'started')])
      ]
    })
    const first = await cli([...PAGES_ARGS, '--checkpoint', path], { stopAfter: 2 })
    assert.equal(first.code, 0, first.output)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    const stored = await readFile(path, 'utf8')
    for (const secret of [ACCOUNT, TOKEN, uuid(1)]) {
      assert.ok(!stored.includes(secret), `checkpoint holds ${secret}`)
    }
    assert.equal(JSON.parse(stored).cursor, 'cursor-1')

    // Restarted 10s later: no bootstrap, and only the rest of nextPollMs to wait.
    const resumed = mcp({ polls: [page('cursor-2', [deployment(1, 'succeeded')])] })
    const second = await cli([...PAGES_ARGS, '--smoke', '--checkpoint', path], {
      start: T0 + 40_000
    })
    assert.equal(second.code, 0, second.output)
    assert.deepEqual(second.waits, [50_000])
    assert.deepEqual(
      resumed.polled().map(({ body }) => body.params.cursor),
      ['cursor-1']
    )
    assert.equal((await readCheckpoint(path)).cursor, 'cursor-2')

    const before = await readFile(path, 'utf8')
    mcp({ polls: [page('cursor-3', [deployment(2, 'started'), deployment(1, 'succeeded')])] })
    const third = await cli([...PAGES_ARGS, '--smoke', '--checkpoint', path], {
      start: T0 + 1_000_000
    })
    assert.equal(third.code, 1)
    assert.match(
      third.output,
      /FAIL duplicate: .* pages succeeded \(production\) was already delivered/
    )
    assert.equal(await readFile(path, 'utf8'), before)
  })

  it('checkpoint: never uses or replaces a file it did not write for these arguments', async () => {
    const path = join(dir, 'blog.json')
    mcp({ polls: [page('cursor-0'), page('cursor-1')] })
    assert.equal((await cli([...PAGES_ARGS, '--smoke', '--checkpoint', path])).code, 0)
    const saved = await readFile(path, 'utf8')

    const cases = [
      [[...PAGES_ARGS, '--event', 'failed'], {}, /different filters/],
      [PAGES_ARGS, { CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32) }, /different account/],
      [PAGES_ARGS, { MCP_URL: 'http://127.0.0.1:2529/mcp' }, /different endpoint/],
      [['issues'], {}, /different event/]
    ]
    for (const [argv, env, reason] of cases) {
      const { polled } = mcp({ url: env.MCP_URL ?? MCP_URL })
      const { code, output } = await cli([...argv, '--checkpoint', path], { env })
      assert.equal(code, 1, output)
      assert.match(output, reason)
      assert.equal(polled().length, 0)
    }
    assert.equal(await readFile(path, 'utf8'), saved)

    await chmod(path, 0o644)
    assert.match(
      (await cli([...PAGES_ARGS, '--checkpoint', path])).output,
      /other users can read it/
    )

    const unrelated = join(dir, 'notes.txt')
    await writeFile(unrelated, 'my notes\n', { mode: 0o600 })
    const { code, output } = await cli([...PAGES_ARGS, '--checkpoint', unrelated])
    assert.equal(code, 1)
    assert.match(output, /refusing to use or replace it/)
    assert.equal(await readFile(unrelated, 'utf8'), 'my notes\n')
  })

  it('fails on a gap and keeps the checkpoint at the last good page', async () => {
    const path = join(dir, 'blog.json')
    mcp({
      polls: [page('cursor-0'), page('cursor-1', [deployment(1, 'started')], { truncated: true })]
    })
    const { code, output } = await cli([...PAGES_ARGS, '--smoke', '--checkpoint', path])
    assert.equal(code, 1)
    assert.match(output, /FAIL gap: the server says truncated/)
    assert.doesNotMatch(output, /event 2026/)
    assert.equal((await readCheckpoint(path)).cursor, 'cursor-0')
  })

  it('fails when hasMore makes no progress', async () => {
    for (const stuck of [
      page('cursor-0', [], { hasMore: true }),
      page('cursor-0', [deployment(1, 'started')], { hasMore: true })
    ]) {
      mcp({ polls: [page('cursor-0'), stuck] })
      const { code, output } = await cli([...PAGES_ARGS, '--smoke'])
      assert.equal(code, 1)
      assert.match(output, /FAIL no progress/)
    }
  })

  it('issues: sends the Worker filter and rejects replies outside it or malformed', async () => {
    const ok = mcp({ polls: [page('cursor-0'), page('cursor-1', [issue(1)])] })
    const good = await cli(['issues', '--service', 'checkout', '--smoke'])
    assert.equal(good.code, 0, good.output)
    assert.match(good.output, /event 2026-12-01T00:00:01\.000Z issue created/)
    assert.deepEqual(ok.polled()[0].body.params.arguments, {
      account_id: ACCOUNT,
      service: 'checkout'
    })
    assert.equal(ok.polled()[0].headers['mcp-name'], ISSUES)

    const broken = [
      [page('cursor-1', [issue(1, 'other')]), /events\.0\.data\.service/],
      [page('cursor-1', [{ ...issue(1), name: PAGES }]), /events\.0\.name/],
      [page('cursor-1', [], { nextPollMs: undefined }), /at nextPollMs/],
      [{ ...page('cursor-1'), cursor: null }, /at cursor/],
      [{ ...page('cursor-1'), resultType: undefined }, /at resultType/]
    ]
    for (const [reply, where] of broken) {
      mcp({ polls: [page('cursor-0'), reply] })
      const { code, output } = await cli(['issues', '--service', 'checkout', '--smoke'])
      assert.equal(code, 1, output)
      assert.match(output, /FAIL events\/poll: malformed reply/)
      assert.match(output, where)
    }
  })

  it('rejects an entire batch before reporting a duplicate, empty ID or wrong event filter', async () => {
    const event = deployment(1, 'failed')
    for (const other of [event, { ...event, eventId: '' }, deployment(2, 'succeeded')]) {
      mcp({ polls: [page('cursor-0'), page('cursor-1', [event, other])] })
      const { code, output } = await cli([...PAGES_ARGS, '--event', 'failed', '--smoke'])
      assert.equal(code, 1, output)
      assert.doesNotMatch(output, /^event /m)
    }
  })
  it('fails on a bootstrap that returns history', async () => {
    mcp({ polls: [page('cursor-0', [deployment(1, 'started')])] })
    const { code, output } = await cli([...PAGES_ARGS, '--smoke'])
    assert.equal(code, 1)
    assert.match(output, /FAIL bootstrap: a null cursor must start from now/)
  })

  it('reports refusals by name, without the server’s text', async () => {
    mcp({
      polls: [
        ({ id }) =>
          HttpResponse.json({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32_024,
              message: 'Forbidden',
              data: { reason: 'raw upstream detail', 'mcp/www_authenticate': ['Bearer ...'] }
            }
          })
      ]
    })
    const rpc = await cli([...PAGES_ARGS, '--smoke'])
    assert.equal(rpc.code, 1)
    assert.match(
      rpc.output,
      /FAIL events\/poll refused: Forbidden; allow Pages Metadata Read .* step-up/
    )
    assert.doesNotMatch(rpc.output, /raw upstream detail/)

    mcp({
      polls: [
        () =>
          new HttpResponse('raw upstream detail', {
            status: 403,
            headers: { 'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="pages.read"' }
          })
      ]
    })
    const http403 = await cli(['issues', '--smoke'])
    assert.equal(http403.code, 1)
    assert.match(
      http403.output,
      /refused: HTTP 403, insufficient_scope; allow Workers Observability Read/
    )
    assert.doesNotMatch(http403.output, /raw upstream detail/)
  })

  it('discovers the event before polling it', async () => {
    const paged = mcp({
      lists: [[descriptor('cloudflare.alert.other', ['webhook'])], [descriptor(PAGES)]],
      polls: [page('cursor-0'), page('cursor-1')]
    })
    assert.equal((await cli([...PAGES_ARGS, '--smoke'])).code, 0)
    assert.deepEqual(
      paged.requests
        .filter(({ body }) => body.method === 'events/list')
        .map(({ body }) => body.params.cursor),
      [undefined, '1']
    )

    const cases = [
      [{ extensions: {} }, /does not declare io\.modelcontextprotocol\/events/],
      [{ lists: [[descriptor(PAGES, ['webhook'])]] }, /does not offer poll delivery/],
      [{ lists: [[descriptor(ISSUES)]] }, /does not list cloudflare\.pages\.deployment/]
    ]
    for (const [options, reason] of cases) {
      const { polled } = mcp(options)
      const { code, output } = await cli([...PAGES_ARGS, '--smoke'])
      assert.equal(code, 1)
      assert.match(output, reason)
      assert.equal(polled().length, 0)
    }
  })

  it('sends the token only to trusted endpoints, without following redirects', async () => {
    for (const url of [
      'http://example.com/mcp',
      'http://mcp.cloudflare.com/mcp',
      'https://mcp.cloudflare.com.example.com/mcp',
      'https://pr-1.mcp.cloudflare.com:8443/mcp',
      'https://user:pass@mcp.cloudflare.com/mcp',
      'http://localhost:2529/other',
      'https://mcp.cloudflare.com/mcp?token=secret',
      'not a url'
    ]) {
      const { code, output } = await cli([...PAGES_ARGS, '--smoke'], { env: { MCP_URL: url } })
      assert.equal(code, 2, url)
      assert.match(output, /MCP_URL/)
    }

    const preview = mcp({
      url: 'https://pr-12.mcp.cloudflare.com/mcp',
      polls: [page('cursor-0'), page('cursor-1')]
    })
    const trusted = await cli([...PAGES_ARGS, '--smoke'], {
      env: { MCP_URL: 'https://pr-12.mcp.cloudflare.com/mcp' }
    })
    assert.equal(trusted.code, 0, trusted.output)
    assert.equal(preview.polled().length, 2)

    let followed = false
    server.use(
      http.post(
        MCP_URL,
        () =>
          new HttpResponse(null, { status: 307, headers: { Location: 'http://example.com/mcp' } })
      ),
      http.post('http://example.com/mcp', () => {
        followed = true
        return new HttpResponse(null, { status: 500 })
      })
    )
    const redirected = await cli([...PAGES_ARGS, '--smoke'])
    assert.equal(redirected.code, 1)
    assert.match(redirected.output, /server\/discover: request failed/)
    assert.equal(followed, false)
  })

  it('reads a reply from an event stream, and refuses one over 1 MiB', async () => {
    const streamed = ({ id }) =>
      new HttpResponse(
        `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n` +
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: page('cursor-1', [deployment(1, 'started')]) })}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    mcp({ polls: [page('cursor-0'), streamed] })
    const sse = await cli([...PAGES_ARGS, '--smoke'])
    assert.equal(sse.code, 0, sse.output)
    assert.match(sse.output, /pages started/)

    const huge = ({ id }) =>
      HttpResponse.json({
        jsonrpc: '2.0',
        id,
        result: { ...page('cursor-1'), padding: 'x'.repeat(1_100_000) }
      })
    mcp({ polls: [page('cursor-0'), huge] })
    const big = await cli([...PAGES_ARGS, '--smoke'])
    assert.equal(big.code, 1)
    assert.match(big.output, /reply larger than 1 MiB/)
  })

  it('rejects bad usage before sending anything', async () => {
    for (const argv of [
      [],
      ['deployments'],
      ['issues', '--checkpoint', ''],
      ['pages'],
      ['pages', '--project', 'Blog!'],
      ['pages', '--project', 'blog', '--service', 'x'],
      ['issues', '--environment', 'production'],
      ['pages', '--project', 'blog', '--event', 'deleted']
    ]) {
      const { code } = await cli(argv)
      assert.equal(code, 2, argv.join(' '))
    }
    assert.equal((await cli(PAGES_ARGS, { env: { CLOUDFLARE_API_TOKEN: '' } })).code, 2)
    assert.equal((await cli(PAGES_ARGS, { env: { CLOUDFLARE_ACCOUNT_ID: 'acct' } })).code, 2)
  })
})
