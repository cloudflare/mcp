import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const subscription = 'sub_' + 'a'.repeat(64)

function cleanup(scenario, ...args) {
  const command = [
    '--import',
    './tests/fixtures/events-live-ans.mjs',
    'scripts/mcp-events-live.mjs'
  ]
  const run = spawnSync(process.execPath, [...command, 'cleanup', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      MCP_URL: 'https://preview.invalid/mcp',
      CLOUDFLARE_ACCOUNT_ID: 'fixture',
      CLOUDFLARE_API_TOKEN: 'fixture',
      SCENARIO: scenario
    }
  })
  assert.ifError(run.error)
  return { ...run, deletes: run.stdout.match(/^DELETE .+$/gm) ?? [] }
}

test('cleanup requires an exact subscription ID', () => {
  for (const args of [[], ['--subscription', 'sub_bad']]) {
    const run = cleanup('ok', ...args)
    assert.equal(run.status, 1)
    assert.match(run.stderr, /--subscription/)
    assert.deepEqual(run.deletes, [])
  }
})

test('cleanup removes only the named subscription, policy first, and tolerates an absent one', () => {
  const removed = cleanup('ok', '--subscription', subscription)
  assert.equal(removed.status, 0, removed.stderr)
  assert.deepEqual(removed.deletes, ['DELETE policy', 'DELETE webhook'])
  const absent = cleanup('absent', '--subscription', subscription)
  assert.equal(absent.status, 0, absent.stderr)
  assert.deepEqual(absent.deletes, [])
})

test('cleanup refuses to act on a truncated list', () => {
  const run = cleanup('incomplete', '--subscription', subscription)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /not all listed/)
  assert.deepEqual(run.deletes, [])
})

test('cleanup stops on a refused policy delete and checks that resources are gone', () => {
  for (const scenario of ['denied', 'rejected', 'retained']) {
    const run = cleanup(scenario, '--subscription', subscription)
    assert.equal(run.status, 1, scenario)
    assert.deepEqual(
      run.deletes,
      scenario === 'retained' ? ['DELETE policy', 'DELETE webhook'] : ['DELETE policy']
    )
  }
})
