export const MCP_DOCS_URL =
  'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/'

function acceptsHtmlDocument(acceptHeader: string | null): boolean {
  if (!acceptHeader) {
    return false
  }
  const mediaTypes = new Set(
    acceptHeader.split(',').map((part) => part.split(';', 1)[0]?.trim().toLowerCase() ?? '')
  )
  return (
    mediaTypes.has('text/html') &&
    !mediaTypes.has('application/json') &&
    !mediaTypes.has('text/event-stream')
  )
}

export function isBrowserDocumentNavigation(request: Request): boolean {
  if (
    request.method !== 'GET' ||
    request.headers.has('Authorization') ||
    request.headers.has('MCP-Protocol-Version')
  ) {
    return false
  }
  const fetchMode = request.headers.get('Sec-Fetch-Mode')?.trim().toLowerCase()
  const fetchDest = request.headers.get('Sec-Fetch-Dest')?.trim().toLowerCase()
  if (fetchMode !== 'navigate' || fetchDest !== 'document') {
    return false
  }
  return acceptsHtmlDocument(request.headers.get('Accept'))
}

export function mcpDocsRedirectResponse(options?: { varyByNavigationHeaders?: boolean }): Response {
  const headers = new Headers({
    Location: MCP_DOCS_URL,
    'Cache-Control': 'no-store'
  })
  if (options?.varyByNavigationHeaders) {
    headers.set('Vary', 'Accept, Sec-Fetch-Mode, Sec-Fetch-Dest')
  }
  return new Response(null, { status: 302, headers })
}
