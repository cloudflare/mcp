import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { server } from '../setup/msw'
import { mockIdentityProbe } from './cloudflare-api'
import { clearKv } from './kv'
import { MCP_URL, modernMcpRequest, parseMcpResult, type McpToolResult } from './mcp'
import { connectWithOAuth } from './oauth'

/**
 * Drive one tool through the real worker, with outbound HTTP served from a
 * fixture. `scripts/drive.ts` calls this from the CLI, and
 * `tests/golden.test.ts` replays every `tests/golden/*.json` with it.
 */

/** A response MSW serves. Matched on method and full URL; the first match wins, and can match again. */
export interface DriveHttp {
  method: string
  url: string
  status?: number
  body: unknown
}

/** An outbound request the worker made while the tool ran. */
export interface DriveRequest {
  method: string
  url: string
  body?: unknown
  /** False when no fixture response matched, so the request failed as a network error. */
  handled: boolean
}

export interface DriveOutput {
  /** The JSON-RPC `result`, or `{ error }` when the call failed at the protocol level. */
  result: unknown
  requests: DriveRequest[]
}

export interface DriveFixture {
  tool: string
  arguments: Record<string, unknown>
  /** `codemode` (default) is `/mcp`; `endpoint` is `/mcp?codemode=false`. */
  mode?: 'codemode' | 'endpoint'
  /** Connect with OAuth instead of a direct API token. */
  oauth?: {
    scopes?: string[]
    redirectUri?: string
    clientName?: string
    scopeChallenge?: 'http' | 'tool'
  }
  http?: DriveHttp[]
  /** The recorded output. `drive.ts check` fails when the tool's output differs. */
  expected?: DriveOutput
}

/** The account the identity probe returns for every driven call. */
export const DRIVE_ACCOUNT = { id: '023e105f4ecef8ad9ca31a8372d0c353', name: 'Drive Account' }

const IDENTITY_PATHS = new Set(['/client/v4/user', '/client/v4/accounts'])

function urlOf(mode: DriveFixture['mode'], scopeChallenge?: 'http' | 'tool'): string {
  const url = new URL(MCP_URL)
  if (mode === 'endpoint') url.searchParams.set('codemode', 'false')
  if (scopeChallenge) url.searchParams.set('scopeChallenge', scopeChallenge)
  return url.toString()
}

async function bodyOf(request: Request): Promise<unknown> {
  const text = await request.text()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** The server's name and icons ride on every result; they are not the tool's output. */
function withoutServerInfo(result: McpToolResult['result']): unknown {
  if (!result) return result
  const { _meta, ...rest } = result
  const { 'io.modelcontextprotocol/serverInfo': _serverInfo, ...meta } = _meta ?? {}
  return Object.keys(meta).length > 0 ? { ...rest, _meta: meta } : rest
}

/**
 * Call `fixture.tool` once and return what it answered and what it fetched.
 * Use a distinct `token` per recording so cached credentials can't leak between calls.
 */
export async function drive(fixture: DriveFixture, token = 'cfat_drive'): Promise<DriveOutput> {
  let effectiveToken = token
  if (fixture.oauth) {
    effectiveToken = await connectWithOAuth(
      fixture.oauth.scopes ?? ['user:read', 'account:read'],
      DRIVE_ACCOUNT,
      undefined,
      fixture.oauth.redirectUri
    )
  } else {
    mockIdentityProbe({ accounts: [DRIVE_ACCOUNT] })
  }

  // Keyed by MSW's request id, in the order the worker sent them.
  const requests = new Map<string, DriveRequest>()
  const bodies: Promise<void>[] = []
  const onStart = ({ request, requestId }: { request: Request; requestId: string }) => {
    // The identity probe is the same for every call, so it stays out of the log.
    if (IDENTITY_PATHS.has(new URL(request.url).pathname)) return
    const entry: DriveRequest = { method: request.method, url: request.url, handled: false }
    requests.set(requestId, entry)
    bodies.push(
      bodyOf(request.clone()).then((body) => {
        if (body !== undefined) entry.body = body
      })
    )
  }
  server.events.on('request:start', onStart)

  const responses = fixture.http ?? []
  server.use(
    http.all('*', ({ request, requestId }) => {
      if (IDENTITY_PATHS.has(new URL(request.url).pathname)) return undefined
      const hit = responses.find((r) => r.method === request.method && r.url === request.url)
      // A miss fails like a dropped connection. Falling through to MSW's
      // onUnhandledRequest is not enough: while building this, an unmatched
      // request came back from the real API (HTTP 400, error code 9106).
      if (!hit) return HttpResponse.error()
      const entry = requests.get(requestId)
      if (entry) entry.handled = true
      return HttpResponse.json(hit.body as never, { status: hit.status ?? 200 })
    })
  )

  try {
    const res = await exports.default.fetch(
      modernMcpRequest(
        effectiveToken,
        'tools/call',
        { name: fixture.tool, arguments: fixture.arguments },
        {
          url: urlOf(fixture.mode, fixture.oauth?.scopeChallenge),
          ...(fixture.oauth?.clientName && { clientInfo: { name: fixture.oauth.clientName } })
        }
      )
    )
    const parsed = await parseMcpResult(res)
    await Promise.all(bodies)
    return {
      result: parsed.error ? { error: parsed.error } : withoutServerInfo(parsed.result),
      requests: [...requests.values()]
    }
  } finally {
    server.events.removeListener('request:start', onStart)
    await clearKv(env.OAUTH_KV)
  }
}

/** The tools the worker lists in each mode, for `drive.ts list`. */
export async function listTools(token = 'cfat_drive'): Promise<Record<string, string[]>> {
  mockIdentityProbe({ accounts: [DRIVE_ACCOUNT] })
  const out: Record<string, string[]> = {}
  try {
    for (const mode of ['codemode', 'endpoint'] as const) {
      const res = await exports.default.fetch(
        modernMcpRequest(token, 'tools/list', {}, { url: urlOf(mode) })
      )
      out[mode] = ((await parseMcpResult(res)).result?.tools ?? []).map((tool) => tool.name)
    }
    return out
  } finally {
    await clearKv(env.OAUTH_KV)
  }
}
