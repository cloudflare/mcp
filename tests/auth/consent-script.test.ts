import { describe, expect, it } from 'vitest'

import {
  READ_SCOPES,
  REQUIRED_SCOPES,
  SCOPE_DEFINITIONS,
  SCOPE_TEMPLATES
} from '../../src/auth/scopes'
import { renderApprovalDialog } from '../../src/auth/workers-oauth-utils'

// Runs the consent page's inline script against a minimal stand-in for the DOM, so what stops a
// one-click grant (no option checked, Continue disabled until the user picks) is tested, not only
// the constants the server embeds. The stand-in covers exactly what the script uses.

function unescapeHtml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

class FakeElement {
  value = ''
  checked = false
  hidden = false
  disabled = false
  dataset: Record<string, string> = {}
  children: FakeElement[] = []
  classList = {
    names: new Set<string>(),
    toggle(name: string, on: boolean) {
      if (on) this.names.add(name)
      else this.names.delete(name)
    }
  }
  private html = ''
  private radios: FakeElement[] = []
  private removeButtons: FakeElement[] = []
  private listeners = new Map<string, Array<() => void>>()

  get innerHTML(): string {
    return this.html
  }

  // Only the template cards are built from markup the script then queries.
  set innerHTML(html: string) {
    this.html = html
    this.children = []
    this.radios = [...html.matchAll(/class="radio-input" name="template" value="([^"]*)"/g)].map(
      ([, value]) => Object.assign(new FakeElement(), { value: unescapeHtml(value) })
    )
    this.removeButtons = [...html.matchAll(/class="radio-card-remove" data-name="([^"]*)"/g)].map(
      ([, name]) => Object.assign(new FakeElement(), { dataset: { name: unescapeHtml(name) } })
    )
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector === '.radio-input') return this.radios
    if (selector === '.radio-card-remove') return this.removeButtons
    throw new Error(`Unexpected selector ${selector}`)
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener()
  }

  appendChild(child: FakeElement): void {
    this.children.push(child)
  }
}

interface ConsentPage {
  radios: () => FakeElement[]
  radio: (value: string) => FakeElement
  continueButton: FakeElement
  scopesBox: FakeElement
  scopesReport: FakeElement
  templatesEl: FakeElement
  requestedScopes: FakeElement | undefined
  removeButtons: () => FakeElement[]
  /** The scopes the form would post. */
  submittedScopes: () => string[]
}

async function openConsentPage(
  initialScopes: readonly string[],
  savedTemplates: Array<{ name: string; scopes: string[] }> = [],
  cookie?: string
): Promise<ConsentPage> {
  const response = renderApprovalDialog(
    new Request('https://mcp.cloudflare.com/authorize', {
      ...(cookie && { headers: { Cookie: cookie } })
    }),
    {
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
      headers: new Headers(),
      scopeTemplates: SCOPE_TEMPLATES,
      scopeDefinitions: SCOPE_DEFINITIONS,
      requiredScopes: REQUIRED_SCOPES,
      initialScopes,
      preselectableScopes: READ_SCOPES
    }
  )
  const html = await response.text()
  // The page has one inline script, which the server writes itself.
  const start = html.indexOf('<script>')
  const end = html.indexOf('</script>', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  const script = html.slice(start + '<script>'.length, end)

  const ids = [
    'templates',
    'hiddenScopes',
    'continueBtn',
    'scopesBox',
    'scopesReport',
    'advancedScopes'
  ]
  if (html.includes('id="requestedScopes"')) ids.push('requestedScopes')
  const elements = new Map(ids.map((id) => [id, new FakeElement()]))
  const document = {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: () => new FakeElement()
  }
  const stored = new Map([['cf-mcp-consent:user-templates:v1', JSON.stringify(savedTemplates)]])
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value)
  }

  // The page's own script, run as the browser would. Its input is the server-rendered page above.
  new Function('document', 'localStorage', script)(document, localStorage)

  const templates = elements.get('templates')!
  return {
    radios: () => templates.querySelectorAll('.radio-input'),
    radio: (value) => {
      const radio = templates.querySelectorAll('.radio-input').find((r) => r.value === value)
      expect(radio, `radio ${value}`).toBeDefined()
      return radio!
    },
    continueButton: elements.get('continueBtn')!,
    scopesBox: elements.get('scopesBox')!,
    scopesReport: elements.get('scopesReport')!,
    templatesEl: templates,
    requestedScopes: elements.get('requestedScopes'),
    removeButtons: () => templates.querySelectorAll('.radio-card-remove'),
    submittedScopes: () => elements.get('hiddenScopes')!.children.map((input) => input.value)
  }
}

function choose(page: ConsentPage, value: string): void {
  for (const radio of page.radios()) radio.checked = radio.value === value
  page.radio(value).dispatch('change')
}

describe('consent page script', () => {
  it('opens a request for Full access with nothing chosen and Continue disabled', async () => {
    const page = await openConsentPage(SCOPE_TEMPLATES['full-access'].scopes)

    expect(page.radios().filter((radio) => radio.checked)).toEqual([])
    expect(page.continueButton.disabled).toBe(true)

    choose(page, 'full-access')
    expect(page.radio('full-access').checked).toBe(true)
    expect(page.continueButton.disabled).toBe(false)
    expect(page.submittedScopes()).toEqual(
      expect.arrayContaining(['logs.write', ...REQUIRED_SCOPES])
    )
  })

  it('lists requested write scopes while nothing is chosen, and grants them only once picked', async () => {
    const page = await openConsentPage(['zone.write', 'dns.read', ...REQUIRED_SCOPES])

    expect(page.requestedScopes?.hidden).toBe(false)
    expect(page.continueButton.disabled).toBe(true)
    expect(page.submittedScopes()).not.toContain('zone.write')

    choose(page, '__requested__')
    expect(page.continueButton.disabled).toBe(false)
    expect(page.submittedScopes()).toEqual(expect.arrayContaining(['zone.write', 'dns.read']))
  })

  it('still preselects a read-only request', async () => {
    const page = await openConsentPage(SCOPE_TEMPLATES['read-only'].scopes)

    expect(page.radio('read-only').checked).toBe(true)
    expect(page.continueButton.disabled).toBe(false)
  })

  it('clears the Advanced box when the chosen saved template is removed', async () => {
    const page = await openConsentPage(SCOPE_TEMPLATES['full-access'].scopes, [
      { name: 'Mine', scopes: ['zone.write'] }
    ])

    choose(page, 'saved:Mine')
    expect(page.scopesBox.value).toBe('zone.write')
    expect(page.continueButton.disabled).toBe(false)

    page.removeButtons()[0].dispatch('click')
    expect(page.radios().filter((radio) => radio.checked)).toEqual([])
    expect(page.scopesBox.value).toBe('')
    expect(page.continueButton.disabled).toBe(true)
  })

  it('renders template descriptions and readable scope names in Advanced before editing', async () => {
    const page = await openConsentPage(SCOPE_TEMPLATES['read-only'].scopes)

    expect(page.templatesEl.innerHTML).toContain(
      'Sign in only, with apps requesting permissions as needed.'
    )
    expect(page.templatesEl.innerHTML).toContain(
      'View Cloudflare resources without making changes.'
    )
    expect(page.templatesEl.innerHTML).toContain(
      'View and change Cloudflare resources, excluding billing.'
    )
    // Readable scope names appear in Advanced even before editing the textarea.
    expect(page.scopesReport.innerHTML).toContain('permissions selected')
    expect(page.scopesReport.innerHTML).toContain('class="badge"')
    expect(page.scopesReport.innerHTML).toContain('more</li>')
  })

  it('preselects Read only from the browser cookie on Minimal reconnect, but never Full access or write requests', async () => {
    const rememberedRead = await openConsentPage(
      REQUIRED_SCOPES,
      [],
      'cf_mcp_consent_template=read-only'
    )
    expect(rememberedRead.radio('read-only').checked).toBe(true)
    expect(rememberedRead.continueButton.disabled).toBe(false)

    // A remembered Full access cookie must not preselect write scopes for any client.
    const rememberedWrite = await openConsentPage(
      REQUIRED_SCOPES,
      [],
      'cf_mcp_consent_template=full-access'
    )
    expect(rememberedWrite.radios().filter((radio) => radio.checked)).toEqual([])
    expect(rememberedWrite.continueButton.disabled).toBe(true)

    // Client-requested write scopes stay unselected even with a remembered cookie.
    const writeReq = await openConsentPage(
      ['zone.write', ...REQUIRED_SCOPES],
      [],
      'cf_mcp_consent_template=read-only'
    )
    expect(writeReq.radios().filter((radio) => radio.checked)).toEqual([])
    expect(writeReq.continueButton.disabled).toBe(true)
  })
})
