import { describe, expect, it } from 'vitest'
import { OAuth2Error, oauth2 } from '../../src/oauth/index.js'

describe('oauth2 client wire protocol', () => {
  it('defaults to HTTP Basic authentication when clientSecret is set and public PKCE when omitted', async () => {
    const seen: Array<{ authorization: string | null; body: URLSearchParams }> = []
    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers)
      seen.push({
        authorization: headers.get('authorization'),
        body: new URLSearchParams(await bodyText(init?.body))
      })
      return Response.json({ access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 })
    }

    const confidential = oauth2({
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'a!b~c d',
      clientSecret: "(e)'f:g*h",
      fetch: mockFetch
    })
    await confidential.exchange({ code: 'c1', redirectUri: 'https://app/cb', codeVerifier: 'v1' })
    expect(seen[0]?.authorization).toBe(`Basic ${btoa('a%21b%7Ec+d:%28e%29%27f%3Ag*h')}`)
    expect(seen[0]?.body.get('client_id')).toBeNull()
    expect(seen[0]?.body.get('client_secret')).toBeNull()

    const publicClient = oauth2({
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'pub-client',
      fetch: mockFetch
    })
    await publicClient.exchange({ code: 'c2', redirectUri: 'https://app/cb', codeVerifier: 'v2' })
    expect(seen[1]?.authorization).toBeNull()
    expect(seen[1]?.body.get('client_id')).toBe('pub-client')
    expect(seen[1]?.body.get('client_secret')).toBeNull()
  })

  it('supports authStyle: body, authParams, tokenParams, scopeDelimiter, and pkce: false', async () => {
    let sentBody = new URLSearchParams()
    const client = oauth2({
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'cid',
      clientSecret: 'csec',
      authStyle: 'body',
      scopeDelimiter: ',',
      pkce: false,
      authParams: { audience: 'https://api.example.com', prompt: 'consent' },
      tokenParams: { resource: 'https://api.example.com' },
      fetch: async (_input, init) => {
        sentBody = new URLSearchParams(await bodyText(init?.body))
        return Response.json({
          access_token: 'tok',
          expires_in: '1800',
          instance_url: 'https://na1.example.com'
        })
      }
    })

    const url = client.authorizeUrl({
      redirectUri: 'https://app/cb',
      state: 'st',
      scopes: ['read', 'write'],
      codeChallenge: 'ignored'
    })
    expect(url.searchParams.get('scope')).toBe('read,write')
    expect(url.searchParams.get('audience')).toBe('https://api.example.com')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('code_challenge')).toBeNull()

    const token = await client.exchange({
      code: 'abc',
      redirectUri: 'https://app/cb',
      codeVerifier: 'ignored'
    })
    expect(sentBody.get('client_id')).toBe('cid')
    expect(sentBody.get('client_secret')).toBe('csec')
    expect(sentBody.get('resource')).toBe('https://api.example.com')
    expect(sentBody.get('code_verifier')).toBeNull()
    expect(token.expiresAt).toBeTypeOf('number')
    expect(token.raw?.instance_url).toBe('https://na1.example.com')
  })

  it('parses application/x-www-form-urlencoded token responses and ignores empty scopes', async () => {
    const client = oauth2({
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'cid',
      clientSecret: 'csec',
      fetch: async () =>
        new Response('access_token=form-tok&token_type=bearer&scope=&expires_in=900', {
          status: 200,
          headers: { 'content-type': 'application/x-www-form-urlencoded' }
        })
    })
    const token = await client.exchange({ code: 'c', redirectUri: 'https://app/cb' })
    expect(token.accessToken).toBe('form-tok')
    expect(token.tokenType).toBe('bearer')
    expect(token.scopes).toBeUndefined()
    expect(token.expiresAt).toBeTypeOf('number')
  })

  it('preserves Retry-After and classifies 429 as non-terminal OAuth2Error', async () => {
    const client = oauth2({
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'cid',
      clientSecret: 'csec',
      fetch: async () =>
        new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '120' }
        })
    })
    await expect(
      client.refresh?.({ accessToken: 'old', refreshToken: 'ref' })
    ).rejects.toMatchObject({
      name: 'OAuth2Error',
      code: 'rate_limited',
      status: 429,
      retryAfter: '120',
      terminal: false
    })
    expect(new OAuth2Error('rate_limited', { status: 429, terminal: false })).toBeInstanceOf(Error)
  })
})

function bodyText(body: BodyInit | null | undefined): Promise<string> {
  return body ? new Response(body).text() : Promise.resolve('')
}
