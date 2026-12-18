import { OAuthError as ProviderOAuthError } from '@cloudflare/workers-oauth-provider'
import type { ConsentDescription } from '@cloudflare/workers-oauth-provider'

import type { ScopeDefinition } from './derived-oauth-scopes'
import type { ScopeTemplate } from './scopes'

/**
 * OAuth error class for handling OAuth-specific errors
 */
export class OAuthError extends ProviderOAuthError {
  constructor(
    code: string,
    description: string,
    statusCode = 400,
    headers: Record<string, string> = {}
  ) {
    super(code, { description, statusCode, headers })
  }

  toResponse(): Response {
    return new Response(
      JSON.stringify({
        error: this.code,
        error_description: this.description
      }),
      {
        status: this.statusCode,
        headers: { 'Content-Type': 'application/json', ...this.headers }
      }
    )
  }

  toHtmlResponse(): Response {
    // oxlint-disable-next-line quality/no-known-value-widening -- An OAuth error code can come from upstream and miss this table.
    const titles: Record<string, string> = {
      invalid_request: 'Invalid Request',
      invalid_grant: 'Invalid Grant',
      invalid_client: 'Invalid Client',
      invalid_token: 'Invalid Token',
      unauthorized_client: 'Unauthorized Client',
      access_denied: 'Access Denied',
      unsupported_response_type: 'Unsupported Response Type',
      invalid_scope: 'Invalid Scope',
      insufficient_scope: 'Insufficient Scope',
      server_error: 'Server Error',
      temporarily_unavailable: 'Temporarily Unavailable'
    }
    const title = titles[this.code] || 'Authorization Error'
    const response = renderErrorPage(
      title,
      this.description,
      `Error code: ${this.code}`,
      this.statusCode
    )
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(this.headers ?? {})) {
      headers.set(name, value)
    }
    return new Response(response.body, { status: response.status, headers })
  }
}

/**
 * Configuration for the approval dialog
 */
export interface ApprovalDialogOptions {
  /**
   * From `describeConsent()`: the client name, the verified domain of a Client ID Metadata
   * Document client, the redirect URI and whether it is a local listener. Client-supplied.
   */
  consent: ConsentDescription
  server: {
    name: string
    logo?: string
    description?: string
  }
  /** From `beginConsent()`: posted back so the provider can recover the stored request. */
  handle: string
  /** From `beginConsent()`: the browser binding cookie and anti-framing headers. */
  headers: Headers
  scopeTemplates: Record<string, ScopeTemplate>
  scopeDefinitions: Readonly<Record<string, ScopeDefinition>>
  requiredScopes: ReadonlyArray<string>
  initialScopes: ReadonlyArray<string>
  /**
   * The scopes a client's request may select for the user. A request for anything beyond them is
   * still offered, but nothing is preselected: the user picks it, so one click on Continue can't
   * grant write access an unverified client chose. Defaults to every scope.
   */
  preselectableScopes?: ReadonlyArray<string>
}

/**
 * Sanitizes HTML content to prevent XSS attacks
 */
function sanitizeHtml(unsafe: string): string {
  return unsafe
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

/**
 * Render a URL as the browser parsed it, without credentials or a fragment.
 * The host keeps the default text colour and the scheme and path are dimmed,
 * so the destination stays easy to spot in a long URL.
 */
function renderDisplayUrl(
  value: string,
  options: { readonly requireHttps: boolean } = { requireHttps: false }
): string | undefined {
  try {
    const url = new URL(value)
    if (!url.hostname) {
      return undefined
    }
    if (options.requireHttps && url.protocol !== 'https:') {
      return undefined
    }
    // Let long URLs wrap after a slash rather than mid-word on narrow screens.
    const rest = sanitizeHtml(url.pathname + url.search).replaceAll('/', '/<wbr>')
    return `<span class="client-detail-url"><span class="url-dim">${sanitizeHtml(url.protocol)}//</span>${sanitizeHtml(url.host)}<span class="url-dim">${rest}</span></span>`
  } catch {
    return undefined
  }
}

const MAX_CLIENT_NAME_LENGTH = 80
const UNNAMED_CLIENT = 'Unnamed client'
const INVISIBLE_OR_CONTROL_CHARACTERS =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\u115F\u1160\u2800]|\u034F|\u17B4|\u17B5/gu

export function displayClientName(claimedName: string): string {
  const visible = claimedName
    .normalize('NFKC')
    .replaceAll(INVISIBLE_OR_CONTROL_CHARACTERS, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  if (!visible) {
    return UNNAMED_CLIENT
  }
  const characters = Array.from(visible)
  if (characters.length <= MAX_CLIENT_NAME_LENGTH) {
    return visible
  }
  return `${characters.slice(0, MAX_CLIENT_NAME_LENGTH).join('').trimEnd()}…`
}

const UNVERIFIED_CLIENT_LABEL = 'Unverified client'
const UNVERIFIED_NAME_NOTICE =
  'Unverified client: the name above is supplied by the client and is not verified by Cloudflare. Any name, brand or domain it mentions is a claim, not proof of who operates it.'
const UNVERIFIED_CLIENT_ID_NOTICE =
  'The Client ID below is the address this client gave for its details; Cloudflare has not verified who controls that address.'
const CHECK_REDIRECT_NOTICE = 'Check the redirect destination below before continuing.'
const CHOOSE_ACCESS_NOTICE =
  'This client asked for access that can change your account, so nothing is selected for you. Choose the access to grant.'
const CHOOSE_REMEMBERED_WRITE_NOTICE =
  'Your last choice can change your account, so nothing is selected for you. Choose the access to grant.'

function unverifiedClientNotice(showsClientId: boolean): string {
  const sentences = showsClientId
    ? [UNVERIFIED_NAME_NOTICE, UNVERIFIED_CLIENT_ID_NOTICE, CHECK_REDIRECT_NOTICE]
    : [UNVERIFIED_NAME_NOTICE, CHECK_REDIRECT_NOTICE]
  return sentences.join(' ')
}

/**
 * Kumo's stacked Cloudflare logo with the current brand cloud colours. The
 * wordmark uses `currentColor`, so it follows the text colour in dark mode.
 */
const CLOUDFLARE_LOGO_SVG = `<svg viewBox="0 0 425.6 143.63" role="img" aria-label="Cloudflare"><path fill="#ff5e1f" d="M360.8,90.69l1-3.6c1.24-4.28.78-8.24-1.3-11.15a11.32,11.32,0,0,0-9-4.43l-73.35-.94a1.49,1.49,0,0,1-1.16-.61,1.51,1.51,0,0,1-.15-1.33,2,2,0,0,1,1.7-1.3l74-.94c8.78-.4,18.29-7.53,21.62-16.22l4.22-11a2.51,2.51,0,0,0,.16-.94,2.35,2.35,0,0,0-.05-.52,48.21,48.21,0,0,0-92.7-5,21.69,21.69,0,0,0-34.58,15.15,22,22,0,0,0,.56,7.59,30.83,30.83,0,0,0-29.93,30.82,31.22,31.22,0,0,0,.32,4.46A1.44,1.44,0,0,0,223.68,92H359.13A1.79,1.79,0,0,0,360.8,90.69Z"/><path fill="#ff9911" d="M385.24,40c-.68,0-1.36,0-2,0a1.55,1.55,0,0,0-.31.07,1.14,1.14,0,0,0-.74.78l-2.89,10c-1.24,4.28-.77,8.24,1.31,11.14a11.3,11.3,0,0,0,9,4.44l15.63.94a1.44,1.44,0,0,1,1.12.6,1.5,1.5,0,0,1,.16,1.34,2,2,0,0,1-1.7,1.3l-16.24.94c-8.82.4-18.33,7.52-21.66,16.21l-1.17,3.07a.87.87,0,0,0,.77,1.18h55.94a1.49,1.49,0,0,0,1.45-1.07A40.15,40.15,0,0,0,385.24,40Z"/><path fill="currentColor" d="M47.34 108.53 L56.88 108.53 L56.88 134.59 L73.54 134.59 L73.54 142.94 L47.34 142.94 L47.34 108.53M83.42,125.84v-.10c0-9.88,8-17.9,18.58-17.9s18.48,7.92,18.48,17.8v.1c0,9.88-8,17.89-18.58,17.89s-18.48-7.91-18.48-17.79m27.33,0v-.1c0-5-3.59-9.29-8.85-9.29s-8.7,4.23-8.7,9.19v.1c0,5,3.59,9.29,8.8,9.29s8.75-4.23,8.75-9.19M132.15,127.85V108.53h9.69v19.13c0,5,2.51,7.32,6.34,7.32s6.34-2.26,6.34-7.08V108.53h9.69v19.08c0,11.11-6.34,16-16.13,16s-15.93-5-15.93-15.73M178.8,108.53h13.27c12.29,0,19.42,7.08,19.42,17v.1c0,9.93-7.22,17.3-19.61,17.3H178.8Zm13.42,26c5.71,0,9.49-3.15,9.49-8.7v-.1c0-5.51-3.78-8.7-9.49-8.7h-3.88v17.5ZM225.35 108.53 L252.88 108.53 L252.88 116.89 L234.89 116.89 L234.89 122.74 L251.16 122.74 L251.16 130.65 L234.89 130.65 L234.89 142.94 L225.35 142.94 L225.35 108.53M266.15 108.53 L275.69 108.53 L275.69 134.59 L292.35 134.59 L292.35 142.94 L266.15 142.94 L266.15 108.53M317.27,108.29h9.19l14.65,34.65H330.89l-2.51-6.14H315.11l-2.46,6.14h-10Zm8.36,21.09-3.84-9.79-3.88,9.79ZM353.4,108.53h16.27c5.26,0,8.89,1.38,11.21,3.74a10.69,10.69,0,0,1,3,8v.1A10.89,10.89,0,0,1,376.85,131l8.21,12H374l-6.93-10.42h-4.18v10.42H353.4Zm15.83,16.52c3.24,0,5.11-1.57,5.11-4.08v-.1c0-2.7-2-4.08-5.16-4.08h-6.25v8.26ZM397.68 108.53 L425.36 108.53 L425.36 116.64 L407.12 116.64 L407.12 121.85 L423.64 121.85 L423.64 129.38 L407.12 129.38 L407.12 134.83 L425.61 134.83 L425.61 142.94 L397.68 142.94 L397.68 108.53M26.46,129.87A8.44,8.44,0,0,1,18.58,135c-5.21,0-8.8-4.33-8.8-9.29v-.1c0-5,3.49-9.19,8.7-9.19a8.63,8.63,0,0,1,8.18,5.7H36.72c-1.61-8.19-8.81-14.31-18.14-14.31C8,107.84,0,115.86,0,125.74v.09c0,9.89,7.86,17.8,18.48,17.8,9.08,0,16.18-5.88,18.05-13.76Z"/></svg>`

/** Font links shared by the consent and error pages. The dashboard uses Inter. */
const PAGE_FONT_LINKS = `<link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" rel="stylesheet">`

/**
 * Kumo 2.14 colour tokens for light and dark mode, resolved from
 * `@cloudflare/kumo/styles` so these standalone pages match the dashboard, plus
 * the page chrome shared by the consent and error pages. The brand accent is
 * Cloudflare's Aerospace Orange, the colour the marketing site and dashboard
 * use for filled brand surfaces.
 *
 * `color-scheme: light` selects the light side of every `light-dark()` token.
 * Cloudflare's authorization screen, which follows the consent page, is always
 * light, so a dark consent page would flash between the two.
 */
const PAGE_CHROME_CSS = `
    :root {
      color-scheme: light;
      --kumo-canvas: light-dark(oklch(98.75% 0 0), oklch(10% 0 0));
      --kumo-elevated: light-dark(oklch(98% 0 0), oklch(12% 0 0));
      --kumo-base: light-dark(#fff, oklch(17% 0 0));
      --kumo-tint: light-dark(oklch(97% 0 0), oklch(26.9% 0 0));
      --kumo-contrast: light-dark(oklch(12% 0 0), oklch(98.5% 0 0));
      --kumo-interact: light-dark(oklch(87% 0 0), oklch(37.1% 0 0));
      --kumo-line: light-dark(oklch(14.5% 0 0 / 0.1), oklch(32% 0 0));
      --kumo-hairline: light-dark(oklch(93.5% 0 0), oklch(26.9% 0 0));
      --kumo-text-default: light-dark(oklch(20.5% 0 0), oklch(97% 0 0));
      --kumo-text-subtle: light-dark(oklch(55.6% 0 0), oklch(70.8% 0 0));
      --kumo-fill: light-dark(oklch(92.2% 0 0), oklch(26.9% 0 0));
      --kumo-text-badge: light-dark(oklch(26.9% 0 0), oklch(92.2% 0 0));
      --kumo-warning: light-dark(oklch(73.9% 0.177 58.2), oklch(64.5% 0.168 50));
      --kumo-warning-tint: light-dark(oklch(93.1% 0.107 94.6 / 0.2), oklch(35.3% 0.079 65 / 0.37));
      --kumo-text-warning: light-dark(oklch(59.7% 0.144 57.5), oklch(75% 0.183 55.934));
      --kumo-info: oklch(68.5% 0.169 237.323);
      --kumo-info-tint: light-dark(oklch(93.2% 0.032 255.6 / 0.45), oklch(38% 0.145 265.5 / 0.22));
      --kumo-text-info: light-dark(oklch(42.4% 0.199 265.638), oklch(70.7% 0.165 254.624));
      --kumo-danger: light-dark(oklch(63.7% 0.237 25.331), oklch(57.7% 0.245 27.325));
      --kumo-danger-tint: light-dark(oklch(93.6% 0.032 17.7 / 0.42), oklch(42.9% 0.176 28.7 / 0.17));
      --kumo-shadow-xs: 0 1px 2px 0 rgb(0 0 0 / 0.05);
      --brand: #ff5e1f;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      background: var(--kumo-canvas);
      color: var(--kumo-text-default);
      font-family: 'Inter', ui-sans-serif, system-ui, sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 1rem 2rem;
      background: var(--kumo-base);
      border-bottom: 1px solid var(--kumo-line);
    }
    .cf-logo { display: flex; color: var(--kumo-text-default); }
    .cf-logo svg { width: auto; height: 32px; }
    .cf-logo-divider { width: 1px; height: 24px; margin: 0 0.5rem; background: var(--kumo-line); }
    .cf-logo-product { color: var(--kumo-text-subtle); }
    .main { flex: 1; display: flex; align-items: flex-start; justify-content: center; padding: 2rem; }
    /* Kumo surface: rounded-lg bg-kumo-base shadow-xs ring ring-kumo-line */
    .card {
      width: 100%;
      max-width: 640px;
      overflow: hidden;
      border-radius: 8px;
      background: var(--kumo-base);
      box-shadow: 0 0 0 1px var(--kumo-line), var(--kumo-shadow-xs);
    }
    /* Kumo Button size="base": h-9 px-3 rounded-lg text-base font-medium shadow-xs */
    .button {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 36px;
      padding: 0 0.75rem;
      overflow: hidden;
      border: 0;
      border-radius: 8px;
      font: inherit;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
      user-select: none;
    }
    .button:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
    .button:disabled { cursor: not-allowed; opacity: 0.5; }
    .button-secondary {
      background: var(--kumo-base);
      color: var(--kumo-text-default);
      box-shadow: 0 0 0 1px var(--kumo-line), var(--kumo-shadow-xs);
    }
    .button-secondary:hover:not(:disabled) { background: var(--kumo-tint); }
    /* Kumo Button variant="primary" with the brand accent as its emphasis colour */
    .button-primary {
      color: #fff;
      background: color-mix(in oklch, var(--brand), white 30%);
      box-shadow: 0 0 0 1px color-mix(in oklch, var(--brand), black 10%), var(--kumo-shadow-xs);
    }
    .button-primary::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      background: linear-gradient(color-mix(in oklch, var(--brand), white 15%), var(--brand));
      box-shadow: inset 0 1px 0 0 color-mix(in oklch, var(--brand), white 30%);
    }
    .button-primary:hover:not(:disabled)::before {
      background: linear-gradient(color-mix(in oklch, var(--brand), white 30%), var(--brand));
    }
    .button-label { position: relative; }
    .footer {
      padding: 1rem 2rem;
      background: var(--kumo-base);
      border-top: 1px solid var(--kumo-line);
      color: var(--kumo-text-subtle);
      font-size: 12px;
      text-align: center;
    }
    .footer a { color: inherit; text-decoration: none; }
    .footer a:hover { color: var(--kumo-text-default); text-decoration: underline; }`

/** Header shared by the consent and error pages. */
const PAGE_HEADER_HTML = `<header class="header">
    <a href="https://cloudflare.com" class="cf-logo">${CLOUDFLARE_LOGO_SVG}</a>
    <div class="cf-logo-divider"></div>
    <span class="cf-logo-product">MCP Server</span>
  </header>`

/** Footer shared by the consent and error pages. */
const PAGE_FOOTER_HTML = `<footer class="footer">
    <a href="https://cloudflare.com/privacypolicy">Privacy</a> ·
    <a href="https://cloudflare.com/terms">Terms</a> ·
    <a href="https://developers.cloudflare.com">Docs</a>
  </footer>`

/**
 * The "Advanced" section: the scopes the selected template will request, as editable text. Editing
 * them replaces the template, so a user can request a short list: some proxies reject the long
 * upstream authorization URL that full access produces. Scopes outside the catalog block Continue,
 * because `approveConsent()` only accepts the server's `scopesSupported`.
 */
const ADVANCED_SCOPES_HTML = `<details class="advanced" id="advancedScopes">
      <summary>Advanced</summary>
      <div class="advanced-body">
        <label for="scopesBox" class="field-label">Edit base scopes</label>
        <p class="field-hint">Enter one scope ID per line (for example <code>billing:read</code>).</p>
        <textarea id="scopesBox" class="field-input" rows="6" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
        <div class="scopes-report" id="scopesReport" aria-live="polite"></div>
      </div>
    </details>`

const ADVANCED_SCOPES_CSS = `
    .advanced { border: 1px solid var(--kumo-hairline); border-radius: 8px; }
    /* Same type as the template card labels; greyed out until the scopes are edited. */
    .advanced > summary { padding: 0.625rem 0.75rem; color: var(--kumo-text-subtle); font-weight: 500; cursor: pointer; user-select: none; }
    .advanced.edited > summary { color: var(--kumo-text-default); }
    .advanced[open] > summary { border-bottom: 1px solid var(--kumo-hairline); }
    .advanced-body { display: flex; flex-direction: column; gap: 0.5rem; padding: 0.75rem; }
    .field-label { color: var(--kumo-text-subtle); font-size: 13px; font-weight: 500; }
    .field-hint { color: var(--kumo-text-subtle); font-size: 12px; }
    .field-hint code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11px; }
    .advanced.edited .field-label { color: var(--kumo-text-default); }
    .field-input {
      width: 100%;
      padding: 0.5rem 0.625rem;
      border: 0;
      border-radius: 8px;
      background: var(--kumo-base);
      box-shadow: 0 0 0 1px var(--kumo-line), var(--kumo-shadow-xs);
      color: var(--kumo-text-subtle);
      font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      resize: vertical;
    }
    .field-input.edited { color: var(--kumo-text-default); }
    .field-input:focus { outline: 2px solid var(--brand); outline-offset: 1px; }
    .scopes-report { display: flex; flex-direction: column; gap: 0.375rem; font-size: 12px; }
    .scopes-report:empty { display: none; }
    .scopes-report-summary { color: var(--kumo-text-subtle); font-size: 12px; }
    .badge-warning { background: var(--kumo-warning-tint); color: var(--kumo-text-warning); }
    .badge code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11px; opacity: 0.75; }
    .radio-cards.overridden .radio-card { opacity: 0.45; }
    .radio-cards.overridden .radio-card:hover { opacity: 0.7; }`

/**
 * Client logic for the Advanced section. Runs inside the page IIFE, so it can see `SCOPE_NAMES`,
 * `REQUIRED` and `escapeHtml`. A raw string, so the regex is written as the browser sees it.
 */
const ADVANCED_SCOPES_SCRIPT = String.raw`
      const scopesBoxEl = document.getElementById('scopesBox');
      const scopesReportEl = document.getElementById('scopesReport');
      const KNOWN = new Set(Object.keys(SCOPE_NAMES));
      const MAX_BADGES = 24;

      function parseScopes(text) {
        return Array.from(new Set(text.split(/[\s,]+/).filter(Boolean)));
      }

      function withoutRequired(scopes) {
        return scopes.filter(s => !REQUIRED.has(s));
      }

      function sameScopes(a, b) {
        const x = new Set(withoutRequired(a));
        const y = new Set(withoutRequired(b));
        return x.size === y.size && [...x].every(s => y.has(s));
      }

      function badge(scope) {
        if (KNOWN.has(scope)) return '<li class="badge" title="' + escapeHtml(scope) + '">' + escapeHtml(SCOPE_NAMES[scope]) + '</li>';
        return '<li class="badge badge-warning" title="Not a scope this server supports">' + escapeHtml(scope) + ' <code>unknown</code></li>';
      }

      // Readable permission names for the active scopes, showing unknown scopes first.
      function renderScopesReport(scopes) {
        const extra = withoutRequired(scopes);
        if (extra.length === 0) {
          scopesReportEl.innerHTML = activeTemplate === null && !scopesEdited
            ? ''
            : '<p class="scopes-report-summary">Sign-in permissions only (no extra permissions).</p>';
          return;
        }
        const unknown = extra.filter(s => !KNOWN.has(s));
        const known = extra.filter(s => KNOWN.has(s));
        const shownKnown = known.slice(0, Math.max(0, MAX_BADGES - unknown.length));
        const hiddenCount = known.length - shownKnown.length;
        const summary = extra.length === 1 ? '1 permission selected' : extra.length + ' permissions selected';
        let html = '<p class="scopes-report-summary">' + summary + '</p>';
        html += '<ul class="scope-badges">' + unknown.concat(shownKnown).map(badge).join('');
        if (hiddenCount > 0) html += '<li class="scope-badges-more">and ' + hiddenCount + ' more</li>';
        html += '</ul>';
        scopesReportEl.innerHTML = html;
      }

      function fillScopesBox(scopes) {
        scopesBoxEl.value = withoutRequired(scopes).join('\n');
      }

      scopesBoxEl.addEventListener('input', () => {
        // Typing the template's scopes back reselects it.
        scopesEdited = !sameScopes(parseScopes(scopesBoxEl.value), templateScopes(activeTemplate) || []);
        updateActiveTemplateUI();
        recompute();
      });
`

/** Template key for the scopes the client asked for when they match no template. */
const REQUESTED_TEMPLATE = '__requested__'

/** Most requested scope names listed before the rest are summarised as a count. */
const MAX_LISTED_SCOPES = 12

/** First-party cookie remembering the browser's last approved built-in template. */
export const CONSENT_TEMPLATE_COOKIE = 'cf_mcp_consent_template'
const CONSENT_TEMPLATE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60

/** Plain one-sentence descriptions shown under each built-in template label. */
// oxlint-disable-next-line quality/no-known-value-widening -- Looked up by template keys from scopeTemplates.
const TEMPLATE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  minimal: 'Sign in only, with apps requesting permissions as needed.',
  'read-only': 'View Cloudflare resources without making changes.',
  'full-access': 'View and change Cloudflare resources, excluding billing.'
}

/**
 * Find the template whose scopes, plus the required scopes, are exactly
 * `scopes`. The consent page preselects it; otherwise it offers the client's
 * own request as "Requested scopes".
 */
function matchingTemplate(
  templates: Readonly<Record<string, ScopeTemplate>>,
  scopes: ReadonlyArray<string>,
  requiredScopes: ReadonlyArray<string>
): string | undefined {
  const wanted = new Set([...scopes, ...requiredScopes])
  for (const [key, template] of Object.entries(templates)) {
    const offered = new Set([...template.scopes, ...requiredScopes])
    if (offered.size === wanted.size && [...offered].every((scope) => wanted.has(scope))) {
      return key
    }
  }
  return undefined
}

/** Read a valid remembered template key from the browser's first-party cookie, if present. */
export function readRememberedTemplate(
  request: Request,
  templates: Readonly<Record<string, ScopeTemplate>>
): string | undefined {
  const header = request.headers.get('Cookie')
  if (!header) {
    return undefined
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) {
      continue
    }
    if (part.slice(0, separator).trim() !== CONSENT_TEMPLATE_COOKIE) {
      continue
    }
    const value = part.slice(separator + 1).trim()
    return Object.hasOwn(templates, value) ? value : undefined
  }
  return undefined
}

/**
 * Build a `Set-Cookie` header remembering the user's chosen built-in template,
 * or `undefined` when the approved scopes are a custom list.
 */
export function rememberedTemplateCookie(
  request: Request,
  templates: Readonly<Record<string, ScopeTemplate>>,
  selectedScopes: ReadonlyArray<string>,
  requiredScopes: ReadonlyArray<string>
): string | undefined {
  const matched = matchingTemplate(templates, selectedScopes, requiredScopes)
  if (!matched) {
    return undefined
  }
  const isHttps = URL.canParse(request.url) && new URL(request.url).protocol === 'https:'
  return `${CONSENT_TEMPLATE_COOKIE}=${matched}; Path=/authorize; Max-Age=${CONSENT_TEMPLATE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`
}

/**
 * Renders an approval dialog for OAuth authorization with access templates.
 * Users choose individual scopes on Cloudflare's authorization screen.
 */
export function renderApprovalDialog(request: Request, options: ApprovalDialogOptions): Response {
  const {
    consent,
    handle,
    headers,
    scopeTemplates,
    scopeDefinitions,
    requiredScopes,
    initialScopes,
    preselectableScopes
  } = options

  const clientName = sanitizeHtml(displayClientName(consent.clientName))
  const redirectUrl = renderDisplayUrl(consent.redirectUri)
  if (!redirectUrl) {
    throw new OAuthError('invalid_request', 'Redirect URI must include a hostname')
  }
  const redirectHost = new URL(consent.redirectUri).host
  // Only a Client ID Metadata Document client's ID names a domain it controls; a registered
  // client's ID is opaque and its name is self-asserted.
  const clientIdUrl = consent.clientDomain
    ? renderDisplayUrl(consent.clientId, { requireHttps: true })
    : undefined
  const clientNotice = unverifiedClientNotice(clientIdUrl !== undefined)
  const isLocalRedirect = consent.redirectIsLoopback
  const requiredSet = new Set(requiredScopes)

  const templateDataJson = JSON.stringify(
    Object.fromEntries(Object.entries(scopeTemplates).map(([k, v]) => [k, v.scopes]))
  )

  const templateNamesJson = JSON.stringify(
    Object.fromEntries(Object.entries(scopeTemplates).map(([k, v]) => [k, v.name]))
  )

  const templateDescriptionsJson = JSON.stringify(
    Object.fromEntries(
      Object.entries(scopeTemplates)
        .filter(([k]) => Object.hasOwn(TEMPLATE_DESCRIPTIONS, k))
        .map(([k]) => [k, TEMPLATE_DESCRIPTIONS[k]])
    )
  )

  const requestedTemplate =
    matchingTemplate(scopeTemplates, initialScopes, requiredScopes) ?? REQUESTED_TEMPLATE
  const preselectable = preselectableScopes ? new Set(preselectableScopes) : undefined
  const isPreselectable = (scopes: ReadonlyArray<string>): boolean =>
    !preselectable || scopes.every((scope) => requiredSet.has(scope) || preselectable.has(scope))
  const clientRequestPreselectable = isPreselectable(initialScopes)
  // Only apply the browser's remembered choice when the client did not ask for specific scopes
  // beyond the required baseline. The remembered choice is held to the same READ_SCOPES ceiling so
  // an unverified client can never trigger a one-click write grant via a previous browser choice.
  const onlyRequiredRequested = initialScopes.every((scope) => requiredSet.has(scope))
  const rememberedTemplate =
    clientRequestPreselectable && onlyRequiredRequested
      ? readRememberedTemplate(request, scopeTemplates)
      : undefined
  const initialTemplate = rememberedTemplate ?? requestedTemplate
  const effectiveScopes = rememberedTemplate
    ? scopeTemplates[rememberedTemplate].scopes
    : initialScopes
  const preselect = clientRequestPreselectable && isPreselectable(effectiveScopes)
  const chooseAccessNotice = !clientRequestPreselectable
    ? CHOOSE_ACCESS_NOTICE
    : CHOOSE_REMEMBERED_WRITE_NOTICE
  const chooseAccessHtml = preselect
    ? ''
    : `<p class="choose-access" id="chooseAccess">${chooseAccessNotice}</p>`
  // List what the client asked for beyond the identity scopes every template
  // includes. A client that asked only for those sees them listed instead.
  const extraScopes = initialScopes.filter((scope) => !requiredSet.has(scope))
  const listedNames = (extraScopes.length > 0 ? extraScopes : initialScopes).map(
    (scope) => scopeDefinitions[scope]?.name ?? scope
  )
  const requestedScopesHtml =
    initialTemplate === REQUESTED_TEMPLATE
      ? `<div class="requested-scopes" id="requestedScopes">
            <p class="requested-scopes-label">This client asked for:</p>
            <ul class="scope-badges">${listedNames
              .slice(0, MAX_LISTED_SCOPES)
              .map((name) => `<li class="badge">${sanitizeHtml(name)}</li>`)
              .join('')}${
              listedNames.length > MAX_LISTED_SCOPES
                ? `<li class="scope-badges-more">and ${listedNames.length - MAX_LISTED_SCOPES} more</li>`
                : ''
            }</ul>
          </div>`
      : ''

  const htmlContent = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize application | Cloudflare</title>
  ${PAGE_FONT_LINKS}
  <style>${PAGE_CHROME_CSS}
    .card-header { padding: 1.5rem 2rem; border-bottom: 1px solid var(--kumo-line); text-align: center; }
    /* Kumo Text variant="heading" size="lg" */
    .card-title { font-size: 20px; font-weight: 600; line-height: 1.4; }
    .card-subtitle { margin-top: 0.25rem; color: var(--kumo-text-subtle); font-size: 13px; }
    .card-body { padding: 1.5rem 2rem; }

    /* Client identity */
    .client-identity { display: flex; flex-direction: column; align-items: flex-start; gap: 0.75rem; margin-bottom: 1.5rem; }
    .client-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.45rem 0.85rem;
      border-radius: 8px;
      background: var(--kumo-elevated);
      box-shadow: 0 0 0 1px var(--kumo-hairline);
      font-weight: 500;
      max-width: 100%;
      overflow: hidden;
    }
    .client-badge-icon {
      display: flex;
      flex-shrink: 0;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      border-radius: 4px;
      background: var(--brand);
    }
    .client-badge-icon svg { width: 12px; height: 12px; }
    .client-name { min-width: 0; overflow-wrap: anywhere; }
    .client-verification {
      padding: 0.15rem 0.55rem;
      border-radius: 9999px;
      background: var(--kumo-warning-tint);
      color: oklch(42% 0.11 57.5);
      font-size: 12px;
      font-weight: 600;
    }
    .client-notice { align-self: stretch; color: var(--kumo-text-subtle); font-size: 13px; }
    .client-detail-host { min-width: 0; overflow-wrap: anywhere; text-align: right; font-weight: 600; }
    .client-details {
      align-self: stretch;
      overflow: hidden;
      border-radius: 8px;
      background: var(--kumo-elevated);
      box-shadow: 0 0 0 1px var(--kumo-hairline);
      font-size: 13px;
    }
    .client-detail { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; padding: 0.55rem 0.85rem; }
    .client-detail + .client-detail { border-top: 1px solid var(--kumo-hairline); }
    .client-detail-label { flex-shrink: 0; color: var(--kumo-text-subtle); }
    .client-detail-url { min-width: 0; overflow-wrap: anywhere; text-align: right; }
    .url-dim { color: var(--kumo-text-subtle); }
    /* Kumo Banner variant="alert": bg-kumo-warning-tint text-kumo-warning */
    .banner-alert {
      align-self: stretch;
      display: flex;
      align-items: flex-start;
      gap: 0.75rem;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      background: var(--kumo-warning-tint);
      color: var(--kumo-text-warning);
    }
    /* Kumo Banner variant="default": bg-kumo-info-tint text-kumo-info */
    .banner-info {
      display: flex;
      align-items: flex-start;
      gap: 0.75rem;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      background: var(--kumo-info-tint);
      color: var(--kumo-text-info);
    }
    .banner-icon { display: flex; flex-shrink: 0; align-items: center; height: 1.375em; fill: var(--kumo-warning); }
    .banner-info .banner-icon { fill: var(--kumo-info); }
    .banner-icon svg { width: 1em; height: 1em; }
    .banner-text { padding-top: 1px; font-size: 13px; line-height: 1.375; }

    /* Kumo Radio.Group appearance="card" orientation="horizontal" */
    .radio-group { display: flex; flex-direction: column; gap: 1rem; margin-bottom: 1.5rem; }
    .radio-legend { font-weight: 500; }
    .radio-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.75rem; }
    .radio-card {
      position: relative;
      display: flex;
      align-items: stretch;
      border: 1px solid var(--kumo-hairline);
      border-radius: 8px;
      background: var(--kumo-base);
    }
    .radio-card:hover, .radio-card:has(.radio-input:checked) { background: var(--kumo-tint); }
    .radio-card:has(.radio-input:checked) { border-color: var(--kumo-interact); }
    .radio-card-main {
      display: flex;
      flex: 1;
      align-items: flex-start;
      gap: 0.75rem;
      min-width: 0;
      padding: 0.625rem 0.75rem;
      cursor: pointer;
    }
    .radio-card-text { display: flex; flex: 1; flex-direction: column; gap: 0.25rem; min-width: 0; }
    .radio-card-label { font-weight: 500; overflow-wrap: anywhere; }
    .radio-card-desc { color: var(--kumo-text-subtle); font-size: 12px; line-height: 1.4; }
    /* Sits on the card's top-right corner so the radio stays where it is on every card */
    .radio-card-remove {
      position: absolute;
      top: -8px;
      right: -8px;
      display: grid;
      place-content: center;
      width: 20px;
      height: 20px;
      border: 0;
      border-radius: 50%;
      background: var(--kumo-base);
      box-shadow: 0 0 0 1px var(--kumo-line), var(--kumo-shadow-xs);
      color: var(--kumo-text-subtle);
      cursor: pointer;
    }
    .radio-card-remove::after { content: ''; position: absolute; inset: -6px; }
    .radio-card-remove:hover { background: var(--kumo-tint); color: var(--kumo-text-default); }
    .radio-card-remove:focus-visible { outline: 2px solid var(--brand); outline-offset: 1px; }
    .radio-card-remove svg { width: 10px; height: 10px; fill: currentColor; }
    .radio-input {
      appearance: none;
      display: grid;
      place-content: center;
      flex-shrink: 0;
      width: 16px;
      height: 16px;
      margin-top: 2px;
      border-radius: 50%;
      background: var(--kumo-base);
      box-shadow: 0 0 0 2px var(--kumo-line);
      cursor: pointer;
    }
    .radio-card:hover .radio-input { box-shadow: 0 0 0 2px var(--kumo-hairline); }
    .radio-input:checked { background: var(--kumo-contrast); }
    .radio-input:checked::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--kumo-base); }
    .radio-input:focus-visible { outline: 2px solid var(--brand); outline-offset: 3px; }
    .requested-scopes { display: flex; flex-direction: column; gap: 0.5rem; }
    .choose-access { margin: 0; color: var(--kumo-text-warning); font-size: 13px; font-weight: 500; }
    .requested-scopes[hidden] { display: none; }
    .requested-scopes-label { color: var(--kumo-text-subtle); font-size: 13px; }
    .scope-badges { display: flex; flex-wrap: wrap; gap: 0.375rem; list-style: none; }
    /* Kumo Badge variant="secondary": bg-kumo-fill text-kumo-badge-neutral-subtle */
    .badge {
      padding: 0.125rem 0.5rem;
      border-radius: 9999px;
      background: var(--kumo-fill);
      color: var(--kumo-text-badge);
      font-size: 12px;
      font-weight: 500;
      line-height: 1.333;
    }
    .scope-badges-more { align-self: center; color: var(--kumo-text-subtle); font-size: 12px; }
${ADVANCED_SCOPES_CSS}

    /* Actions */
    .actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 0.5rem;
      padding-top: 1rem;
      border-top: 1px solid var(--kumo-line);
    }
    .actions .button-primary { min-width: 200px; }

    @media (max-width: 600px) {
      .main { padding: 1rem; }
      .card-body { padding: 1.25rem; }
      .radio-cards { grid-template-columns: 1fr; }
      .actions .button { flex: 1 1 100%; }
      .actions .button-primary { order: -1; }
    }
  </style>
</head>
<body>
  ${PAGE_HEADER_HTML}

  <main class="main">
    <div class="card">
      <div class="card-header">
        <h1 class="card-title">Authorize application</h1>
        <p class="card-subtitle">Grant access to Cloudflare API</p>
      </div>

      <div class="card-body">
        <div class="client-identity" role="group" aria-labelledby="clientVerification clientName" aria-describedby="clientNotice">
          <span class="client-verification" id="clientVerification">${UNVERIFIED_CLIENT_LABEL}</span>
          <div class="client-badge">
            <span class="client-badge-icon">
              <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5">
                <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
              </svg>
            </span>
            <span class="client-name" id="clientName">${clientName}</span>
          </div>
          <p class="client-notice" id="clientNotice">${clientNotice}</p>
          <div class="client-details" aria-label="OAuth client identity and redirect destination">
            ${
              clientIdUrl
                ? `<div class="client-detail">
              <span class="client-detail-label">Client ID</span>
              ${clientIdUrl}
            </div>`
                : ''
            }
            <div class="client-detail">
              <span class="client-detail-label">Redirect destination</span>
              <span class="client-detail-host">${sanitizeHtml(redirectHost)}</span>
            </div>
            <div class="client-detail">
              <span class="client-detail-label">Redirect URI</span>
              ${redirectUrl}
            </div>
          </div>
          ${
            isLocalRedirect
              ? `<div class="banner-alert" role="alert">
            <span class="banner-icon" aria-hidden="true"><svg viewBox="0 0 256 256"><path d="M236.8,188.09,149.35,36.22h0a24.76,24.76,0,0,0-42.7,0L19.2,188.09a23.51,23.51,0,0,0,0,23.72A24.35,24.35,0,0,0,40.55,224h174.9a24.35,24.35,0,0,0,21.33-12.19A23.51,23.51,0,0,0,236.8,188.09ZM120,104a8,8,0,0,1,16,0v40a8,8,0,0,1-16,0Zm8,88a12,12,0,1,1,12-12A12,12,0,0,1,128,192Z"/></svg></span>
            <p class="banner-text">Local redirect: this client will receive the authorization code on this device. Only continue if you trust the application that opened this page.</p>
          </div>`
              : ''
          }
        </div>

        <div class="radio-group" role="radiogroup" aria-labelledby="templateLegend" aria-describedby="templateHelp">
          <div class="radio-legend" id="templateLegend">Base scopes</div>
          ${chooseAccessHtml}
          <div class="radio-cards" id="templates"></div>
          ${requestedScopesHtml}
          ${ADVANCED_SCOPES_HTML}
          <div class="banner-info" id="templateHelp">
            <span class="banner-icon" aria-hidden="true"><svg viewBox="0 0 256 256"><path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm-4,48a12,12,0,1,1-12,12A12,12,0,0,1,124,72Zm12,112a16,16,0,0,1-16-16V128a8,8,0,0,1,0-16,16,16,0,0,1,16,16v40a8,8,0,0,1,0,16Z"/></svg></span>
            <p class="banner-text">You can narrow scopes further, later in the authorization flow. Clients that support stepup auth can request more scopes when calling tools. Full access excludes billing permissions; add them in Advanced or approve them when requested.</p>
          </div>
        </div>

        <form method="post" action="${new URL(request.url).pathname}" id="authForm">
          <input type="hidden" name="handle" value="${sanitizeHtml(handle)}">
          <div id="hiddenScopes"></div>

          <div class="actions">
            <button type="submit" name="decision" value="deny" formnovalidate class="button button-secondary"><span class="button-label">Cancel</span></button>
            <button type="submit" name="decision" value="approve" class="button button-primary" id="continueBtn"><span class="button-label">Continue</span></button>
          </div>
        </form>
      </div>
    </div>
  </main>

  ${PAGE_FOOTER_HTML}

  <script>
    (function() {
      const TEMPLATES = ${templateDataJson};
      const TEMPLATE_NAMES = ${templateNamesJson};
      const TEMPLATE_DESCRIPTIONS = ${templateDescriptionsJson};
      const INITIAL_SCOPES = ${JSON.stringify(initialScopes)};
      const REQUIRED = new Set(${JSON.stringify(Array.from(requiredSet))});
      // The scopes the client asked for. They are the most the user can grant;
      // Cloudflare's authorization screen can only narrow them.
      const REQUESTED = ${JSON.stringify(REQUESTED_TEMPLATE)};
      // The server preselects the matching template, or REQUESTED when the
      // client's scopes match none. Only then is "Requested scopes" offered.
      const INITIAL_TEMPLATE = ${JSON.stringify(initialTemplate)};
      // False when the client asked for more than it may select for the user: the page then
      // opens with nothing chosen, and Continue waits for the user to pick.
      const PRESELECT = ${JSON.stringify(preselect)};
      const SCOPE_NAMES = ${JSON.stringify(Object.fromEntries(Object.entries(scopeDefinitions).map(([k, v]) => [k, v.name]))).replaceAll('<', String.raw`\u003c`)};

      const selected = new Set();
      let activeTemplate = null;
      // The user edited the Advanced scopes, so they replace the active template.
      let scopesEdited = false;

      const templatesEl = document.getElementById('templates');
      const hiddenScopesEl = document.getElementById('hiddenScopes');
      const continueBtn = document.getElementById('continueBtn');
      const requestedScopesEl = document.getElementById('requestedScopes');

      // Templates people saved in this browser with the old scope picker. They
      // can still be picked or removed, but new ones can't be created. Scopes
      // that have left the catalog are dropped by the server.
      const SAVED_KEY = 'cf-mcp-consent:user-templates:v1';
      const SAVED_PREFIX = 'saved:';
      const REMOVE_ICON = '<svg viewBox="0 0 256 256" aria-hidden="true"><path d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z"/></svg>';

      function loadSavedTemplates() {
        try {
          const parsed = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]');
          if (!Array.isArray(parsed)) return [];
          return parsed
            .filter(t => t && typeof t.name === 'string' && Array.isArray(t.scopes))
            .map(t => ({ name: t.name.slice(0, 40), scopes: t.scopes.filter(s => typeof s === 'string') }));
        } catch { return []; }
      }

      function removeSavedTemplate(name) {
        try {
          const kept = loadSavedTemplates().filter(t => t.name !== name);
          localStorage.setItem(SAVED_KEY, JSON.stringify(kept));
        } catch {}
      }

      function escapeHtml(s) {
        return String(s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#039;');
      }

      function renderTemplates() {
        const entries = Object.entries(TEMPLATE_NAMES).map(([key, name]) => ({
          key,
          name,
          description: TEMPLATE_DESCRIPTIONS[key] || '',
          saved: false
        }));
        for (const t of loadSavedTemplates()) {
          entries.push({ key: SAVED_PREFIX + t.name, name: t.name, description: '', saved: true });
        }
        if (INITIAL_TEMPLATE === REQUESTED) {
          entries.push({
            key: REQUESTED,
            name: 'Requested scopes',
            description: 'Only the permissions this app asked for.',
            saved: false
          });
        }

        templatesEl.innerHTML = entries.map(e => \`
          <div class="radio-card">
            <label class="radio-card-main">
              <span class="radio-card-text">
                <span class="radio-card-label">\${escapeHtml(e.name)}</span>
                \${e.description ? '<span class="radio-card-desc">' + escapeHtml(e.description) + '</span>' : ''}
              </span>
              <input type="radio" class="radio-input" name="template" value="\${escapeHtml(e.key)}">
            </label>
            \${e.saved ? '<button type="button" class="radio-card-remove" data-name="' + escapeHtml(e.name) + '" aria-label="Remove saved template ' + escapeHtml(e.name) + '">' + REMOVE_ICON + '</button>' : ''}
          </div>
        \`).join('');

        templatesEl.querySelectorAll('.radio-input').forEach(input => {
          input.addEventListener('change', () => applyTemplate(input.value));
        });
        templatesEl.querySelectorAll('.radio-card-remove').forEach(button => {
          button.addEventListener('click', () => {
            const key = SAVED_PREFIX + button.dataset.name;
            removeSavedTemplate(button.dataset.name);
            renderTemplates();
            if (activeTemplate === key) resetSelection();
            else updateActiveTemplateUI();
          });
        });
      }

      function templateScopes(key) {
        if (!key) return null;
        if (key === REQUESTED) return INITIAL_SCOPES;
        if (key.startsWith(SAVED_PREFIX)) {
          const saved = loadSavedTemplates().find(t => SAVED_PREFIX + t.name === key);
          return saved ? saved.scopes : null;
        }
        return TEMPLATES[key] || null;
      }

      function applyTemplate(key) {
        const scopes = templateScopes(key);
        if (!scopes) return;
        activeTemplate = key;
        scopesEdited = false;
        fillScopesBox(scopes);
        updateActiveTemplateUI();
        recompute();
      }

      // The active template's scopes, or the edited Advanced scopes in their place.
      function recompute() {
        const base = scopesEdited ? parseScopes(scopesBoxEl.value) : templateScopes(activeTemplate) || [];
        selected.clear();
        for (const s of base) selected.add(s);
        for (const r of REQUIRED) selected.add(r);
        renderHiddenInputs();
        renderScopesReport(base);
      }
${ADVANCED_SCOPES_SCRIPT}
      function updateActiveTemplateUI() {
        // Edited scopes deselect the template; picking a card again restores it.
        templatesEl.querySelectorAll('.radio-input').forEach(input => {
          input.checked = !scopesEdited && input.value === activeTemplate;
        });
        templatesEl.classList.toggle('overridden', scopesEdited);
        scopesBoxEl.classList.toggle('edited', scopesEdited);
        document.getElementById('advancedScopes').classList.toggle('edited', scopesEdited);
        // With nothing chosen yet, the list shows what the client asked for while the user decides.
        if (requestedScopesEl)
          requestedScopesEl.hidden = scopesEdited || (activeTemplate !== null && activeTemplate !== REQUESTED);
      }

      function renderHiddenInputs() {
        hiddenScopesEl.innerHTML = '';
        for (const s of selected) {
          const input = document.createElement('input');
          input.type = 'hidden';
          input.name = 'scopes';
          input.value = s;
          hiddenScopesEl.appendChild(input);
        }
        // Emptying the box would request only the identity scopes, and the server
        // would reject a scope outside the catalog.
        const edited = withoutRequired([...selected]);
        continueBtn.disabled =
          selected.size === 0 ||
          (!scopesEdited && activeTemplate === null) ||
          (scopesEdited && (edited.length === 0 || edited.some(s => !KNOWN.has(s))));
      }

      // The opening state: the client's request, or nothing chosen when it may not be preselected.
      function resetSelection() {
        if (PRESELECT) return applyTemplate(INITIAL_TEMPLATE);
        activeTemplate = null;
        scopesEdited = false;
        // Nothing is chosen, so the Advanced box must not keep a previous template's scopes.
        fillScopesBox([]);
        updateActiveTemplateUI();
        recompute();
      }

      renderTemplates();
      resetSelection();
    })();
  </script>
</body>
</html>
`

  // beginConsent() headers: the browser binding cookie, frame-ancestors 'none', X-Frame-Options DENY
  headers.set('Content-Type', 'text/html; charset=utf-8')
  return new Response(htmlContent, { headers })
}

/**
 * Result of parsing the approval form submission. The authorization request itself is not in the
 * form: workers-oauth-provider keeps it server-side under `handle`.
 */
export interface ParsedApprovalResult {
  handle: string
  decision: 'approve' | 'deny'
  selectedScopes?: Array<string>
}

/**
 * Parses the form submission from the approval dialog. CSRF protection and single use are
 * enforced by `approveConsent()` / `denyConsent()`, which bind `handle` to this browser.
 */
export async function parseRedirectApproval(request: Request): Promise<ParsedApprovalResult> {
  if (request.method !== 'POST') {
    throw new OAuthError('invalid_request', 'Invalid request method', 405)
  }

  const formData = await request.formData()
  const handle = formData.get('handle')
  if (!handle || typeof handle !== 'string') {
    throw new OAuthError('invalid_request', 'Missing consent handle')
  }

  // Scopes from the chosen template, sent as hidden form fields
  const selectedScopes = formData.getAll('scopes').filter((s): s is string => typeof s === 'string')

  return {
    handle,
    decision: formData.get('decision') === 'deny' ? 'deny' : 'approve',
    selectedScopes: selectedScopes.length > 0 ? selectedScopes : undefined
  }
}

/**
 * Renders a styled error page matching Cloudflare's design system
 */
export function renderErrorPage(
  title: string,
  message: string,
  details?: string,
  status = 400
): Response {
  const htmlContent = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${sanitizeHtml(title)} | Cloudflare</title>
  ${PAGE_FONT_LINKS}
  <style>${PAGE_CHROME_CSS}
    .main { align-items: center; }
    .card { max-width: 440px; padding: 2.5rem 2rem; text-align: center; }
    .error-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 56px;
      height: 56px;
      margin: 0 auto 1.5rem;
      border-radius: 50%;
      background: var(--kumo-danger-tint);
    }
    .error-icon svg { width: 28px; height: 28px; color: var(--kumo-danger); }
    .card-title { margin-bottom: 0.5rem; font-size: 20px; font-weight: 600; line-height: 1.4; }
    .card-message { margin-bottom: 1.5rem; color: var(--kumo-text-subtle); }
    .error-details {
      margin-bottom: 1.5rem;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      background: var(--kumo-elevated);
      box-shadow: 0 0 0 1px var(--kumo-hairline);
      color: var(--kumo-text-subtle);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      text-align: left;
      word-break: break-word;
    }
  </style>
</head>
<body>
  ${PAGE_HEADER_HTML}
  <main class="main">
    <div class="card">
      <div class="error-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <line x1="15" y1="9" x2="9" y2="15"/>
          <line x1="9" y1="9" x2="15" y2="15"/>
        </svg>
      </div>
      <h1 class="card-title">${sanitizeHtml(title)}</h1>
      <p class="card-message">${sanitizeHtml(message)}</p>
      ${details ? `<div class="error-details">${sanitizeHtml(details)}</div>` : ''}
      <a href="javascript:window.close()" class="button button-primary" onclick="window.close(); return false;"><span class="button-label">Close window</span></a>
    </div>
  </main>
  ${PAGE_FOOTER_HTML}
</body>
</html>
`

  return new Response(htmlContent, {
    status,
    headers: {
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Content-Type': 'text/html; charset=utf-8',
      'X-Frame-Options': 'DENY'
    }
  })
}
