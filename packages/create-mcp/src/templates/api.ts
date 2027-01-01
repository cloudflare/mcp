import { lines } from './text.js'

/** `src/api.ts`: how every tool calls the product's API. */
export function renderApi(): string {
  return lines(
    '/** How long an API request may take, with its response body. */',
    'const TIMEOUT_MS = 30_000',
    '',
    '/**',
    ' * Calls the API. A request that takes too long fails, so the model gets an error',
    ' * instead of waiting. Each request is logged without its query, headers and',
    ' * body, which can hold credentials and user data.',
    ' */',
    'export const callApi: typeof fetch = async (input, init) => {',
    '  const request = new Request(input, init)',
    '  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])',
    '  const { method, url } = request',
    '  const start = Date.now()',
    "  let status: number | 'failed' = 'failed'",
    '  try {',
    '    const response = await fetch(request, { signal })',
    '    status = response.status',
    '    return response',
    '  } finally {',
    '    const { pathname } = new URL(url)',
    "    console.log({ message: 'API request', method, pathname, status, ms: Date.now() - start })",
    '  }',
    '}'
  )
}
