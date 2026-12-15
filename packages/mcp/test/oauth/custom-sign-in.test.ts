import { AuthorizationError } from '@cloudflare/workers-oauth-provider'
import { describe, expect, it } from 'vitest'
import { RESOURCE, User, deploy } from './harness.js'
import type { TestEnv } from './harness.js'
import type { OAuthOptions } from '../../src/oauth/index.js'

function options(): OAuthOptions<TestEnv> {
  return {
    resource: RESOURCE,
    scopes: ['read:user', 'repo'],
    requiredScopes: ['read:user'],
    async handleSignIn(request, oauth) {
      const url = new URL(request.url)
      if (url.pathname === '/authorize' && request.method === 'GET') {
        const consent = await oauth.beginConsent(await oauth.parseAuthRequest(request))
        return new Response(
          `<form action="/authorize"><input name="handle" value="${consent.handle}"></form>`,
          { headers: consent.headers }
        )
      }
      if (url.pathname === '/authorize' && request.method === 'POST') {
        const data = await request.formData()
        const handle = data.get('handle')
        if (typeof handle !== 'string') {
          return new Response('Missing consent handle', { status: 400 })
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

  it('rejects a callback without a sign-in transaction and leaves unrelated routes alone', async () => {
    const deployment = await deploy(options)
    const callback = new URL('/app/confirm', RESOURCE)
    const response = await deployment.fetch(new Request(callback))
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect((await deployment.fetch(new Request(new URL('/unhandled', RESOURCE)))).status).toBe(404)
  })
})
