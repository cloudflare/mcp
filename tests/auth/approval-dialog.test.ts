import { describe, expect, it } from 'vitest'

import { REQUIRED_SCOPES, SCOPE_DEFINITIONS, SCOPE_TEMPLATES } from '../../src/auth/scopes'
import {
  CONSENT_TEMPLATE_COOKIE,
  displayClientName,
  readRememberedTemplate,
  rememberedTemplateCookie,
  renderApprovalDialog,
  renderErrorPage,
  type ApprovalDialogOptions
} from '../../src/auth/workers-oauth-utils'

function render(
  options: Partial<ApprovalDialogOptions> = {},
  request = new Request('https://mcp.cloudflare.com/authorize')
): Promise<string> {
  const response = renderApprovalDialog(request, {
    consent: {
      clientId: 'opaque-client-id',
      clientName: 'Test client',
      redirectUri: 'https://callback.example/oauth/callback',
      redirectHost: 'callback.example',
      redirectIsLoopback: false,
      scope: []
    },
    server: { name: 'Cloudflare API MCP' },
    handle: 'test-consent-handle',
    headers: new Headers({ 'Set-Cookie': '__Host-oauth-consent-0123456789abcdef=test' }),
    scopeTemplates: {},
    scopeDefinitions: {},
    requiredScopes: [],
    initialScopes: [],
    ...options
  })

  return response.text()
}

/**
 * Text inside `<main>` as a person reads it, with whitespace collapsed. The
 * page's script and styles sit outside `<main>`, so skipping everything
 * between `<` and `>` leaves only the visible text.
 */
function visibleText(html: string): string {
  const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'))
  let text = ''
  let inTag = false
  for (const char of main) {
    if (char === '<') inTag = true
    else if (char === '>') inTag = false
    else if (!inTag) text += char
  }
  return text.replace(/\s+/g, ' ')
}

function noticeText(html: string): string {
  const start = html.indexOf('id="clientNotice">')
  return html.slice(start, html.indexOf('</p>', start))
}

describe('OAuth page colour scheme', () => {
  // Cloudflare's authorization screen, which follows the consent page, is always light.
  it('renders the consent page in light mode regardless of the system preference', async () => {
    const body = await render()
    expect(body).toContain('color-scheme: light;')
    expect(body).not.toContain('color-scheme: light dark')
  })

  it('renders the error page in light mode regardless of the system preference', async () => {
    const body = await renderErrorPage('Server Error', 'Try again.').text()
    expect(body).toContain('color-scheme: light;')
    expect(body).not.toContain('color-scheme: light dark')
  })
})

describe('OAuth approval dialog identity details', () => {
  it('posts back only the consent handle, escaped, with an Allow and a Deny', async () => {
    const body = await render({ handle: 'handle"><script>' })
    expect(body).toContain('name="handle" value="handle&quot;&gt;&lt;script&gt;"')
    expect(body).not.toContain('name="state"')
    expect(body).not.toContain('name="csrf_token"')
    expect(body).toContain('name="decision" value="deny"')
    expect(body).toContain('name="decision" value="approve"')
  })

  it('shows the full CIMD client ID and redirect URLs without credentials', async () => {
    const body = await render({
      consent: {
        clientId: 'https://identity.example/oauth/client.json?sensitive=client-query',
        clientDomain: 'identity.example',
        clientName: 'CIMD client',
        redirectUri: 'https://user@callback.example:8443/oauth/callback?sensitive=redirect-query',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })

    const text = visibleText(body)
    expect(text).toContain(
      'Client ID https://identity.example/oauth/client.json?sensitive=client-query'
    )
    expect(text).toContain(
      'Redirect URI https://callback.example:8443/oauth/callback?sensitive=redirect-query'
    )
    expect(text).not.toContain('Local redirect:')
    expect(body).not.toContain('user@')
  })

  it('does not present a registered client ID as a trusted identity', async () => {
    // describeConsent() sets clientDomain only for a Client ID Metadata Document client.
    const body = await render({
      consent: {
        clientId: 'http://untrusted.example/client.json',
        clientName: '<img src=x onerror=alert(1)>',
        redirectUri: 'https://callback.example/oauth/callback',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })

    const text = visibleText(body)
    expect(text).not.toContain('Client ID')
    expect(body).not.toContain('untrusted.example')
    expect(body).not.toContain('<img src=x onerror=alert(1)>')
    expect(body).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(text).toContain('Redirect URI https://callback.example/oauth/callback')
  })

  it('warns when a native client redirects to a loopback listener', async () => {
    const body = await render({
      consent: {
        clientId: 'https://client.example/oauth/client.json',
        clientDomain: 'client.example',
        clientName: 'Native client',
        redirectUri: 'http://localhost:3210/callback',
        redirectHost: 'localhost',
        redirectIsLoopback: true,
        scope: []
      }
    })

    const text = visibleText(body)
    expect(text).toContain('Redirect URI http://localhost:3210/callback')
    expect(text).toContain(
      'Local redirect: this client will receive the authorization code on this device.'
    )
  })
})

describe('OAuth approval dialog client verification', () => {
  const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b)
  const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e)
  const BRAILLE_BLANK = String.fromCodePoint(0x2800)
  const HANGUL_FILLER = String.fromCodePoint(0x3164)
  const COMBINING_GRAPHEME_JOINER = String.fromCodePoint(0x034f)
  const FULLWIDTH_LESS_THAN = String.fromCodePoint(0xff1c)
  const FULLWIDTH_GREATER_THAN = String.fromCodePoint(0xff1e)

  it('ties the label, name and notice together for assistive technology', async () => {
    const body = await render()

    expect(body).toContain(
      'role="group" aria-labelledby="clientVerification clientName" aria-describedby="clientNotice"'
    )
    expect(body).toContain('id="clientVerification">Unverified client</span>')
    expect(body).toContain('id="clientName">Test client</span>')
    expect(body).toContain('<p class="client-notice" id="clientNotice">')
  })

  it('shows the cleaned client name on the page', async () => {
    const body = await render({
      consent: {
        clientId: 'opaque-client-id',
        clientName: `Example${ZERO_WIDTH_SPACE}Editor${RIGHT_TO_LEFT_OVERRIDE}Two`,
        redirectUri: 'https://callback.example/oauth/callback',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })

    expect(body).toContain('id="clientName">Example Editor Two</span>')
    expect(body).not.toContain(ZERO_WIDTH_SPACE)
    expect(body).not.toContain(RIGHT_TO_LEFT_OVERRIDE)
  })

  it('escapes markup that normalization produces from fullwidth characters', async () => {
    const body = await render({
      consent: {
        clientId: 'opaque-client-id',
        clientName: `${FULLWIDTH_LESS_THAN}b${FULLWIDTH_GREATER_THAN}Example`,
        redirectUri: 'https://callback.example/oauth/callback',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })

    expect(body).toContain('id="clientName">&lt;b&gt;Example</span>')
    expect(body).not.toContain('<b>Example')
  })

  it('labels a registered client as unverified and its name as self-reported', async () => {
    const body = await render()
    const text = visibleText(body)

    expect(text.indexOf('Unverified client')).toBeLessThan(text.indexOf('Test client'))
    expect(noticeText(body)).toContain('supplied by the client')
    expect(noticeText(body)).toContain('not verified by Cloudflare')
    expect(noticeText(body)).toContain('Check the redirect destination')
    expect(text).not.toContain('Client ID')
    expect(text).not.toContain('Self-reported name')
  })

  it('labels a Client ID Metadata Document client as unverified too', async () => {
    const body = await render({
      consent: {
        clientId: 'https://identity.example/oauth/client.json',
        clientDomain: 'identity.example',
        clientName: 'CIMD client',
        redirectUri: 'https://callback.example/oauth/callback',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })
    const text = visibleText(body)

    expect(body).toContain('id="clientVerification">Unverified client</span>')
    expect(text.indexOf('Unverified client')).toBeLessThan(text.indexOf('CIMD client'))
    expect(noticeText(body)).toContain('not verified by Cloudflare')
    expect(noticeText(body)).toContain('Cloudflare has not verified who controls that address')
    expect(noticeText(body)).toContain('Check the redirect destination')
    expect(noticeText(body)).not.toContain('identity.example')
    expect(noticeText(body)).not.toMatch(/Cloudflare (has )?(confirmed|verified)/)
    expect(text).toContain('Client ID https://identity.example/oauth/client.json')
  })

  it('labels a client with a non-HTTPS metadata URL as unverified', async () => {
    const body = await render({
      consent: {
        clientId: 'http://identity.example/oauth/client.json',
        clientDomain: 'identity.example',
        clientName: 'Plain HTTP client',
        redirectUri: 'https://callback.example/oauth/callback',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })
    const text = visibleText(body)

    expect(text.indexOf('Unverified client')).toBeLessThan(text.indexOf('Plain HTTP client'))
    expect(text).not.toContain('identity.example')
    expect(text).not.toContain('Client ID')
  })

  it('keeps the client name out of the page title', async () => {
    const body = await render()

    expect(body).toContain('<title>Authorize application | Cloudflare</title>')
  })

  it('shows the callback host on its own line, without credentials, path or query', async () => {
    const body = await render({
      consent: {
        clientId: 'opaque-client-id',
        clientName: 'Test client',
        redirectUri: 'https://user@callback.example:8443/oauth/callback?next=other.example',
        redirectHost: 'callback.example',
        redirectIsLoopback: false,
        scope: []
      }
    })

    expect(visibleText(body)).toContain(
      'Redirect destination callback.example:8443 Redirect URI https://callback.example:8443/oauth/callback?next=other.example'
    )
    expect(body).not.toContain('user@')
  })

  it('shows an internationalized callback host in its ASCII form', async () => {
    const body = await render({
      consent: {
        clientId: 'opaque-client-id',
        clientName: 'Test client',
        redirectUri: 'https://bücher.example/callback',
        redirectHost: 'bücher.example',
        redirectIsLoopback: false,
        scope: []
      }
    })

    expect(visibleText(body)).toContain('Redirect destination xn--bcher-kva.example')
  })

  it('refuses to render a redirect URI without a hostname', () => {
    expect(() =>
      renderApprovalDialog(new Request('https://mcp.cloudflare.com/authorize'), {
        consent: {
          clientId: 'opaque-client-id',
          clientName: 'Test client',
          redirectUri: 'not a url',
          redirectHost: '',
          redirectIsLoopback: false,
          scope: []
        },
        server: { name: 'Cloudflare API MCP' },
        handle: 'test-consent-handle',
        headers: new Headers(),
        scopeTemplates: {},
        scopeDefinitions: {},
        requiredScopes: [],
        initialScopes: []
      })
    ).toThrow('Redirect URI must include a hostname')
  })

  it('leaves an ordinary client name unchanged', () => {
    expect(displayClientName('Example Editor 2')).toBe('Example Editor 2')
  })

  it('replaces invisible and direction-changing characters in a client name', () => {
    const name = `Example${ZERO_WIDTH_SPACE}Editor${RIGHT_TO_LEFT_OVERRIDE}\n  Two`

    expect(displayClientName(name)).toBe('Example Editor Two')
  })

  it('names a client whose name has no visible characters', () => {
    expect(displayClientName(` ${ZERO_WIDTH_SPACE}\t`)).toBe('Unnamed client')
  })

  it.each([
    ['a braille blank', BRAILLE_BLANK],
    ['a Hangul filler', HANGUL_FILLER],
    ['a combining grapheme joiner', COMBINING_GRAPHEME_JOINER]
  ])('names a client whose name is only %s', (_description, blank) => {
    expect(displayClientName(blank.repeat(3))).toBe('Unnamed client')
  })

  it('removes blank-rendering characters used as padding inside a name', () => {
    const name = `Example${BRAILLE_BLANK.repeat(10)}${HANGUL_FILLER}Editor`

    expect(displayClientName(name)).toBe('Example Editor')
  })

  it('shortens a long client name to 80 characters', () => {
    const shown = displayClientName('a'.repeat(200))

    expect(shown).toBe(`${'a'.repeat(80)}…`)
  })

  it('normalizes compatibility characters in a client name', () => {
    expect(displayClientName('Ｅｘａｍｐｌｅ')).toBe('Example')
  })
})

describe('OAuth approval dialog templates', () => {
  it('preselects Minimal when only the required scopes are requested', async () => {
    const body = await render({
      scopeTemplates: SCOPE_TEMPLATES,
      scopeDefinitions: SCOPE_DEFINITIONS,
      requiredScopes: REQUIRED_SCOPES,
      initialScopes: [...REQUIRED_SCOPES]
    })

    expect(body).toContain('const INITIAL_TEMPLATE = "minimal";')
    expect(visibleText(body)).not.toContain('This client asked for')
  })

  const templates = {
    scopeTemplates: SCOPE_TEMPLATES,
    scopeDefinitions: SCOPE_DEFINITIONS,
    requiredScopes: REQUIRED_SCOPES
  }

  it('lists the scopes a client asked for when they match no template', async () => {
    const body = await render({
      ...templates,
      initialScopes: ['zone.write', 'dns.read', ...REQUIRED_SCOPES]
    })

    const text = visibleText(body)
    expect(text).toContain('This client asked for:')
    expect(text).toContain('Zone Write')
    expect(text).toContain('DNS Read')
    // Identity scopes are part of every template, so they are not listed.
    expect(text).not.toContain('User Read')
    expect(body).toContain('const INITIAL_TEMPLATE = "__requested__";')
  })

  it('preselects a matching template without listing requested scopes', async () => {
    const body = await render({
      ...templates,
      initialScopes: [...SCOPE_TEMPLATES['read-only'].scopes, ...REQUIRED_SCOPES]
    })

    expect(visibleText(body)).not.toContain('This client asked for')
    expect(body).toContain('const INITIAL_TEMPLATE = "read-only";')
  })

  describe('with preselectable scopes', () => {
    const readOnly = { ...templates, preselectableScopes: SCOPE_TEMPLATES['read-only'].scopes }

    it('preselects a request within them', async () => {
      const body = await render({
        ...readOnly,
        initialScopes: [...SCOPE_TEMPLATES['read-only'].scopes, ...REQUIRED_SCOPES]
      })

      expect(body).toContain('const PRESELECT = true;')
      expect(body).not.toContain('id="chooseAccess"')
    })

    it('preselects nothing when a request matching Full access goes beyond them', async () => {
      // An unverified client asking for every scope must not get Full access from one click.
      const body = await render({
        ...readOnly,
        initialScopes: [...SCOPE_TEMPLATES['full-access'].scopes]
      })

      expect(body).toContain('const INITIAL_TEMPLATE = "full-access";')
      expect(body).toContain('const PRESELECT = false;')
      expect(visibleText(body)).toContain(
        'This client asked for access that can change your account, so nothing is selected for you.'
      )
    })

    it('preselects nothing, but lists the request, when write scopes match no template', async () => {
      const body = await render({
        ...readOnly,
        initialScopes: ['zone.write', 'dns.read', ...REQUIRED_SCOPES]
      })

      expect(body).toContain('const INITIAL_TEMPLATE = "__requested__";')
      expect(body).toContain('const PRESELECT = false;')
      expect(visibleText(body)).toContain('This client asked for:')
      expect(visibleText(body)).toContain('Zone Write')
    })
  })

  it('preselects any request when no preselectable scopes are given', async () => {
    const body = await render({
      ...templates,
      initialScopes: [...SCOPE_TEMPLATES['full-access'].scopes]
    })

    expect(body).toContain('const PRESELECT = true;')
  })
})

describe('OAuth approval dialog Advanced section', () => {
  it('offers an editable list of the base scopes, collapsed by default', async () => {
    const body = await render({
      scopeTemplates: SCOPE_TEMPLATES,
      scopeDefinitions: SCOPE_DEFINITIONS,
      requiredScopes: REQUIRED_SCOPES,
      initialScopes: [...SCOPE_TEMPLATES['read-only'].scopes]
    })

    expect(body).toMatch(
      /<details class="advanced" id="advancedScopes">\s*<summary>Advanced<\/summary>/
    )
    expect(visibleText(body)).toContain('Edit base scopes')
    expect(body).toContain('<textarea id="scopesBox"')
    // The page names edited scopes, so it carries the catalog's display names.
    expect(body).toContain('"zone.write":"Zone Write"')
  })

  it('keeps catalog names from closing the inline script', async () => {
    const body = await render({
      scopeDefinitions: { 'evil.read': { name: '</script><img src=x>', category: 'x' } }
    })

    expect(body).not.toContain('</script><img')
    expect(body).toContain('\\u003c/script>\\u003cimg src=x>')
  })
})

describe('OAuth approval dialog descriptions and remembered choice', () => {
  const templates = {
    scopeTemplates: SCOPE_TEMPLATES,
    scopeDefinitions: SCOPE_DEFINITIONS,
    requiredScopes: REQUIRED_SCOPES,
    preselectableScopes: SCOPE_TEMPLATES['read-only'].scopes
  }

  it('embeds one plain sentence per template and states that Full access excludes billing', async () => {
    const body = await render({
      ...templates,
      initialScopes: [...REQUIRED_SCOPES]
    })

    expect(body).toContain('"minimal":"Sign in only, with apps requesting permissions as needed."')
    expect(body).toContain('"read-only":"View Cloudflare resources without making changes."')
    expect(body).toContain(
      '"full-access":"View and change Cloudflare resources, excluding billing."'
    )
    expect(visibleText(body)).toContain('Full access excludes billing permissions')
  })

  it('preselects the browser cookie choice for Read only when only required scopes are requested', async () => {
    const cookieRequest = new Request('https://mcp.cloudflare.com/authorize', {
      headers: { Cookie: `${CONSENT_TEMPLATE_COOKIE}=read-only` }
    })
    const body = await render({ ...templates, initialScopes: [...REQUIRED_SCOPES] }, cookieRequest)

    expect(body).toContain('const INITIAL_TEMPLATE = "read-only";')
    expect(body).toContain('const PRESELECT = true;')
  })

  it('does not preselect Full access from the browser cookie, keeping write access explicit', async () => {
    // Even if another client previously got Full access in this browser, opening an unverified
    // client must not preselect write access for one-click approval.
    const cookieRequest = new Request('https://mcp.cloudflare.com/authorize', {
      headers: { Cookie: `${CONSENT_TEMPLATE_COOKIE}=full-access` }
    })
    const body = await render({ ...templates, initialScopes: [...REQUIRED_SCOPES] }, cookieRequest)

    expect(body).toContain('const INITIAL_TEMPLATE = "full-access";')
    expect(body).toContain('const PRESELECT = false;')
    expect(visibleText(body)).toContain(
      'Your last choice can change your account, so nothing is selected for you.'
    )
  })

  it('keeps write requests unselected even when the browser cookie remembers Full access', async () => {
    const cookieRequest = new Request('https://mcp.cloudflare.com/authorize', {
      headers: { Cookie: `${CONSENT_TEMPLATE_COOKIE}=full-access` }
    })
    const body = await render(
      { ...templates, initialScopes: ['zone.write', ...REQUIRED_SCOPES] },
      cookieRequest
    )

    expect(body).toContain('const INITIAL_TEMPLATE = "__requested__";')
    expect(body).toContain('const PRESELECT = false;')
  })

  it('preserves a step-up read request instead of overriding it with the remembered cookie', async () => {
    const cookieRequest = new Request('https://mcp.cloudflare.com/authorize', {
      headers: { Cookie: `${CONSENT_TEMPLATE_COOKIE}=read-only` }
    })
    const body = await render(
      { ...templates, initialScopes: ['page.read', ...REQUIRED_SCOPES] },
      cookieRequest
    )

    expect(body).toContain('const INITIAL_TEMPLATE = "__requested__";')
    expect(body).toContain('const PRESELECT = true;')
  })

  it('ignores unknown or prototype-property cookie values', () => {
    for (const value of ['unknown', '__proto__', 'constructor', 'toString']) {
      const req = new Request('https://mcp.cloudflare.com/authorize', {
        headers: { Cookie: `${CONSENT_TEMPLATE_COOKIE}=${value}` }
      })
      expect(readRememberedTemplate(req, SCOPE_TEMPLATES)).toBeUndefined()
    }
  })

  it('sets an HttpOnly SameSite=Lax Path=/authorize cookie for built-in templates only', () => {
    const httpsReq = new Request('https://mcp.cloudflare.com/authorize')
    const cookie = rememberedTemplateCookie(
      httpsReq,
      SCOPE_TEMPLATES,
      SCOPE_TEMPLATES['read-only'].scopes,
      REQUIRED_SCOPES
    )
    expect(cookie).toContain(`${CONSENT_TEMPLATE_COOKIE}=read-only`)
    expect(cookie).toContain('Path=/authorize')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Secure')

    const custom = rememberedTemplateCookie(
      httpsReq,
      SCOPE_TEMPLATES,
      ['dns.read', ...REQUIRED_SCOPES],
      REQUIRED_SCOPES
    )
    expect(custom).toBeUndefined()
  })
})
