import type { WebhookEgress } from '../runtime.js'
import { validateAndCanonicalizeWebhookUrl } from '../webhook/index.js'

export interface WorkersPublicEgressOptions {
  readonly strictlyPublicFetch: boolean
  readonly userAgent?: string
  readonly fetch?: typeof globalThis.fetch
}

function rejectedRedirectResponse(): Response {
  const res = new Response(null, { status: 400 })
  Object.defineProperty(res, 'redirected', { value: true, configurable: true })
  return res
}

export function workersPublicEgress(options: WorkersPublicEgressOptions): WebhookEgress {
  if (options.strictlyPublicFetch !== true) {
    throw new Error(
      'workersPublicEgress fails closed unless strictlyPublicFetch: true is explicitly set ' +
        '(confirming the Worker enables the global_fetch_strictly_public compatibility flag).'
    )
  }

  if (options.userAgent !== undefined) {
    if (
      typeof options.userAgent !== 'string' ||
      options.userAgent.trim().length === 0 ||
      /[\r\n]/.test(options.userAgent)
    ) {
      throw new RangeError('workersPublicEgress userAgent must be a non-empty single-line string')
    }
  }

  const { userAgent } = options
  const underlyingFetch =
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init))

  return {
    async fetch(request) {
      const validation = validateAndCanonicalizeWebhookUrl(request.url)
      if (!validation.ok) {
        throw new TypeError(`Blocked webhook egress request: ${validation.message}`)
      }
      let safeRequest: Request
      if (userAgent !== undefined) {
        const headers = new Headers(request.headers)
        headers.set('User-Agent', userAgent)
        safeRequest = new Request(request, { headers, redirect: 'manual' })
      } else {
        safeRequest =
          request.redirect === 'manual' ? request : new Request(request, { redirect: 'manual' })
      }
      const response = await underlyingFetch(safeRequest)
      if (response.redirected) {
        await response.body?.cancel().catch(() => {})
        return rejectedRedirectResponse()
      }
      return response
    }
  }
}
