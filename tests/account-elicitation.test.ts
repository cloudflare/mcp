import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mintCarriedAnswers } from '../src/ask-user'
import { subscriptionFromBody } from '../src/policy-guards'
import { API_BASE, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import {
  MCP_URL,
  mcpToolCallRequest,
  modernMcpRequest,
  parseMcpResult,
  toolText
} from './helpers/mcp'
import { server } from './setup/msw'

const FIRST = '00000000000000000000000000000001'
const SECOND = '00000000000000000000000000000002'
const USER_TOKEN = 'multi-account-user-token-elicitation'
const CAN_ASK = { elicitation: {} }
const SUBSCRIPTION = { rate_plan: { id: 'teams_free' }, frequency: 'monthly' }

afterEach(async () => {
  vi.restoreAllMocks()
  await clearKv(env.OAUTH_KV)
})

function mockMultiAccountUser(): void {
  mockIdentityProbe({
    user: { id: 'u1', email: 'u@example.com' },
    accounts: [
      { id: FIRST, name: 'Acc One' },
      { id: SECOND, name: 'Acc Two' }
    ]
  })
}

function mockApi(readSuffix: string): {
  reads: string[]
  writes: string[]
  subscriptions: string[]
} {
  const received = { reads: [] as string[], writes: [] as string[], subscriptions: [] as string[] }
  server.use(
    http.get(`${API_BASE}/accounts/:id/${readSuffix}`, ({ params }) => {
      received.reads.push(String(params.id))
      return HttpResponse.json(cfSuccess([{ id: 'thing-1' }]))
    }),
    http.post(`${API_BASE}/accounts/:id/storage/kv/namespaces`, ({ params }) => {
      received.writes.push(String(params.id))
      return HttpResponse.json(cfSuccess({ id: 'ns_1' }))
    }),
    http.post(`${API_BASE}/accounts/:id/subscriptions`, ({ params }) => {
      received.subscriptions.push(String(params.id))
      return HttpResponse.json(cfSuccess({ id: 'sub_1' }))
    }),
    http.get(`${API_BASE}/billing/rate_plans/teams_free`, () =>
      HttpResponse.json(
        cfSuccess({
          id: 'TEAMS_FREE',
          public_name: 'Cloudflare Zero Trust',
          currency: 'USD',
          components: []
        })
      )
    )
  )
  return received
}

async function subscriptionKey(accountId: string): Promise<string> {
  const subscription = await subscriptionFromBody(accountId, JSON.stringify(SUBSCRIPTION))
  if (!subscription) throw new Error('not a subscription body')
  return `subscription:${accountId}:${subscription.ratePlan}:${subscription.digest}`
}

const accept = (accountId: string) => ({
  account: { action: 'accept', content: { account_id: accountId } }
})

const confirm = (key: string) => ({ [key]: { action: 'accept', content: { confirm: true } } })

const READ_SUFFIX = {
  execute: 'workers/scripts',
  direct: 'd1/database'
}

const SURFACES = [
  {
    surface: 'execute',
    url: MCP_URL,
    tool: 'execute',
    readSuffix: READ_SUFFIX.execute,
    readArgs: {
      code: 'async () => cloudflare.request({ method: "GET", path: `/accounts/${accountId}/workers/scripts` })'
    },
    subscription: {
      tool: 'execute',
      args: {
        code: `async () => cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/subscriptions\`, body: ${JSON.stringify(SUBSCRIPTION)} })`
      }
    }
  },
  {
    surface: 'the generated tools',
    url: `${MCP_URL}?codemode=false`,
    tool: 'd1_list',
    readSuffix: READ_SUFFIX.direct,
    readArgs: {},
    subscription: {
      tool: 'accounts_subscriptions_create',
      args: { path: { account_or_zone: 'accounts' }, body: SUBSCRIPTION }
    }
  }
] as const

describe.each(SURFACES)('$surface asks which account', ({ url, tool, readSuffix, readArgs }) => {
  const call = (
    extra: Record<string, unknown> = {},
    clientCapabilities: Record<string, unknown> = CAN_ASK
  ) =>
    exports.default
      .fetch(
        modernMcpRequest(
          USER_TOKEN,
          'tools/call',
          { name: tool, arguments: readArgs, ...extra },
          { url, clientCapabilities }
        )
      )
      .then(parseMcpResult)

  it('asks with the accounts as a titled enum, sending nothing', async () => {
    mockMultiAccountUser()
    const api = mockApi(readSuffix)

    const { result } = await call()

    expect(result?.resultType).toBe('input_required')
    expect(result?.inputRequests?.account?.method).toBe('elicitation/create')
    expect(result?.inputRequests?.account?.params.requestedSchema).toEqual({
      type: 'object',
      required: ['account_id'],
      properties: {
        account_id: {
          type: 'string',
          title: 'Account',
          oneOf: [
            { const: FIRST, title: `Acc One (${FIRST})` },
            { const: SECOND, title: `Acc Two (${SECOND})` }
          ]
        }
      }
    })
    expect(api.reads).toEqual([])
  })

  it('sends the request to the account the user chose', async () => {
    mockMultiAccountUser()
    const api = mockApi(readSuffix)

    const result = await call({ inputResponses: accept(SECOND) })

    expect(result.result?.isError).not.toBe(true)
    expect(toolText(result)).toContain('thing-1')
    expect(api.reads).toEqual([SECOND])
  })

  it('asks again for an account the question did not offer', async () => {
    mockMultiAccountUser()
    const api = mockApi(readSuffix)

    const { result } = await call({ inputResponses: accept('00000000000000000000000000000009') })

    expect(result?.resultType).toBe('input_required')
    expect(api.reads).toEqual([])
  })

  it.each(['decline', 'cancel'])(
    'sends nothing when the user does not choose (%s)',
    async (action) => {
      mockMultiAccountUser()
      const api = mockApi(readSuffix)

      const result = await call({ inputResponses: { account: { action } } })

      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain('No account selected. Pass')
      expect(toolText(result)).toContain('declined to choose an account')
      expect(api.reads).toEqual([])
    }
  )

  it('records only the round that answers, not the one that asks', async () => {
    mockMultiAccountUser()
    mockApi(readSuffix)
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const toolCalls = () =>
      write.mock.calls.filter(([point]) => point?.indexes?.[0] === 'tool_call').length

    await call()
    expect(toolCalls()).toBe(0)

    await call({ inputResponses: accept(SECOND) })
    expect(toolCalls()).toBe(1)
  })

  it('keeps the error for a client that cannot be asked', async () => {
    mockMultiAccountUser()
    const api = mockApi(readSuffix)

    const result = await call({}, {})

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('No account selected. Pass')
    expect(toolText(result)).toContain(`- ${FIRST} (Acc One)`)
    expect(result.result?.resultType).not.toBe('input_required')
    expect(api.reads).toEqual([])
  })

  it('keeps the error for a 2025-era request', async () => {
    mockMultiAccountUser()
    mockApi(readSuffix)

    const result = await exports.default
      .fetch(new Request(url, mcpToolCallRequest(USER_TOKEN, tool, readArgs)))
      .then(parseMcpResult)

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('No account selected. Pass')
  })
})

describe('execute: the rerun to ask for an account', () => {
  const call = (code: string, extra: Record<string, unknown> = {}) =>
    exports.default
      .fetch(
        modernMcpRequest(
          USER_TOKEN,
          'tools/call',
          { name: 'execute', arguments: { code }, ...extra },
          { clientCapabilities: CAN_ASK }
        )
      )
      .then(parseMcpResult)

  it('asks after code that only read, then reruns it against the chosen account', async () => {
    mockMultiAccountUser()
    const api = mockApi('workers/scripts')
    const code = `async () => {
      await cloudflare.request({ method: "GET", path: "/accounts/${FIRST}/workers/scripts" })
      return cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts\` })
    }`

    const { result } = await call(code)
    expect(result?.resultType).toBe('input_required')
    expect(api.reads).toEqual([FIRST])

    const chosen = await call(code, { inputResponses: accept(SECOND) })
    expect(chosen.result?.isError).not.toBe(true)
    expect(api.reads).toEqual([FIRST, FIRST, SECOND])
  })

  it('does not rerun the code when the user declines', async () => {
    mockMultiAccountUser()
    const api = mockApi('workers/scripts')
    const code = `async () => {
      await cloudflare.request({ method: "GET", path: "/accounts/${FIRST}/workers/scripts" })
      return cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts\` })
    }`

    await call(code)
    expect(api.reads).toEqual([FIRST])

    const declined = await call(code, { inputResponses: { account: { action: 'decline' } } })
    expect(declined.result?.isError).toBe(true)
    expect(toolText(declined)).toContain('declined to choose an account')
    expect(api.reads).toEqual([FIRST])
  })

  it('does not rerun code that changed something before it read accountId', async () => {
    mockMultiAccountUser()
    const api = mockApi('workers/scripts')
    const code = `async () => {
      await cloudflare.request({ method: "POST", path: "/accounts/${FIRST}/storage/kv/namespaces", body: { title: "t" } })
      return cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts\` })
    }`

    const result = await call(code)

    expect(result.result?.isError).toBe(true)
    expect(result.result?.resultType).not.toBe('input_required')
    expect(toolText(result)).toContain('was not rerun')
    expect(toolText(result)).toContain('Pass account_id')
    expect(api.writes).toEqual([FIRST])
    expect(api.reads).toEqual([])
  })
})

describe.each(SURFACES)(
  '$surface asks the account, then the subscription',
  ({ url, readSuffix, subscription: { tool: name, args } }) => {
    const call = (extra: Record<string, unknown> = {}) =>
      exports.default
        .fetch(
          modernMcpRequest(
            USER_TOKEN,
            'tools/call',
            { name, arguments: args, ...extra },
            { url, clientCapabilities: CAN_ASK }
          )
        )
        .then(parseMcpResult)

    it('asks the account, then the subscription on it, then sends it without asking again', async () => {
      mockMultiAccountUser()
      const api = mockApi(readSuffix)
      const key = await subscriptionKey(SECOND)

      const first = await call()
      expect(Object.keys(first.result?.inputRequests ?? {})).toEqual(['account'])
      expect(first.result?.requestState).toBeUndefined()

      const second = await call({ inputResponses: accept(SECOND) })
      expect(Object.keys(second.result?.inputRequests ?? {})).toEqual([key])
      expect(second.result?.inputRequests?.[key]?.params.message).toContain(SECOND)
      expect(second.result?.requestState).toEqual(expect.any(String))
      expect(api.subscriptions).toEqual([])

      const third = await call({
        inputResponses: confirm(key),
        requestState: second.result?.requestState
      })
      expect(third.result?.resultType).not.toBe('input_required')
      expect(third.result?.isError).not.toBe(true)
      expect(toolText(third)).toContain('sub_1')
      expect(api.subscriptions).toEqual([SECOND])
    })

    it('rejects a requestState that was altered', async () => {
      mockMultiAccountUser()
      const api = mockApi(readSuffix)
      const second = await call({ inputResponses: accept(SECOND) })
      const [version, , mac] = (second.result?.requestState ?? '').split('.')
      const forged = btoa(
        JSON.stringify({ p: { subject: 'user:u1', tool: name, accountId: FIRST } })
      )

      const third = await call({
        inputResponses: confirm(await subscriptionKey(FIRST)),
        requestState: `${version}.${forged}.${mac}`
      })

      expect(third.error?.code).toBe(-32602)
      expect(api.subscriptions).toEqual([])
    })

    it.each([
      ['another credential', { subject: 'user:someone-else', tool: name }],
      ['another tool', { subject: 'user:u1', tool: 'whoami' }]
    ])('ignores a signed requestState minted for %s', async (_who, minted) => {
      mockMultiAccountUser()
      const api = mockApi(readSuffix)
      const state = await mintCarriedAnswers({ ...minted, accountId: FIRST })

      const { result } = await call({
        inputResponses: confirm(await subscriptionKey(FIRST)),
        requestState: state
      })

      expect(Object.keys(result?.inputRequests ?? {})).toEqual(['account'])
      expect(api.subscriptions).toEqual([])
    })
  }
)
