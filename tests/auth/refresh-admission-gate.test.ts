import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { withRefreshAdmission } from '../../src/auth/refresh-admission-gate'
import { OAuthError } from '../../src/auth/workers-oauth-utils'
import { clearKv } from '../helpers/kv'

let grantSequence = 0

function grant() {
  return { userId: 'user-1', grantId: `grant-${++grantSequence}` }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await clearKv(env.OAUTH_KV)
})

describe('withRefreshAdmission', () => {
  it('allows different grants to proceed independently', async () => {
    const refresh = vi.fn(async (value: string) => value)

    const results = await Promise.all([
      withRefreshAdmission(env.OAUTH_KV, grant(), () => refresh('first')),
      withRefreshAdmission(env.OAUTH_KV, grant(), () => refresh('second'))
    ])

    expect(results).toEqual(['first', 'second'])
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('ignores malformed external KV state and replaces it with a valid claim', async () => {
    const identity = grant()
    await env.OAUTH_KV.put(
      `oauth:refresh-admission:v1:${identity.userId}:${identity.grantId}`,
      JSON.stringify({ owner: 42, blockedUntil: 'never' })
    )

    await expect(
      withRefreshAdmission(env.OAUTH_KV, identity, async () => 'refreshed')
    ).resolves.toBe('refreshed')
  })

  it('fails closed when a KV claim cannot be written', async () => {
    vi.spyOn(env.OAUTH_KV, 'put').mockRejectedValueOnce(new Error('KV unavailable'))

    await expect(
      withRefreshAdmission(env.OAUTH_KV, grant(), async () => 'must not run')
    ).rejects.toMatchObject({
      code: 'temporarily_unavailable',
      statusCode: 429,
      headers: { 'Retry-After': '30' }
    })
  })

  it('releases admission after any callback error', async () => {
    const identity = grant()

    await expect(
      withRefreshAdmission(env.OAUTH_KV, identity, async () => {
        throw new OAuthError('invalid_grant', 'dead token', 400)
      })
    ).rejects.toMatchObject({ code: 'invalid_grant' })

    await expect(
      withRefreshAdmission(env.OAUTH_KV, identity, async () => 'retry succeeded')
    ).resolves.toBe('retry succeeded')
  })

  it('does not leave a phantom KV lockout when the post-settle KV read fails', async () => {
    const identity = grant()
    const origGet = env.OAUTH_KV.get.bind(env.OAUTH_KV)
    let calls = 0
    vi.spyOn(env.OAUTH_KV, 'get').mockImplementation(((...args: Parameters<typeof origGet>) => {
      calls++
      // 1st read checks existing claim (succeeds); 2nd read is post-settle verification (fails).
      if (calls === 2) {
        return Promise.reject(new Error('transient KV read error'))
      }
      return origGet(...args)
    }) as typeof origGet)

    await expect(
      withRefreshAdmission(env.OAUTH_KV, identity, async () => 'must not run')
    ).rejects.toMatchObject({ statusCode: 429 })

    // No refresh ran, so the claim must not stay behind in KV to block retries.
    const key = `oauth:refresh-admission:v1:${identity.userId}:${identity.grantId}`
    expect(await origGet(key)).toBeNull()
  })

  it('does not let a slow failing refresh wipe a newer request local block in the same isolate', async () => {
    const identity = grant()
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    let failFirst!: (err: Error) => void
    let resolveSecond!: (value: string) => void
    const first = withRefreshAdmission(
      env.OAUTH_KV,
      identity,
      () =>
        new Promise<string>((_, reject) => {
          failFirst = reject
        })
    )
    first.catch(() => {})
    await vi.waitFor(() => expect(failFirst).toBeDefined())

    // Advance past the 10s admission window while the first refresh is still stuck.
    now += 11_000
    const second = withRefreshAdmission(
      env.OAUTH_KV,
      identity,
      () =>
        new Promise<string>((resolve) => {
          resolveSecond = resolve
        })
    )
    await vi.waitFor(() => expect(resolveSecond).toBeDefined())

    // First refresh finally fails and calls releaseAdmission.
    failFirst(new Error('upstream timeout'))
    await expect(first).rejects.toThrow('upstream timeout')

    // A third concurrent request in the same isolate must be rejected locally without hitting KV.
    const kvGet = vi.spyOn(env.OAUTH_KV, 'get')
    await expect(
      withRefreshAdmission(env.OAUTH_KV, identity, async () => 'third must not run')
    ).rejects.toMatchObject({ statusCode: 429 })
    expect(kvGet).not.toHaveBeenCalled()

    resolveSecond('second succeeded')
    await expect(second).resolves.toBe('second succeeded')
  })
})
