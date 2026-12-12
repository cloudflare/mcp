import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { MCP_DOCS_URL } from '../src/browser-redirect'
import { MCP_HOST } from './helpers/mcp'

const BROWSER_NAV_HEADERS = {
  Host: MCP_HOST,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document'
}

describe('worker: browser docs redirect', () => {
  it('redirects unauthenticated browser document navigations on GET / to the MCP docs', async () => {
    const response = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/', {
        method: 'GET',
        headers: BROWSER_NAV_HEADERS,
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe(MCP_DOCS_URL)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Vary')).toBeNull()
  })

  it('keeps 404 on POST /, HEAD /, and non-browser or authenticated GET / requests', async () => {
    const revokedToken = ['user', 'grant', 'revoked'].join(':')
    const requests = [
      new Request('https://mcp.cloudflare.com/', {
        method: 'POST',
        headers: BROWSER_NAV_HEADERS,
        redirect: 'manual'
      }),
      new Request('https://mcp.cloudflare.com/', {
        method: 'HEAD',
        headers: BROWSER_NAV_HEADERS,
        redirect: 'manual'
      }),
      new Request('https://mcp.cloudflare.com/', {
        method: 'GET',
        headers: { Host: MCP_HOST },
        redirect: 'manual'
      }),
      new Request('https://mcp.cloudflare.com/', {
        method: 'GET',
        headers: { Host: MCP_HOST, Accept: 'text/event-stream' },
        redirect: 'manual'
      }),
      new Request('https://mcp.cloudflare.com/', {
        method: 'GET',
        headers: {
          ...BROWSER_NAV_HEADERS,
          Authorization: `Bearer ${revokedToken}`
        },
        redirect: 'manual'
      })
    ]

    for (const request of requests) {
      const response = await exports.default.fetch(request)
      expect(response.status).toBe(404)
      expect(response.headers.get('Location')).toBeNull()
    }
  })

  it('redirects unauthenticated browser document navigations on GET /mcp to the MCP docs', async () => {
    for (const url of [
      'https://mcp.cloudflare.com/mcp',
      'https://mcp.cloudflare.com/mcp?codemode=false'
    ]) {
      const response = await exports.default.fetch(
        new Request(url, {
          method: 'GET',
          headers: BROWSER_NAV_HEADERS,
          redirect: 'manual'
        })
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe(MCP_DOCS_URL)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      expect(response.headers.get('Vary')).toBeNull()
    }
  })

  it('keeps 401 OAuth challenge on GET /mcp without browser Fetch Metadata headers', async () => {
    const response = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/mcp', {
        method: 'GET',
        headers: { Host: MCP_HOST, Accept: 'text/html' },
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('resource_metadata=')
  })

  it('keeps 401 OAuth challenge for browser fetch() requests with Sec-Fetch-Mode: cors', async () => {
    const response = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/mcp', {
        method: 'GET',
        headers: {
          Host: MCP_HOST,
          Accept: 'text/html, */*',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Dest': 'empty'
        },
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('resource_metadata=')
  })

  it('keeps 401 OAuth challenge when Accept includes application/json or text/event-stream', async () => {
    for (const accept of [
      'text/html, application/json',
      'text/html, text/event-stream',
      'text/event-stream'
    ]) {
      const response = await exports.default.fetch(
        new Request('https://mcp.cloudflare.com/mcp', {
          method: 'GET',
          headers: {
            ...BROWSER_NAV_HEADERS,
            Accept: accept
          },
          redirect: 'manual'
        })
      )
      expect(response.status).toBe(401)
      expect(response.headers.get('WWW-Authenticate')).toContain('resource_metadata=')
    }
  })

  it('keeps 401 OAuth challenge when MCP-Protocol-Version is present', async () => {
    const response = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/mcp', {
        method: 'GET',
        headers: {
          ...BROWSER_NAV_HEADERS,
          'MCP-Protocol-Version': '2026-07-28'
        },
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('resource_metadata=')
  })

  it('does not redirect GET /mcp when Authorization is present', async () => {
    const revokedToken = ['user', 'grant', 'revoked'].join(':')
    const response = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/mcp', {
        method: 'GET',
        headers: {
          ...BROWSER_NAV_HEADERS,
          Authorization: `Bearer ${revokedToken}`
        },
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('Location')).toBeNull()
  })

  it('keeps 401 OAuth challenge on POST /mcp even with browser navigation headers', async () => {
    const response = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/mcp', {
        method: 'POST',
        headers: BROWSER_NAV_HEADERS,
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('resource_metadata=')
  })

  it('still rejects disallowed Host headers before redirecting on /mcp', async () => {
    const response = await exports.default.fetch(
      new Request('https://evil.example/mcp', {
        method: 'GET',
        headers: {
          ...BROWSER_NAV_HEADERS,
          Host: 'evil.example'
        },
        redirect: 'manual'
      })
    )
    expect(response.status).toBe(403)
    expect(response.headers.get('Location')).toBeNull()
  })
})
