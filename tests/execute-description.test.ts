import { env } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { API_BASE, cfAccountsSuccess } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { callTool } from './helpers/mcp'
import { server } from './setup/msw'

const API_TOKEN = 'cfat_test-api-token-execute-description'
const ACCOUNT_ID = '00000000000000000000000000000001'

afterEach(() => clearKv(env.OAUTH_KV))

/** The `execute` description as `tools/list` sends it in Code Mode. */
async function executeDescription(): Promise<string> {
  server.use(
    http.get(`${API_BASE}/accounts`, () =>
      HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Description Test Account' }]))
    )
  )
  const listed = (await callTool(API_TOKEN, '', null, { method: 'tools/list' })) as unknown as {
    result?: { tools?: { name: string; description?: string }[] }
  }
  return listed.result?.tools?.find((tool) => tool.name === 'execute')?.description ?? ''
}

// ChatGPT's safety classifier flagged read-only execute calls as a "Suspicious Instruction"
// because the description prescribed endpoint discovery, code structure, authorization handling
// and confirmation behaviour. The description states facts instead; these pin that every fact
// agents rely on is still there, and that it no longer addresses the model.
describe('execute description', () => {
  let description = ''
  beforeAll(async () => {
    description = await executeDescription()
  })

  it.each([
    ['what it does', 'read, create, update or delete resources'],
    ['where endpoints come from', "Endpoints and their parameters come from the 'search' tool"],
    ['the call it makes', 'cloudflare.request()'],
    ['the code shape', 'The code is an async arrow function, and its return value is the result.'],
    ['the request types', 'interface CloudflareRequestOptions'],
    ['how accountId resolves', 'accountId is the account_id tool argument when given'],
    [
      'when account_id is needed',
      'account_id selects the account when the session has access to more than one'
    ],
    ['how to list accounts', 'GET /accounts lists the available accounts, paginated'],
    ['how to find an account by name', 'GET /accounts?name=<exact account name>'],
    [
      'the subscription call',
      'POST /accounts/{account_id}/subscriptions with body { rate_plan: { id } }'
    ],
    ['the R2 rate plan', 'r2_paid (R2 Storage)'],
    ['the Zero Trust rate plan', 'teams_free (Zero Trust)'],
    ['that charged plans are refused', "Plans with a base charge can't be created this way."],
    ['what a failed request throws', "the method, path, HTTP status and Cloudflare's errors"],
    ['what a refusal adds', 'it also names the permission the endpoint needs'],
    ['rate limit pacing', 'Requests are paced near a rate limit.'],
    ['held requests after a 429', 'requests under the same limit throw without being sent'],
    [
      'where the upload JWT comes from',
      "the Pages project's GET upload-token or the Worker's POST assets-upload-session"
    ],
    ['the Pages asset POSTs', 'check-missing, upload, upsert-hashes'],
    [
      'the Workers assets upload',
      'assets/upload POST (multipart FormData with query: { base64: true })'
    ],
    ['the upload JWT header', 'headers: { Authorization: "Bearer <upload JWT>" }'],
    ['what uses the session', "Deployments and Worker versions use the session's authorization"],
    ['where the completion JWT goes', 'version metadata at assets.jwt'],
    ['the Worker upload example', 'path: `/accounts/${accountId}/workers/scripts/my-worker`'],
    ['the request size limit', 'The whole tools/call request is limited to 4 MiB as sent'],
    ['what the limit counts', 'the code and arguments together, after JSON escaping'],
    [
      'when larger content can be split',
      'only where the API accepts it in parts, such as static assets uploaded in batches'
    ]
  ])('keeps %s', (_fact, text) => {
    expect(description).toContain(text)
  })

  it.each([
    /\bmust\b/i,
    /\bfirst use\b/i,
    /\bdo not\b|\bdon't\b/i,
    /\bstop\b/i,
    /\bconfirm/i,
    /\breconnect/i,
    /\bscope challenge\b/i,
    /\bCall GET\b/
  ])('does not address the model: %s', (pattern) => {
    expect(description).not.toMatch(pattern)
  })
})
