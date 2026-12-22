import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { User, deploy, exampleOptions } from './harness.js'
import type { Deployment, UpstreamBehavior } from './harness.js'

beforeEach(() => {
  // Only the clock: the upstream provider's sockets and the client's timers keep running.
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the client’s access token', () => {
  it.each([
    [undefined, 3600],
    [7200, 3600],
    [600, 600],
    [30, 60]
  ])(
    'lives an hour at most, or until the upstream token expires in %s seconds, but at least a minute',
    async (upstreamLifetime, lifetime) => {
      const deployment = await deploy(exampleOptions, rotating({ lifetime: upstreamLifetime }))
      const user = new User(deployment)
      await user.client()
      expect(user.tokens()?.expires_in).toBe(lifetime)
    }
  )
})

describe('refreshing', () => {
  it('renews the upstream token when it expires within five minutes', async () => {
    const deployment = await deploy(exampleOptions, rotating({ lifetime: 600 }))
    const user = new User(deployment)
    const first = await upstreamTokenOf(user)

    later(11 * 60)
    const second = await upstreamTokenOf(user)

    expect(second).not.toBe(first)
    expect(grantsOf(deployment)).toEqual(['authorization_code', 'refresh_token'])
    expect(deployment.upstream.tokenExchanges[1]?.authorization).toBe(
      `Basic ${btoa('upstream-client:upstream-secret')}`
    )
    expect(Object.fromEntries(deployment.upstream.tokenRequests[1] ?? [])).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'upstream-refresh-1'
    })
    expect(statusesOf(deployment, '/token')).toEqual([200, 200])
    // Refreshed without the user.
    expect(user.consentPages).toHaveLength(1)
  })

  it('preserves custom grant props across upstream token refreshes', async () => {
    const deployment = await deploy(
      (upstream) =>
        exampleOptions(upstream, {
          resolveGrant: () => ({
            userId: 'user-99',
            props: { cloudId: 'cloud-123' }
          })
        }),
      rotating({ lifetime: 600 })
    )
    const user = new User(deployment)
    const first = await user.whoami()
    expect(first.auth.props).toEqual({ cloudId: 'cloud-123' })

    later(11 * 60)
    const second = await user.whoami()
    expect(second.token).not.toBe(first.token)
    expect(second.auth.userId).toBe('user-99')
    expect(second.auth.props).toEqual({ cloudId: 'cloud-123' })
  })

  it('preserves GrantResolution.principal across upstream token refreshes', async () => {
    const deployment = await deploy(
      (upstream) =>
        exampleOptions(upstream, {
          resolveGrant: () => ({
            userId: 'user-99',
            principal: 'org:acme:user:99',
            props: { cloudId: 'cloud-123' }
          })
        }),
      rotating({ lifetime: 600 })
    )
    const user = new User(deployment)
    const first = await user.whoami()
    expect(first.auth.principal).toBe('org:acme:user:99')
    expect(first.auth.userId).toBe('user-99')

    later(11 * 60)
    const second = await user.whoami()
    expect(second.token).not.toBe(first.token)
    expect(second.auth.principal).toBe('org:acme:user:99')
    expect(second.auth.userId).toBe('user-99')
    expect(second.auth.props).toEqual({ cloudId: 'cloud-123' })
  })

  it('never promotes ephemeral or resolved userId to principal', async () => {
    // Without resolveGrant, handleUpstream generates an ephemeral UUID userId; principal stays undefined.
    const ephemeralDeployment = await deploy(exampleOptions, rotating({ lifetime: 600 }))
    const ephemeralUser = new User(ephemeralDeployment)
    const ephemeral = await ephemeralUser.whoami()
    expect(ephemeral.auth.userId).toBeTruthy()
    expect(ephemeral.auth.principal).toBeUndefined()

    // With resolveGrant returning only userId (no principal), principal also stays undefined.
    const resolvedDeployment = await deploy(
      (upstream) =>
        exampleOptions(upstream, {
          resolveGrant: () => ({ userId: 'stable-user-1' })
        }),
      rotating({ lifetime: 600 })
    )
    const resolvedUser = new User(resolvedDeployment)
    const resolved = await resolvedUser.whoami()
    expect(resolved.auth.userId).toBe('stable-user-1')
    expect(resolved.auth.principal).toBeUndefined()
  })

  it('keeps the upstream token while it has more than five minutes left', async () => {
    const deployment = await deploy(exampleOptions, rotating({ lifetime: 7200 }))
    const user = new User(deployment)
    const first = await upstreamTokenOf(user)

    later(61 * 60)
    expect(await upstreamTokenOf(user)).toBe(first)
    expect(grantsOf(deployment)).toEqual(['authorization_code'])
    // The client's new token lives until the upstream one expires.
    expect(user.tokens()?.expires_in).toBe(7200 - 61 * 60)
  })

  it('keeps the upstream refresh token when the upstream provider doesn’t rotate it', async () => {
    const deployment = await deploy(exampleOptions, rotating({ lifetime: 600, rotate: false }))
    const user = new User(deployment)
    await upstreamTokenOf(user)
    later(11 * 60)
    await upstreamTokenOf(user)
    later(11 * 60)
    await upstreamTokenOf(user)
    expect(
      deployment.upstream.tokenRequests
        .slice(1)
        .map((parameters) => parameters.get('refresh_token'))
    ).toEqual(['upstream-refresh-1', 'upstream-refresh-1'])
  })

  it.each([
    ['refuses it', { status: 400, body: { error: 'invalid_grant' } }],
    ['refuses it as GitHub does, with 200', { body: { error: 'bad_refresh_token' } }],
    ['returns a bare 400 with no error code', { status: 400, body: {} }]
  ])(
    'revokes the grant when the upstream provider %s, so the client signs in again',
    async (_name, refusal) => {
      const behavior = rotating({ lifetime: 600 })
      const deployment = await deploy(exampleOptions, behavior)
      const user = new User(deployment)
      const first = await upstreamTokenOf(user)

      deployment.upstream.behavior.token = (parameters, scopes) =>
        parameters.get('grant_type') === 'refresh_token'
          ? refusal
          : behavior.token(parameters, scopes)
      later(11 * 60)
      const second = await upstreamTokenOf(user)

      expect(second).not.toBe(first)
      expect(statusesOf(deployment, '/token')).toEqual([200, 400, 200])
      expect(user.consentPages).toHaveLength(2)
    }
  )

  it.each([
    ['invalid_client', { status: 400, body: { error: 'invalid_client' } }],
    ['unauthorized_client', { status: 400, body: { error: 'unauthorized_client' } }],
    ['HTTP 401', { status: 401, body: { error: 'unauthorized' } }]
  ])(
    'answers 502 server_error and keeps the grant on upstream %s during refresh',
    async (_name, refusal) => {
      const behavior = rotating({ lifetime: 600 })
      const deployment = await deploy(exampleOptions, behavior)
      const user = new User(deployment)
      const first = await user.whoami()
      const refreshToken = user.tokens()?.refresh_token ?? ''
      const clientId = first.auth.clientId ?? ''

      deployment.upstream.behavior.token = (parameters, scopes) =>
        parameters.get('grant_type') === 'refresh_token'
          ? refusal
          : behavior.token(parameters, scopes)
      later(11 * 60)

      const failed = await deployment.fetch(
        new Request('https://mcp.example.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientId
          })
        })
      )
      expect(failed.status).toBe(502)
      expect(await failed.json()).toMatchObject({ error: 'server_error' })

      // Once client configuration recovers, the same grant and refresh token still work.
      deployment.upstream.behavior.token = behavior.token
      const recovered = await deployment.fetch(
        new Request('https://mcp.example.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientId
          })
        })
      )
      expect(recovered.status).toBe(200)
      expect(user.consentPages).toHaveLength(1)
    }
  )

  it('keeps a still-valid grant without a refresh token within marginSeconds and only revokes after expiry', async () => {
    // Downstream token lives 300s while upstream token lives 500s with no refresh_token.
    const deployment = await deploy(
      (upstream) => exampleOptions(upstream, { refresh: { maxAccessTokenTTL: 300 } }),
      rotating({ lifetime: 500, refresh: false })
    )
    const user = new User(deployment)
    const first = await upstreamTokenOf(user)

    // At 310s, the downstream token expired and the upstream token has 190s left (< 300s margin),
    // but it is still valid so the grant must not be revoked.
    later(310)
    expect(await upstreamTokenOf(user)).toBe(first)
    expect(user.consentPages).toHaveLength(1)

    // After 500s total, the upstream token has actually expired, so refresh revokes and re-authorizes.
    later(310)
    const second = await upstreamTokenOf(user)
    expect(second).not.toBe(first)
    expect(user.consentPages).toHaveLength(2)
  })

  it('reconciles narrowed upstream scopes across consecutive refreshes and cached token reuse', async () => {
    const behavior = rotating({ lifetime: 600 })
    const deployment = await deploy(
      (upstream) => exampleOptions(upstream, { refresh: { maxAccessTokenTTL: 600 } }),
      behavior
    )
    const user = new User(deployment)
    expect(await user.text('write')).toBe('written')
    const first = await user.whoami()
    expect(first.auth.scopes).toEqual(['read:user', 'repo'])

    // First upstream refresh narrows the granted scopes to read:user and issues a long-lived token.
    let refreshCount = 0
    deployment.upstream.behavior.token = (parameters, scopes) => {
      if (parameters.get('grant_type') !== 'refresh_token') {
        return behavior.token(parameters, scopes)
      }
      refreshCount++
      return {
        body: {
          access_token: `upstream-access-narrowed-${refreshCount}`,
          refresh_token: `upstream-refresh-narrowed-${refreshCount}`,
          token_type: 'bearer',
          expires_in: refreshCount === 1 ? 7200 : 600,
          scope: 'read:user'
        }
      }
    }

    later(11 * 60)
    const second = await user.whoami()
    expect(second.token).toBe('upstream-access-narrowed-1')
    expect(second.auth.scopes).toEqual(['read:user'])

    // Second downstream refresh reuses the still-valid upstream token; scopes stay narrowed.
    later(11 * 60)
    const third = await user.whoami()
    expect(third.token).toBe('upstream-access-narrowed-1')
    expect(third.auth.scopes).toEqual(['read:user'])

    // Third downstream refresh hits upstream again with scope: 'read:user'; scopes stay narrowed.
    later(120 * 60)
    const fourth = await user.whoami()
    expect(fourth.token).toBe('upstream-access-narrowed-2')
    expect(fourth.auth.scopes).toEqual(['read:user'])
  })

  it.each([
    ['different upstream scope names', 'api:full', 'api:full'],
    ['no initial upstream scopes', undefined, 'api:full']
  ])(
    'preserves custom scopes mapped by resolveGrant across refreshes when upstream returns %s',
    async (_name, initialScope, refreshedScope) => {
      let count = 0
      const deployment = await deploy(
        (upstream) =>
          exampleOptions(upstream, {
            resolveGrant: () => ({
              userId: 'mapped-user',
              scopes: ['read:user', 'repo']
            })
          }),
        {
          token: (parameters) => {
            count++
            const scope =
              parameters.get('grant_type') === 'refresh_token' ? refreshedScope : initialScope
            return {
              body: {
                access_token: `upstream-access-${count}`,
                refresh_token: `upstream-refresh-${count}`,
                token_type: 'bearer',
                expires_in: 600,
                ...(scope !== undefined && { scope })
              }
            }
          }
        }
      )
      const user = new User(deployment)
      const first = await user.whoami()
      expect(first.auth.scopes).toEqual(['read:user', 'repo'])

      later(11 * 60)
      const second = await user.whoami()
      expect(second.token).toBe('upstream-access-2')
      expect(second.auth.scopes).toEqual(['read:user', 'repo'])
    }
  )

  it('refreshes on every downstream refresh when strategy is always, including grants without expiresAt', async () => {
    const deployment = await deploy(
      (upstream) => exampleOptions(upstream, { refresh: { strategy: 'always' } }),
      rotating({ lifetime: undefined })
    )
    const user = new User(deployment)
    const first = await upstreamTokenOf(user)

    later(61 * 60)
    const second = await upstreamTokenOf(user)
    expect(second).not.toBe(first)
    expect(grantsOf(deployment)).toEqual(['authorization_code', 'refresh_token'])
    expect(user.consentPages).toHaveLength(1)
  })

  it('honors maxAccessTokenTTL even when the upstream provider omits expires_in', async () => {
    const deployment = await deploy(
      (upstream) => exampleOptions(upstream, { refresh: { maxAccessTokenTTL: 900 } }),
      rotating({ lifetime: undefined })
    )
    const user = new User(deployment)
    await user.client()
    expect(user.tokens()?.expires_in).toBe(900)
  })

  it('honors custom marginSeconds and maxAccessTokenTTL on refresh', async () => {
    const deployment = await deploy(
      (upstream) =>
        exampleOptions(upstream, {
          refresh: { marginSeconds: 1800, maxAccessTokenTTL: 900 }
        }),
      rotating({ lifetime: 2400 })
    )
    const user = new User(deployment)
    await user.client()
    expect(user.tokens()?.expires_in).toBe(900)
    const first = await upstreamTokenOf(user)

    // After 16 minutes, 1440s (< 1800s margin) remain on the upstream token, so refresh triggers.
    later(16 * 60)
    const second = await upstreamTokenOf(user)
    expect(second).not.toBe(first)
    expect(grantsOf(deployment)).toEqual(['authorization_code', 'refresh_token'])
  })

  it('revokes the grant of an upstream token that expired and can’t be refreshed', async () => {
    const deployment = await deploy(exampleOptions, rotating({ lifetime: 600, refresh: false }))
    const user = new User(deployment)
    await upstreamTokenOf(user)

    later(11 * 60)
    await upstreamTokenOf(user)

    expect(grantsOf(deployment)).toEqual(['authorization_code', 'authorization_code'])
    expect(statusesOf(deployment, '/token')).toEqual([200, 400, 200])
    expect(user.consentPages).toHaveLength(2)
  })

  it('answers 503 and keeps the grant when the upstream provider fails for now', async () => {
    const behavior = rotating({ lifetime: 600 })
    const deployment = await deploy(exampleOptions, behavior)
    const user = new User(deployment)
    const first = await upstreamTokenOf(user)

    deployment.upstream.behavior.token = (parameters, scopes) =>
      parameters.get('grant_type') === 'refresh_token'
        ? { status: 503, body: { error: 'temporarily_unavailable' } }
        : behavior.token(parameters, scopes)
    later(11 * 60)
    await expect(user.call('whoami')).rejects.toThrow(/temporarily_unavailable|503|Unauthorized/)
    const refused = deployment.exchanges.findLast(
      (exchange) => new URL(exchange.url).pathname === '/token'
    )
    expect(refused?.status).toBe(503)

    // Once the upstream provider recovers, the same grant refreshes.
    deployment.upstream.behavior.token = behavior.token
    const second = await upstreamTokenOf(user)
    expect(second).not.toBe(first)
    expect(user.consentPages).toHaveLength(1)
  })

  it('forwards 429 and Retry-After without revoking the grant when the upstream provider rate-limits refresh', async () => {
    const behavior = rotating({ lifetime: 600 })
    const deployment = await deploy(exampleOptions, behavior)
    const user = new User(deployment)
    const first = await upstreamTokenOf(user)

    deployment.upstream.behavior.token = (parameters, scopes) =>
      parameters.get('grant_type') === 'refresh_token'
        ? {
            status: 429,
            headers: { 'retry-after': '45' },
            body: { error: 'rate_limited' }
          }
        : behavior.token(parameters, scopes)
    later(11 * 60)
    await expect(user.call('whoami')).rejects.toThrow(
      /rate-limited refreshing the grant: rate_limited/
    )
    const refused = deployment.exchanges.findLast(
      (exchange) => new URL(exchange.url).pathname === '/token'
    )
    expect(refused?.status).toBe(429)
    expect(refused?.headers.get('retry-after')).toBe('45')

    deployment.upstream.behavior.token = behavior.token
    const second = await upstreamTokenOf(user)
    expect(second).not.toBe(first)
    expect(user.consentPages).toHaveLength(1)
  })
})

/** An upstream provider issuing a new access token, and refresh token, for each token request. */
function rotating({
  lifetime,
  refresh = true,
  rotate = true
}: {
  lifetime: number | undefined
  refresh?: boolean
  rotate?: boolean
}): Pick<UpstreamBehavior, 'token'> {
  let count = 0
  return {
    token: (parameters, scopes) => {
      count++
      const refreshToken =
        rotate || parameters.get('grant_type') !== 'refresh_token'
          ? `upstream-refresh-${count}`
          : undefined
      return {
        body: {
          access_token: `upstream-access-${count}`,
          token_type: 'bearer',
          scope: scopes.join(' '),
          ...(lifetime !== undefined && { expires_in: lifetime }),
          ...(refresh && refreshToken && { refresh_token: refreshToken })
        }
      }
    }
  }
}

/** The upstream access token a call of the user's gets. */
async function upstreamTokenOf(user: User): Promise<string> {
  return (await user.whoami()).token
}

/** Moves the clock `seconds` ahead. */
function later(seconds: number): void {
  vi.setSystemTime(Date.now() + seconds * 1000)
}

/** The grant types of the token requests the upstream provider received. */
function grantsOf(deployment: Deployment): Array<string | null> {
  return deployment.upstream.tokenRequests.map((parameters) => parameters.get('grant_type'))
}

/** The statuses the deployment answered requests for `path` with. */
function statusesOf(deployment: Deployment, path: string): Array<number> {
  return deployment.exchanges
    .filter((exchange) => new URL(exchange.url).pathname === path)
    .map((exchange) => exchange.status)
}
