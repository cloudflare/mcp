import { AuthorizationError } from '@cloudflare/workers-oauth-provider'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createOAuth } from '../../src/oauth/index.js'
import type { OAuthOptions } from '../../src/oauth/index.js'
import { RESOURCE, User, deploy } from './harness.js'
import type { TestEnv } from './harness.js'

function options(): OAuthOptions<TestEnv> {
  return {
    resource: RESOURCE,
    scopes: ['read:user', 'repo'],
    requiredScopes: ['read:user'],
    async handleSignIn(request, oauth) {
      const url = new URL(request.url)
      if (url.pathname === '/authorize' && request.method === 'GET') {
        const consent = await oauth.beginConsent(await oauth.parseAuthRequest(request))
        consent.headers.set('content-type', 'text/html; charset=utf-8')
        return new Response(
          `<form method="post" action="/authorize">
            <input type="hidden" name="handle" value="${consent.handle}">
            <button name="action" value="approve">Allow</button>
            <button name="action" value="deny">Deny</button>
          </form>`,
          { headers: consent.headers }
        )
      }
      if (url.pathname === '/authorize' && request.method === 'POST') {
        const data = await request.formData()
        const handle = data.get('handle')
        if (typeof handle !== 'string') {
          return new Response('Missing consent handle', { status: 400 })
        }
        if (data.get('action') !== 'approve') {
          const denied = await oauth.denyConsent(request, handle)
          return new Response(null, { status: 302, headers: denied.headers })
        }
        const approved = await oauth.approveConsent(request, handle)
        const signIn = await oauth.beginUpstream(approved.request, { headers: approved.headers })
        const callback = new URL('/app/confirm', url)
        callback.searchParams.set('state', signIn.state)
        signIn.headers.set('location', callback.href)
        return new Response(null, { status: 302, headers: signIn.headers })
      }
      if (url.pathname === '/app/confirm' && request.method === 'GET') {
        try {
          const approved = await oauth.finishUpstream(request)
          // The fixture stands in for an app that has verified its user's identity.
          const result = await oauth.completeAuthorization({
            request: approved.request,
            scope: approved.request.scope,
            userId: 'app/user',
            metadata: {},
            props: { installationId: 'site' }
          })
          approved.headers.set('location', result.redirectTo)
          return new Response(null, { status: 302, headers: approved.headers })
        } catch (error) {
          if (error instanceof AuthorizationError) {
            return new Response('Restart sign-in', { status: 400 })
          }
          throw error
        }
      }
      return null
    }
  }
}

describe('application-owned sign-in', () => {
  it('authorizes an MCP client, then steps up without an upstream token exchange', async () => {
    const deployment = await deploy(options)
    const user = new User(deployment)

    await user.client()
    const token = user.tokens()?.access_token ?? ''
    const auth = await deployment.oauth.authenticate(
      new Request(RESOURCE, { headers: { authorization: `Bearer ${token}` } }),
      deployment.env
    )
    expect(auth).toMatchObject({
      ok: true,
      auth: { userId: 'app/user', scopes: ['read:user'], props: { installationId: 'site' } }
    })
    expect(await user.text('write')).toBe('written')
    expect(user.authorizationUrls.map((url) => url.searchParams.get('scope'))).toEqual([
      'read:user',
      'read:user repo'
    ])
    expect(deployment.exchanges.some((exchange) => exchange.status === 403)).toBe(true)
    expect(deployment.upstream.tokenRequests).toEqual([])
  })

  it('refreshes the MCP token without signing in again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const deployment = await deploy(options)
    const user = new User(deployment)
    expect(await user.text('write')).toBe('written')
    const initial = user.tokens()
    if (initial?.expires_in === undefined) {
      throw new Error('Expected an access token with a lifetime')
    }

    vi.setSystemTime(Date.now() + (initial.expires_in + 1) * 1000)
    expect(await user.text('write')).toBe('written')
    expect(user.tokens()?.access_token).not.toBe(initial.access_token)
    expect(user.authorizationUrls).toHaveLength(2)
    expect(deployment.upstream.tokenRequests).toEqual([])
  })

  it('returns access_denied to the client when the user declines consent', async () => {
    const deployment = await deploy(options)
    const user = new User(deployment, { consent: 'deny' })

    await expect(user.client()).rejects.toThrow(/access_denied/)
    expect(user.tokens()).toBeUndefined()
    expect(deployment.exchanges.some(({ url }) => new URL(url).pathname === '/app/confirm')).toBe(
      false
    )
  })

  it('rejects a callback without a sign-in transaction and leaves unrelated routes alone', async () => {
    const deployment = await deploy(options)
    const callback = new URL('/app/confirm', RESOURCE)
    const response = await deployment.fetch(new Request(callback))
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect((await deployment.fetch(new Request(new URL('/unhandled', RESOURCE)))).status).toBe(404)
  })
})

describe('sign-in configuration', () => {
  it('requires exactly one sign-in mode at runtime', () => {
    const shared = { scopes: [] }
    expect(() => {
      // @ts-expect-error Verify the runtime guard for untyped callers.
      createOAuth(shared)
    }).toThrow('Set exactly one of upstream and handleSignIn')
    const upstream = {
      authorizationUrl: 'https://upstream.example/authorize',
      tokenUrl: 'https://upstream.example/token',
      clientId: 'example'
    }
    expect(() => {
      // @ts-expect-error Verify the runtime guard for untyped callers.
      createOAuth({ ...shared, upstream, handleSignIn: () => null })
    }).toThrow('Set exactly one of upstream and handleSignIn')
  })
})
