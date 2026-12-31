import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import {
  confirmableCharge,
  domainAutoRenewFromBody,
  domainRegistrationFromBody,
  domainTransferFromBody,
  policyRefusalHint,
  subscriptionCreate,
  subscriptionFromBody
} from '../src/policy-guards'
import { confirmationKey as chargeConfirmationKey } from '../src/charge-confirmation'
import { API_BASE, cfAccountsSuccess, cfSuccess } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, callTool, modernMcpRequest, parseMcpResult, toolText } from './helpers/mcp'
import { server } from './setup/msw'

const ACCOUNT_ID = '00000000000000000000000000000001'
const ACCOUNT = `/client/v4/accounts/${ACCOUNT_ID}`
const API_TOKEN = 'cfat_test-api-token-policy'

afterEach(() => clearKv(env.OAUTH_KV))

/** The input request key the server asks under for creating `body` on the test account. */
async function confirmationKey(body: unknown): Promise<string> {
  const subscription = await subscriptionFromBody(ACCOUNT_ID, JSON.stringify(body))
  if (!subscription) throw new Error('not a subscription body')
  return `subscription:${ACCOUNT_ID}:${subscription.ratePlan}:${subscription.digest}`
}

const R2_PAID_PLAN = {
  id: 'R2_PAID',
  public_name: 'R2 Storage',
  currency: 'USD',
  components: [
    {
      name: 'base',
      publicName: 'Base',
      chargeType: 'subscription',
      defaultQuantity: 1,
      tiers: [{ lowerThreshold: 0, upperThreshold: 0, pricingType: 'fixed', price: 0 }]
    },
    {
      name: 'r2_class_a_operations',
      publicName: 'R2 Storage Class A Operations',
      chargeType: 'usage',
      tiers: [{ lowerThreshold: 0, upperThreshold: 0, pricingType: 'unit', price: 4.5 }]
    }
  ]
}

const TEAMS_FREE_PLAN = {
  id: 'TEAMS_FREE',
  public_name: 'Cloudflare Zero Trust',
  currency: 'USD',
  components: [
    {
      name: 'users',
      publicName: 'Monthly Fee (Per User)',
      chargeType: 'subscription',
      defaultQuantity: 50,
      tiers: [{ lowerThreshold: 1, upperThreshold: 50, pricingType: 'unit', price: 0 }]
    }
  ]
}

/** Serve the public rate plan catalog for the plans the tests create. */
function mockCatalog(): void {
  server.use(
    http.get(`${API_BASE}/billing/rate_plans/r2_paid`, () =>
      HttpResponse.json(cfSuccess(R2_PAID_PLAN))
    ),
    http.get(`${API_BASE}/billing/rate_plans/teams_free`, () =>
      HttpResponse.json(cfSuccess(TEAMS_FREE_PLAN))
    )
  )
}

function apiRequest(method: string, path: string, body?: unknown): Request {
  return new Request(`https://api.cloudflare.com${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
}

describe('policyRefusalHint', () => {
  it.each([
    ['POST', `${ACCOUNT}/registrar/registrations`],
    ['POST', `${ACCOUNT}/registrar/registrations/example.com/transfer-in`],
    ['POST', `${ACCOUNT}/ai-gateway/billing/topup`],
    ['POST', `${ACCOUNT}/ai-gateway/billing/topup/config`],
    ['POST', `${ACCOUNT}/subscriptions`],
    ['POST', `${ACCOUNT}/bulk/subscriptions`],
    ['POST', `${ACCOUNT}/pay-invoice`],
    ['PUT', `${ACCOUNT}/subscriptions/sub_1`],
    ['PUT', '/client/v4/zones/z1/subscription'],
    ['POST', '/client/v4/user/subscriptions'],
    ['POST', `${ACCOUNT}/payment-methods`],
    ['POST', `${ACCOUNT}/billing/profile/payment-method`],
    ['POST', `${ACCOUNT}//registrar/registrations/`],
    ['POST', `${ACCOUNT}/%72egistrar/registrations`],
    ['POST', `${ACCOUNT}/ai/run/@cf/black-forest-labs/flux-1-schnell`],
    ['POST', `${ACCOUNT}/ai/run/@cf/myshell-ai/melotts`],
    ['POST', `${ACCOUNT}/ai/run/@cf/stabilityai/stable-diffusion-xl-base-1.0`],
    ['POST', `${ACCOUNT}/ai/run/@cf/deepgram/aura-2-en`],
    ['POST', `${ACCOUNT}/%72egistrar/registrations/%`]
  ])('refuses %s %s', async (method, path) => {
    expect(await policyRefusalHint(apiRequest(method, path))).toBeDefined()
  })

  it('refuses a media model named in the body of the generic run endpoint', async () => {
    const body = { model: '@cf/myshell-ai/melotts', input: { prompt: 'hi' } }
    expect(await policyRefusalHint(apiRequest('POST', `${ACCOUNT}/ai/run`, body))).toBeDefined()
  })

  it('refuses a media model named in the body when the path names a text model', async () => {
    const body = { model: '@cf/black-forest-labs/flux-1-schnell', prompt: 'x' }
    const path = `${ACCOUNT}/ai/run/@cf/meta/llama-3.1-8b-instruct`
    expect(await policyRefusalHint(apiRequest('POST', path, body))).toBeDefined()
  })

  it('allows a text model named in the body, and leaves the body readable', async () => {
    const body = { model: '@cf/meta/llama-3.1-8b-instruct', input: {} }
    const request = apiRequest('POST', `${ACCOUNT}/ai/run`, body)
    expect(await policyRefusalHint(request)).toBeUndefined()
    expect(await request.json()).toEqual(body)
  })

  it.each([
    [`${ACCOUNT}/ai/run`, 'google/nano-banana'],
    [`${ACCOUNT}/ai/run`, 'google/veo-3.1'],
    [`${ACCOUNT}/ai/run`, 'openai/gpt-image-2'],
    [`${ACCOUNT}/ai/run`, 'elevenlabs/eleven-v3'],
    [`${ACCOUNT}/ai/run`, 'openai/gpt-5.5'],
    [`${ACCOUNT}/ai/v1/responses`, 'openai/gpt-image-2'],
    [`${ACCOUNT}/ai/v1/chat/completions`, 'openai/tts-1']
  ])('refuses the third-party model in the body of POST %s (%s)', async (path, model) => {
    expect(await policyRefusalHint(apiRequest('POST', path, { model }))).toContain(
      'Workers AI models'
    )
  })

  it('allows a Workers AI model whose input has its own model selector (Clef)', async () => {
    const path = `${ACCOUNT}/ai/run/@cf/cloudflare/clef`
    const body = {
      model: 'clef',
      state: 'text',
      questions: { q: { type: 'noul', instructions: 'Is it?' } }
    }
    expect(await policyRefusalHint(apiRequest('POST', path, body))).toBeUndefined()
  })

  it('still refuses a third-party model in the body when the path names a Workers AI model', async () => {
    const path = `${ACCOUNT}/ai/run/@cf/cloudflare/clef`
    expect(
      await policyRefusalHint(apiRequest('POST', path, { model: 'openai/gpt-5.5' }))
    ).toContain('Workers AI models')
  })

  it.each([`${ACCOUNT}/ai/run`, `${ACCOUNT}/ai/v1/chat/completions`])(
    'still refuses a bare model name in the body of POST %s',
    async (path) => {
      expect(await policyRefusalHint(apiRequest('POST', path, { model: 'clef' }))).toContain(
        'Workers AI models'
      )
    }
  )

  it('refuses a third-party model named in the run path', async () => {
    const path = `${ACCOUNT}/ai/run/bytedance/seedream-5-pro`
    expect(await policyRefusalHint(apiRequest('POST', path))).toContain('Workers AI models')
  })

  it.each([`${ACCOUNT}/ai/v1/chat/completions`, `${ACCOUNT}/ai/v1/responses`])(
    'refuses a Workers AI media model in the body of POST %s',
    async (path) => {
      const body = { model: '@cf/black-forest-labs/flux-1-schnell' }
      expect(await policyRefusalHint(apiRequest('POST', path, body))).toContain('generate images')
    }
  )

  it.each([
    [
      `${ACCOUNT}/ai/v1/chat/completions`,
      { model: '@cf/meta/llama-3.1-8b-instruct', messages: [] }
    ],
    [`${ACCOUNT}/ai/tomarkdown`, undefined],
    [`${ACCOUNT}/ai-gateway/gateways`, { id: 'g1' }]
  ])('allows POST %s', async (path, body) => {
    expect(await policyRefusalHint(apiRequest('POST', path, body))).toBeUndefined()
  })

  it.each([
    ['GET', `${ACCOUNT}/registrar/registrations`],
    ['GET', `${ACCOUNT}/subscriptions`],
    ['POST', `${ACCOUNT}/storage/kv/namespaces/ns1/bulk/delete`],
    ['POST', `${ACCOUNT}/registrar/domain-check`],
    ['POST', `${ACCOUNT}/event_subscriptions/subscriptions`],
    ['POST', '/client/v4/subscriptions/sub_1/consume'],
    ['POST', `${ACCOUNT}/ai/run/@cf/meta/llama-3.1-8b-instruct`],
    ['POST', `${ACCOUNT}/ai/run/@cf/openai/whisper`],
    ['POST', `${ACCOUNT}/ai/run/@cf/deepgram/nova-3`]
  ])('allows %s %s', async (method, path) => {
    expect(await policyRefusalHint(apiRequest(method, path))).toBeUndefined()
  })

  describe('a confirmed account subscription', () => {
    const R2_BODY = { rate_plan: { id: 'r2_paid' } }
    const create = (ratePlan: string, account = ACCOUNT) =>
      apiRequest('POST', `${account}/subscriptions`, { rate_plan: { id: ratePlan } })
    const confirmedR2 = async () => {
      const subscription = await subscriptionFromBody(ACCOUNT_ID, JSON.stringify(R2_BODY))
      if (!subscription) throw new Error('not a subscription body')
      return subscription
    }

    it('is sent, with the body intact', async () => {
      const request = create('r2_paid')
      const confirmed = await confirmedR2()
      expect(await subscriptionCreate(request)).toEqual(confirmed)
      expect(await policyRefusalHint(request, confirmed)).toBeUndefined()
      expect(await request.json()).toEqual({ rate_plan: { id: 'r2_paid' } })
    })

    it('is refused until it is confirmed', async () => {
      expect(await policyRefusalHint(create('r2_paid'))).toBeDefined()
    })

    it.each([
      ['another rate plan', create('workers_paid')],
      [
        'another account',
        create('r2_paid', '/client/v4/accounts/00000000000000000000000000000002')
      ],
      ['no rate plan', apiRequest('POST', `${ACCOUNT}/subscriptions`, {})],
      [
        'the same rate plan with more components',
        apiRequest('POST', `${ACCOUNT}/subscriptions`, {
          rate_plan: { id: 'r2_paid' },
          component_values: [{ name: 'base', value: 5 }]
        })
      ],
      [
        'an update',
        apiRequest('PUT', `${ACCOUNT}/subscriptions/sub_1`, { rate_plan: { id: 'r2_paid' } })
      ],
      [
        'a zone subscription',
        apiRequest('POST', '/client/v4/zones/z1/subscription', { rate_plan: { id: 'r2_paid' } })
      ],
      [
        'a payment method',
        apiRequest('POST', `${ACCOUNT}/payment-methods`, { rate_plan: { id: 'r2_paid' } })
      ]
    ])('unlocks nothing else: %s', async (_name, request) => {
      expect(await policyRefusalHint(request, await confirmedR2())).toBeDefined()
    })
  })
})

describe('execute', () => {
  it.each([
    [`/accounts/${ACCOUNT_ID}/registrar/registrations`, {}, 'spend money'],
    [`/accounts/${ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`, {}, 'generate images'],
    [`/accounts/${ACCOUNT_ID}/ai/run`, { model: '@cf/myshell-ai/melotts' }, 'generate images']
  ])('refuses POST %s without sending it', async (path, body, hint) => {
    let sent = false
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      ),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/*`, () => {
        sent = true
        return HttpResponse.json(cfSuccess({}))
      })
    )
    const code = `async () => cloudflare.request({ method: "POST", path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`
    const result = await callTool(API_TOKEN, 'execute', { code })
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain(hint)
    expect(sent).toBe(false)
  })

  it('still sends a text model named in the body, with the body intact', async () => {
    let forwarded: unknown
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      ),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/ai/run`, async ({ request }) => {
        forwarded = await request.json()
        return HttpResponse.json(cfSuccess({ response: 'hello there' }))
      })
    )
    const body = { model: '@cf/meta/llama-3.1-8b-instruct', input: { prompt: 'hi' } }
    const code = `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/ai/run", body: ${JSON.stringify(body)} })`
    const result = await callTool(API_TOKEN, 'execute', { code })
    expect(toolText(result)).toContain('hello there')
    expect(forwarded).toEqual(body)
  })
})

describe('generated tools (?codemode=false)', () => {
  it.each([
    [
      'registrar_registrations_create',
      { path: { account_id: ACCOUNT_ID }, body: { domain_name: 'example.com' } },
      'spend money'
    ],
    [
      'ai_run',
      {
        path: { account_id: ACCOUNT_ID },
        body: { model: '@cf/black-forest-labs/flux-1-schnell', input: { prompt: 'x' } }
      },
      'generate images'
    ]
  ])('refuses %s without sending it', async (name, args, hint) => {
    let sent = false
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      ),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/*`, () => {
        sent = true
        return HttpResponse.json(cfSuccess({}))
      })
    )
    const response = await exports.default.fetch(
      modernMcpRequest(
        API_TOKEN,
        'tools/call',
        { name, arguments: args },
        { url: `${MCP_URL}?codemode=false` }
      )
    )
    const result = await parseMcpResult(response)
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain(hint)
    expect(sent).toBe(false)
  })
})

describe('a subscription the code catches the refusal of', () => {
  const BODY = { rate_plan: { id: 'teams_free' } }
  const code = `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/subscriptions", body: { rate_plan: { id: "teams_free" } } }).catch(e => ({ error: String(e) }))`

  function mockApi(): unknown[] {
    const sent: unknown[] = []
    mockCatalog()
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      ),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/subscriptions`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(cfSuccess({ id: 'sub_zt' }))
      })
    )
    return sent
  }

  const call = (extra: Record<string, unknown> = {}) =>
    exports.default
      .fetch(
        modernMcpRequest(
          API_TOKEN,
          'tools/call',
          { name: 'execute', arguments: { code }, ...extra },
          { url: MCP_URL, clientCapabilities: { elicitation: {} } }
        )
      )
      .then(parseMcpResult)

  it('still asks the user, and sends nothing first', async () => {
    const sent = mockApi()
    const { result } = await call()
    const key = await confirmationKey(BODY)
    expect(result?.resultType).toBe('input_required')
    expect(result?.inputRequests?.[key]?.params.message).toContain('"teams_free"')
    expect(result?.inputRequests?.[key]?.params.message).toContain('Fixed charge: $0.00')
    expect(sent).toEqual([])
  })

  it('sends it once the user accepts', async () => {
    const sent = mockApi()
    const key = await confirmationKey(BODY)
    const result = await call({
      inputResponses: { [key]: { action: 'accept', content: { confirm: true } } }
    })
    expect(toolText(result)).toContain('sub_zt')
    expect(sent).toEqual([{ rate_plan: { id: 'teams_free' } }])
  })
})

describe('execute names the call that turns on a product', () => {
  it('tells agents that enabling R2 or Zero Trust is an account subscription', async () => {
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      )
    )
    const listed = (await callTool(API_TOKEN, '', null, { method: 'tools/list' })) as unknown as {
      result?: { tools?: { name: string; description?: string }[] }
    }
    const execute = listed.result?.tools?.find((tool) => tool.name === 'execute')
    expect(execute?.description).toContain('POST /accounts/{account_id}/subscriptions')
    expect(execute?.description).toContain('r2_paid (R2 Storage)')
    expect(execute?.description).toContain('teams_free (Zero Trust)')
  })
})

describe('creating a subscription asks the user to confirm', () => {
  const SUBSCRIPTION = { rate_plan: { id: 'r2_paid' }, frequency: 'monthly' }
  const CAN_ASK = { elicitation: {} }
  const accept = (key: string) => ({ [key]: { action: 'accept', content: { confirm: true } } })

  /** Mock the API and record the subscription bodies and other writes it receives. */
  function mockApi(): { subscriptions: unknown[]; writes: string[] } {
    const received = { subscriptions: [] as unknown[], writes: [] as string[] }
    mockCatalog()
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      ),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/subscriptions`, async ({ request }) => {
        received.subscriptions.push(await request.json())
        return HttpResponse.json(cfSuccess({ id: 'sub_1' }))
      }),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/storage/kv/namespaces`, () => {
        received.writes.push('kv')
        return HttpResponse.json(cfSuccess({ id: 'ns_1' }))
      })
    )
    return received
  }

  describe.each([
    [
      'execute',
      MCP_URL,
      'execute',
      {
        code: `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/subscriptions", body: ${JSON.stringify(SUBSCRIPTION)} })`
      }
    ],
    [
      'the generated tool',
      `${MCP_URL}?codemode=false`,
      'accounts_subscriptions_create',
      { path: { account_or_zone: 'accounts', account_or_zone_id: ACCOUNT_ID }, body: SUBSCRIPTION }
    ]
  ])('%s', (_route, url, name, args) => {
    const call = (
      extra: Record<string, unknown> = {},
      clientCapabilities: Record<string, unknown> = CAN_ASK
    ) =>
      exports.default
        .fetch(
          modernMcpRequest(
            API_TOKEN,
            'tools/call',
            { name, arguments: args, ...extra },
            { url, clientCapabilities }
          )
        )
        .then(parseMcpResult)

    it('asks before sending anything, and states the price', async () => {
      const api = mockApi()
      const key = await confirmationKey(SUBSCRIPTION)
      const { result } = await call()
      const message = result?.inputRequests?.[key]?.params.message
      expect(result?.resultType).toBe('input_required')
      expect(result?.inputRequests?.[key]?.method).toBe('elicitation/create')
      expect(message).toContain('"r2_paid"')
      expect(message).toContain(ACCOUNT_ID)
      expect(message).toContain('Fixed charge: $0.00 per month.')
      expect(message).toContain('- Base: 1 = $0.00')
      expect(message).toContain('Usage charges apply: R2 Storage Class A Operations.')
      expect(api.subscriptions).toEqual([])
    })

    it('sends it once the user accepts', async () => {
      const api = mockApi()
      const result = await call({ inputResponses: accept(await confirmationKey(SUBSCRIPTION)) })
      expect(result.result?.isError).not.toBe(true)
      expect(toolText(result)).toContain('sub_1')
      expect(api.subscriptions).toEqual([SUBSCRIPTION])
    })

    it.each([
      ['declines', { action: 'decline' }],
      ['cancels', { action: 'cancel' }],
      ['accepts without confirming', { action: 'accept', content: { confirm: false } }]
    ])('does not send it when the user %s', async (_answer, answer) => {
      const api = mockApi()
      const result = await call({
        inputResponses: { [await confirmationKey(SUBSCRIPTION)]: answer }
      })
      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain('declined')
      expect(api.subscriptions).toEqual([])
    })

    it('does not send a subscription other than the one the user accepted', async () => {
      const api = mockApi()
      const other = await confirmationKey({ rate_plan: { id: 'workers_paid' } })
      const { result } = await call({ inputResponses: accept(other) })
      expect(result?.resultType).toBe('input_required')
      expect(Object.keys(result?.inputRequests ?? {})).toEqual([
        await confirmationKey(SUBSCRIPTION)
      ])
      expect(api.subscriptions).toEqual([])
    })

    it('keeps the block for a client that cannot ask', async () => {
      const api = mockApi()
      const result = await call({}, {})
      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain('spend money')
      expect(api.subscriptions).toEqual([])
    })
  })

  it('does not rerun code that already changed something', async () => {
    const api = mockApi()
    const code = `async () => {
      await cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/storage/kv/namespaces", body: { title: "t" } })
      return cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/subscriptions", body: ${JSON.stringify(SUBSCRIPTION)} })
    }`
    const result = await exports.default
      .fetch(
        modernMcpRequest(
          API_TOKEN,
          'tools/call',
          { name: 'execute', arguments: { code } },
          { clientCapabilities: CAN_ASK }
        )
      )
      .then(parseMcpResult)
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('a call of its own')
    expect(api.writes).toEqual(['kv'])
    expect(api.subscriptions).toEqual([])
  })

  it('keeps the block for a 2025-era request', async () => {
    const api = mockApi()
    const code = `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/subscriptions", body: ${JSON.stringify(SUBSCRIPTION)} })`
    const result = await callTool(API_TOKEN, 'execute', { code })
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('spend money')
    expect(api.subscriptions).toEqual([])
  })
})

describe('the price in the confirmation', () => {
  const CAN_ASK = { elicitation: {} }

  function mockSubscriptions(): unknown[] {
    const sent: unknown[] = []
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
      ),
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/subscriptions`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(cfSuccess({ id: 'sub_1' }))
      })
    )
    return sent
  }

  const create = (body: unknown, inputResponses?: Record<string, unknown>) =>
    exports.default
      .fetch(
        modernMcpRequest(
          API_TOKEN,
          'tools/call',
          {
            name: 'execute',
            arguments: {
              code: `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/subscriptions", body: ${JSON.stringify(body)} })`
            },
            ...(inputResponses && { inputResponses })
          },
          { url: MCP_URL, clientCapabilities: CAN_ASK }
        )
      )
      .then(parseMcpResult)

  it('prices the component values the request sets', async () => {
    mockCatalog()
    mockSubscriptions()
    const body = {
      rate_plan: { id: 'teams_free' },
      component_values: [{ name: 'users', value: 20 }]
    }
    const { result } = await create(body)
    const message = result?.inputRequests?.[await confirmationKey(body)]?.params.message
    expect(message).toContain('- Monthly Fee (Per User): 20 = $0.00')
    expect(message).toContain('Usage charges: none.')
  })

  it('names component values the catalog does not price', async () => {
    mockCatalog()
    mockSubscriptions()
    const body = {
      rate_plan: { id: 'teams_free' },
      component_values: [{ name: 'users', value: 500 }]
    }
    const { result } = await create(body)
    const message = result?.inputRequests?.[await confirmationKey(body)]?.params.message
    expect(message).toContain('Not priced by the catalog: Monthly Fee (Per User).')
  })

  it('says the price is unknown when the catalog does not answer', async () => {
    mockSubscriptions()
    server.use(
      http.get(`${API_BASE}/billing/rate_plans/r2_paid`, () =>
        HttpResponse.json({ success: false, errors: [{ message: 'down' }] }, { status: 500 })
      )
    )
    const body = { rate_plan: { id: 'r2_paid' } }
    const { result } = await create(body)
    const message = result?.inputRequests?.[await confirmationKey(body)]?.params.message
    expect(result?.resultType).toBe('input_required')
    expect(message).toContain('Price: Cloudflare did not return a price for this rate plan')
  })

  it('does not send a request whose body differs from the one the user accepted', async () => {
    mockCatalog()
    const sent = mockSubscriptions()
    const shown = { rate_plan: { id: 'teams_free' } }
    const sentBody = {
      rate_plan: { id: 'teams_free' },
      component_values: [{ name: 'users', value: 500 }]
    }
    const accepted = {
      [await confirmationKey(shown)]: { action: 'accept', content: { confirm: true } }
    }
    const { result } = await create(sentBody, accepted)
    expect(result?.resultType).toBe('input_required')
    expect(Object.keys(result?.inputRequests ?? {})).toEqual([await confirmationKey(sentBody)])
    expect(sent).toEqual([])
  })
})

describe('registrar policy guards and confirmation', () => {
  const CAN_ASK = { elicitation: {} }
  const accept = (key: string) => ({ [key]: { action: 'accept', content: { confirm: true } } })

  async function registrationKey(body: unknown): Promise<string> {
    const charge = await domainRegistrationFromBody(ACCOUNT_ID, JSON.stringify(body))
    if (!charge) throw new Error('not a registration body')
    return chargeConfirmationKey(charge)
  }

  async function transferKey(domainName: string, body: unknown): Promise<string> {
    const charge = await domainTransferFromBody(ACCOUNT_ID, domainName, JSON.stringify(body))
    if (!charge) throw new Error('not a transfer body')
    return chargeConfirmationKey(charge)
  }

  async function autoRenewKey(domainName: string, body: unknown): Promise<string> {
    const charge = await domainAutoRenewFromBody(ACCOUNT_ID, domainName, JSON.stringify(body))
    if (!charge) throw new Error('not an auto-renew body')
    return chargeConfirmationKey(charge)
  }

  describe('policyRefusalHint for registrar writes', () => {
    const REG_BODY = { domain_name: 'example.com', years: 1, auto_renew: false }
    const TRANSFER_BODY = { auth_code: 'c2VjcmV0LWVwcA==', auto_renew: false }

    it('allows disabling auto_renew without confirmation, and refuses invalid or extra keys', async () => {
      expect(
        await policyRefusalHint(
          apiRequest('PATCH', `${ACCOUNT}/registrar/registrations/example.com`, {
            auto_renew: false
          })
        )
      ).toBeUndefined()
      expect(
        await policyRefusalHint(
          apiRequest('PATCH', `${ACCOUNT}/registrar/registrations/example.com`, {
            auto_renew: true
          })
        )
      ).toBeDefined()
      expect(
        await policyRefusalHint(
          apiRequest('PATCH', `${ACCOUNT}/registrar/registrations/example.com`, {
            auto_renew: false,
            extra: true
          })
        )
      ).toBeDefined()
      expect(
        await policyRefusalHint(
          apiRequest('PATCH', `${ACCOUNT}/registrar/registrations/example.com`, {})
        )
      ).toBeDefined()
    })

    it('unlocks only the exact confirmed domain registration', async () => {
      const confirmed = await domainRegistrationFromBody(ACCOUNT_ID, JSON.stringify(REG_BODY))
      if (!confirmed) throw new Error('not a registration body')

      const exact = apiRequest('POST', `${ACCOUNT}/registrar/registrations`, REG_BODY)
      expect(await confirmableCharge(exact)).toEqual(confirmed)
      expect(await policyRefusalHint(exact, confirmed)).toBeUndefined()
      expect(await exact.json()).toEqual(REG_BODY)

      const otherDomain = apiRequest('POST', `${ACCOUNT}/registrar/registrations`, {
        ...REG_BODY,
        domain_name: 'other.com'
      })
      const moreYears = apiRequest('POST', `${ACCOUNT}/registrar/registrations`, {
        ...REG_BODY,
        years: 3
      })
      const withAutoRenew = apiRequest('POST', `${ACCOUNT}/registrar/registrations`, {
        ...REG_BODY,
        auto_renew: true
      })
      const transfer = apiRequest(
        'POST',
        `${ACCOUNT}/registrar/registrations/example.com/transfer-in`,
        REG_BODY
      )
      const otherAccount = apiRequest(
        'POST',
        '/client/v4/accounts/00000000000000000000000000000002/registrar/registrations',
        REG_BODY
      )
      for (const req of [otherDomain, moreYears, withAutoRenew, transfer, otherAccount]) {
        expect(await policyRefusalHint(req, confirmed)).toBeDefined()
      }
    })

    it('unlocks only the exact confirmed domain transfer and auto-renew enable', async () => {
      const confirmedTransfer = await domainTransferFromBody(
        ACCOUNT_ID,
        'example.com',
        JSON.stringify(TRANSFER_BODY)
      )
      if (!confirmedTransfer) throw new Error('not a transfer body')
      expect(
        await policyRefusalHint(
          apiRequest(
            'POST',
            `${ACCOUNT}/registrar/registrations/example.com/transfer-in`,
            TRANSFER_BODY
          ),
          confirmedTransfer
        )
      ).toBeUndefined()
      expect(
        await policyRefusalHint(
          apiRequest(
            'POST',
            `${ACCOUNT}/registrar/registrations/other.com/transfer-in`,
            TRANSFER_BODY
          ),
          confirmedTransfer
        )
      ).toBeDefined()
      expect(
        await policyRefusalHint(
          apiRequest('POST', `${ACCOUNT}/registrar/registrations/example.com/transfer-in`, {
            ...TRANSFER_BODY,
            auto_renew: true
          }),
          confirmedTransfer
        )
      ).toBeDefined()

      const confirmedAutoRenew = await domainAutoRenewFromBody(
        ACCOUNT_ID,
        'example.com',
        JSON.stringify({ auto_renew: true })
      )
      if (!confirmedAutoRenew) throw new Error('not an auto-renew body')
      expect(
        await policyRefusalHint(
          apiRequest('PATCH', `${ACCOUNT}/registrar/registrations/example.com`, {
            auto_renew: true
          }),
          confirmedAutoRenew
        )
      ).toBeUndefined()
      expect(
        await policyRefusalHint(
          apiRequest('PATCH', `${ACCOUNT}/registrar/registrations/other.com`, {
            auto_renew: true
          }),
          confirmedAutoRenew
        )
      ).toBeDefined()
    })

    it('rejects duplicate-key PATCH smuggling and unknown or case-variant registration keys', async () => {
      const duplicateKeyRequest = new Request(
        `https://api.cloudflare.com${ACCOUNT}/registrar/registrations/example.com`,
        { method: 'PATCH', body: '{"auto_renew":true,"auto_renew":false}' }
      )
      expect(await policyRefusalHint(duplicateKeyRequest)).toBeDefined()

      const smuggledCaseKey = await domainRegistrationFromBody(
        ACCOUNT_ID,
        JSON.stringify({ domain_name: 'cheap.com', DOMAIN_NAME: 'other.com', years: 1 })
      )
      expect(smuggledCaseKey).toBeUndefined()

      const emptyBodyTransfer = await domainTransferFromBody(ACCOUNT_ID, 'example.co.uk', '')
      expect(emptyBodyTransfer?.domainName).toBe('example.co.uk')
      expect(emptyBodyTransfer?.autoRenew).toBeUndefined()

      expect(
        await domainRegistrationFromBody(
          ACCOUNT_ID,
          '{"domain_name":"expensive.ai","domain_name":"cheap.com","years":1}'
        )
      ).toBeUndefined()
      expect(
        await domainRegistrationFromBody(
          ACCOUNT_ID,
          '{"domain_name":"expensive.ai","\\u0064omain_name":"cheap.com"}'
        )
      ).toBeUndefined()
      expect(
        await domainTransferFromBody(
          ACCOUNT_ID,
          'example.com',
          '{"auto_renew":true,"auto_renew":false}'
        )
      ).toBeUndefined()
      expect(
        await domainAutoRenewFromBody(
          ACCOUNT_ID,
          'example.com',
          '{"auto_renew":false,"auto_renew":true}'
        )
      ).toBeUndefined()

      const withMeta = await domainRegistrationFromBody(
        ACCOUNT_ID,
        JSON.stringify({
          domain_name: 'example.ca',
          contact_extensions: { legal_type: 'CCO' },
          acknowledgements: { cira_agreement: true, price: '12.20', Price: true }
        })
      )
      expect(withMeta?.acknowledgementKeys).toEqual(['cira_agreement'])

      const priceOnly = await domainRegistrationFromBody(
        ACCOUNT_ID,
        JSON.stringify({
          domain_name: 'example.com',
          acknowledgements: { price: '10.44' }
        })
      )
      expect(priceOnly?.acknowledgementKeys).toEqual([])
    })

    it('continues to allow registrar-sandbox writes without confirmation', async () => {
      expect(
        await policyRefusalHint(
          apiRequest('POST', `${ACCOUNT}/registrar-sandbox/registrations`, {
            domain_name: 'example.com'
          })
        )
      ).toBeUndefined()
    })
  })

  describe('registering a domain asks the user to confirm with authoritative pricing', () => {
    const BODY = { domain_name: 'example.com', years: 2, auto_renew: false }

    function mockRegistrarApi(
      options: {
        checkResponse?: () => Response
      } = {}
    ): { created: unknown[]; checks: unknown[]; writes: string[] } {
      const state = { created: [] as unknown[], checks: [] as unknown[], writes: [] as string[] }
      server.use(
        http.get(`${API_BASE}/accounts`, () =>
          HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
        ),
        http.post(
          `${API_BASE}/accounts/${ACCOUNT_ID}/registrar/domain-check`,
          async ({ request }) => {
            state.checks.push(await request.json())
            if (options.checkResponse) {
              return options.checkResponse()
            }
            return HttpResponse.json(
              cfSuccess({
                domains: [
                  {
                    name: 'example.com',
                    registrable: true,
                    tier: 'standard',
                    pricing: { currency: 'USD', registration_cost: '10.44', renewal_cost: '10.44' }
                  }
                ]
              })
            )
          }
        ),
        http.post(
          `${API_BASE}/accounts/${ACCOUNT_ID}/registrar/registrations`,
          async ({ request }) => {
            state.created.push(await request.json())
            return HttpResponse.json(
              cfSuccess({
                completed: true,
                state: 'succeeded',
                links: {
                  self: `/accounts/${ACCOUNT_ID}/registrar/registrations/example.com/registration-status`
                }
              }),
              { status: 201 }
            )
          }
        ),
        http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/storage/kv/namespaces`, () => {
          state.writes.push('kv')
          return HttpResponse.json(cfSuccess({ id: 'ns_1' }))
        })
      )
      return state
    }

    describe.each([
      [
        'execute',
        MCP_URL,
        'execute',
        {
          code: `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/registrar/registrations", body: { domain_name: "example.com", years: 2, auto_renew: false } })`
        }
      ],
      [
        'the generated tool',
        `${MCP_URL}?codemode=false`,
        'registrar_registrations_create',
        { path: { account_id: ACCOUNT_ID }, body: BODY }
      ]
    ])('%s', (_route, url, name, args) => {
      const call = (
        extra: Record<string, unknown> = {},
        clientCapabilities: Record<string, unknown> = CAN_ASK
      ) =>
        exports.default
          .fetch(
            modernMcpRequest(
              API_TOKEN,
              'tools/call',
              { name, arguments: args, ...extra },
              { url, clientCapabilities }
            )
          )
          .then(parseMcpResult)

      it('asks before sending anything, showing price, term, and non-refundable warning', async () => {
        const api = mockRegistrarApi()
        const key = await registrationKey(BODY)
        const { result } = await call()
        const message = result?.inputRequests?.[key]?.params.message
        expect(result?.resultType).toBe('input_required')
        expect(result?.inputRequests?.[key]?.method).toBe('elicitation/create')
        expect(message).toContain('"example.com"')
        expect(message).toContain(ACCOUNT_ID)
        expect(message).toContain('non-refundable')
        expect(message).toContain('Term: 2 years.')
        expect(message).toContain('Total price: $20.88 ($10.44 1st year + 1 × $10.44/year).')
        expect(message).toContain('Renewal price: $10.44/year.')
        expect(api.checks).toEqual([{ domains: ['example.com'] }])
        expect(api.created).toEqual([])
      })

      it('completes the full two-step prompt-then-accept flow using the returned inputRequest key', async () => {
        const api = mockRegistrarApi()
        const first = await call()
        expect(first.result?.resultType).toBe('input_required')
        const [returnedKey] = Object.keys(first.result?.inputRequests ?? {})
        expect(returnedKey).toBeDefined()
        expect(api.created).toEqual([])

        const second = await call({ inputResponses: accept(returnedKey) })
        expect(second.result?.isError).not.toBe(true)
        expect(toolText(second)).toContain('succeeded')
        expect(api.created).toEqual([BODY])
      })

      it('surfaces a 429 from domain-check with Retry-After instead of prompting with unknown price', async () => {
        const api = mockRegistrarApi({
          checkResponse: () =>
            HttpResponse.json(
              { success: false, errors: [{ code: 971, message: 'Too many requests' }] },
              { status: 429, headers: { 'Retry-After': '60' } }
            )
        })
        const result = await call()
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('HTTP 429')
        expect(toolText(result)).toContain('60')
        expect(api.created).toEqual([])
      })

      it('blocks when the user declines', async () => {
        const api = mockRegistrarApi()
        const result = await call({
          inputResponses: { [await registrationKey(BODY)]: { action: 'decline' } }
        })
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('declined')
        expect(api.created).toEqual([])
      })

      it('rejects a confirmation for a different body or domain', async () => {
        const api = mockRegistrarApi()
        const other = await registrationKey({ domain_name: 'example.com', years: 1 })
        const { result } = await call({ inputResponses: accept(other) })
        expect(result?.resultType).toBe('input_required')
        expect(Object.keys(result?.inputRequests ?? {})).toEqual([await registrationKey(BODY)])
        expect(api.created).toEqual([])
      })

      it('refuses without prompting when domain-check reports the domain is unavailable or premium', async () => {
        const api = mockRegistrarApi({
          checkResponse: () =>
            HttpResponse.json(
              cfSuccess({
                domains: [
                  {
                    name: 'example.com',
                    registrable: false,
                    reason: 'domain_premium',
                    tier: 'premium'
                  }
                ]
              })
            )
        })
        const result = await call()
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('domain_premium')
        expect(api.created).toEqual([])
      })

      it('surfaces a 403 from domain-check instead of prompting with an unknown price', async () => {
        const api = mockRegistrarApi({
          checkResponse: () =>
            HttpResponse.json(
              { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
              { status: 403 }
            )
        })
        const result = await call()
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('HTTP 403')
        expect(api.created).toEqual([])
      })

      it('falls back to unknown-price confirmation when domain-check returns 500', async () => {
        const api = mockRegistrarApi({
          checkResponse: () =>
            HttpResponse.json({ success: false, errors: [{ message: 'down' }] }, { status: 500 })
        })
        const { result } = await call()
        const message = result?.inputRequests?.[await registrationKey(BODY)]?.params.message
        expect(result?.resultType).toBe('input_required')
        expect(message).toContain('Price: Cloudflare did not return a price for this domain')
        expect(api.created).toEqual([])
      })

      it('keeps the hard block for clients that cannot elicit', async () => {
        const api = mockRegistrarApi()
        const result = await call({}, {})
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('spend money')
        expect(api.created).toEqual([])
      })
    })

    it('treats POST /registrar/domain-check before POST /registrar/registrations as replay-safe in execute', async () => {
      const api = mockRegistrarApi()
      const code = `async () => {
        await cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/registrar/domain-check", body: { domains: ["example.com"] } })
        return cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/registrar/registrations", body: { domain_name: "example.com", years: 2, auto_renew: false } })
      }`
      const { result } = await exports.default
        .fetch(
          modernMcpRequest(
            API_TOKEN,
            'tools/call',
            { name: 'execute', arguments: { code } },
            { clientCapabilities: CAN_ASK }
          )
        )
        .then(parseMcpResult)
      expect(result?.resultType).toBe('input_required')
      expect(Object.keys(result?.inputRequests ?? {})).toEqual([await registrationKey(BODY)])
      expect(api.created).toEqual([])
    })

    it('does not treat a PUT whose suffix matches registrar/domain-check as replay-safe', async () => {
      const api = mockRegistrarApi()
      let putCount = 0
      server.use(
        http.put(
          `${API_BASE}/accounts/${ACCOUNT_ID}/r2/buckets/b/objects/accounts/${ACCOUNT_ID}/registrar/domain-check`,
          () => {
            putCount++
            return HttpResponse.json(cfSuccess({}))
          }
        )
      )
      const code = `async () => {
        await cloudflare.request({ method: "PUT", path: "/accounts/${ACCOUNT_ID}/r2/buckets/b/objects/accounts/${ACCOUNT_ID}/registrar/domain-check", body: "x" })
        return cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/registrar/registrations", body: { domain_name: "example.com", years: 2, auto_renew: false } })
      }`
      const result = await exports.default
        .fetch(
          modernMcpRequest(
            API_TOKEN,
            'tools/call',
            { name: 'execute', arguments: { code } },
            { clientCapabilities: CAN_ASK }
          )
        )
        .then(parseMcpResult)
      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain('a call of its own')
      expect(putCount).toBe(1)
      expect(api.created).toEqual([])
    })

    it('fetches extension schema acknowledgement descriptions for .new registrations', async () => {
      server.use(
        http.get(`${API_BASE}/accounts`, () =>
          HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
        ),
        http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/registrar/domain-check`, () =>
          HttpResponse.json(
            cfSuccess({
              domains: [
                {
                  name: 'launch.new',
                  registrable: true,
                  tier: 'standard',
                  pricing: { currency: 'USD', registration_cost: '400.00', renewal_cost: '400.00' }
                }
              ]
            })
          )
        ),
        http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/registrar/extensions/new`, () =>
          HttpResponse.json(
            cfSuccess({
              metadata: { name: 'new', tld: 'new' },
              registration_schema: {
                properties: {
                  acknowledgements: {
                    properties: {
                      https_only: {
                        type: 'boolean',
                        description: 'I acknowledge that .new domains require HTTPS.'
                      }
                    }
                  }
                }
              },
              transfer_schema: {}
            })
          )
        )
      )

      const response = await exports.default.fetch(
        modernMcpRequest(
          API_TOKEN,
          'tools/call',
          {
            name: 'registrar_registrations_create',
            arguments: {
              path: { account_id: ACCOUNT_ID },
              body: {
                domain_name: 'launch.new',
                years: 1,
                privacy_mode: 'off',
                acknowledgements: { https_only: true }
              }
            }
          },
          { url: `${MCP_URL}?codemode=false`, clientCapabilities: CAN_ASK }
        )
      )
      const { result } = await parseMcpResult(response)
      const [request] = Object.values(result?.inputRequests ?? {})
      expect(request?.params.message).toContain('Total price: $400.00.')
      expect(request?.params.message).toContain(
        'WHOIS privacy: off (registrant details may be publicly exposed in WHOIS/RDAP).'
      )
      expect(request?.params.message).toContain(
        'Acknowledgement (https_only): I acknowledge that .new domains require HTTPS.'
      )
    })

    it('does not rerun execute code that already made a mutating write before registering', async () => {
      const api = mockRegistrarApi()
      const code = `async () => {
        await cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/storage/kv/namespaces", body: { title: "t" } })
        return cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/registrar/registrations", body: { domain_name: "example.com", years: 2, auto_renew: false } })
      }`
      const result = await exports.default
        .fetch(
          modernMcpRequest(
            API_TOKEN,
            'tools/call',
            { name: 'execute', arguments: { code } },
            { clientCapabilities: CAN_ASK }
          )
        )
        .then(parseMcpResult)
      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain('a call of its own')
      expect(api.writes).toEqual(['kv'])
      expect(api.created).toEqual([])
    })
  })

  describe('transferring a domain asks the user to confirm without leaking auth_code', () => {
    const TRANSFER_BODY = { auth_code: 'c2VjcmV0LWVwcA==', auto_renew: true }

    function mockTransferApi(
      options: {
        checkResponse?: () => Response
      } = {}
    ): { transferred: unknown[]; checks: unknown[] } {
      const state = { transferred: [] as unknown[], checks: [] as unknown[] }
      server.use(
        http.get(`${API_BASE}/accounts`, () =>
          HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
        ),
        http.post(
          `${API_BASE}/accounts/${ACCOUNT_ID}/registrar/domain-transfer-check`,
          async ({ request }) => {
            state.checks.push(await request.json())
            if (options.checkResponse) {
              return options.checkResponse()
            }
            return HttpResponse.json(
              cfSuccess({
                domains: {
                  'example.com': {
                    name: 'example.com',
                    transferable: true,
                    reasons: [],
                    pricing: { currency: 'USD', transfer_cost: '10.44', renewal_cost: '10.44' }
                  }
                }
              })
            )
          }
        ),
        http.post(
          `${API_BASE}/accounts/${ACCOUNT_ID}/registrar/registrations/example.com/transfer-in`,
          async ({ request }) => {
            state.transferred.push(await request.json())
            return HttpResponse.json(
              cfSuccess({ completed: false, state: 'pending', links: { self: '/status' } }),
              { status: 202 }
            )
          }
        )
      )
      return state
    }

    describe.each([
      [
        'execute',
        MCP_URL,
        'execute',
        {
          code: `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/registrar/registrations/example.com/transfer-in", body: { auth_code: "c2VjcmV0LWVwcA==", auto_renew: true } })`
        }
      ],
      [
        'the generated tool',
        `${MCP_URL}?codemode=false`,
        'registrar_registrations_transferIn',
        { path: { account_id: ACCOUNT_ID, domain_name: 'example.com' }, body: TRANSFER_BODY }
      ]
    ])('%s', (_route, url, name, args) => {
      const call = (
        extra: Record<string, unknown> = {},
        clientCapabilities: Record<string, unknown> = CAN_ASK
      ) =>
        exports.default
          .fetch(
            modernMcpRequest(
              API_TOKEN,
              'tools/call',
              { name, arguments: args, ...extra },
              { url, clientCapabilities }
            )
          )
          .then(parseMcpResult)

      it('asks with transfer price and never prints auth_code', async () => {
        const api = mockTransferApi()
        const key = await transferKey('example.com', TRANSFER_BODY)
        const { result } = await call()
        const message = result?.inputRequests?.[key]?.params.message
        expect(result?.resultType).toBe('input_required')
        expect(message).toContain('Transfer domain "example.com"')
        expect(message).toContain('Transfer price: $10.44.')
        expect(message).toContain('Renewal price: $10.44/year.')
        expect(message).not.toContain('c2VjcmV0LWVwcA==')
        expect(api.checks).toEqual([
          { domains: [{ domain_name: 'example.com', auth_code: 'c2VjcmV0LWVwcA==' }] }
        ])
        expect(api.transferred).toEqual([])
      })

      it('blocks when the user declines or cannot elicit', async () => {
        const api = mockTransferApi()
        const key = await transferKey('example.com', TRANSFER_BODY)
        const declined = await call({ inputResponses: { [key]: { action: 'decline' } } })
        expect(declined.result?.isError).toBe(true)
        expect(toolText(declined)).toContain('declined')

        const noElicit = await call({}, {})
        expect(noElicit.result?.isError).toBe(true)
        expect(toolText(noElicit)).toContain('spend money')
        expect(api.transferred).toEqual([])
      })

      it('sends the transfer once accepted', async () => {
        const api = mockTransferApi()
        const key = await transferKey('example.com', TRANSFER_BODY)
        const result = await call({ inputResponses: accept(key) })
        expect(result.result?.isError).not.toBe(true)
        expect(api.transferred).toEqual([TRANSFER_BODY])
      })

      it('refuses without prompting when domain-transfer-check says untransferable', async () => {
        const api = mockTransferApi({
          checkResponse: () =>
            HttpResponse.json(
              cfSuccess({
                domains: {
                  'example.com': {
                    name: 'example.com',
                    transferable: false,
                    reasons: [{ code: 'domain_locked' }, { code: 'zone_not_found' }]
                  }
                }
              })
            )
        })
        const result = await call()
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('domain_locked, zone_not_found')
        expect(api.transferred).toEqual([])
      })
    })
  })

  describe('updating domain auto_renew', () => {
    function mockUpdateApi(): { updates: unknown[] } {
      const state = { updates: [] as unknown[] }
      server.use(
        http.get(`${API_BASE}/accounts`, () =>
          HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Policy Test Account' }]))
        ),
        http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/registrar/registrations/example.com`, () =>
          HttpResponse.json(
            cfSuccess({
              domain_name: 'example.com',
              auto_renew: false,
              expires_at: '2028-05-12T00:00:00Z',
              status: 'active',
              locked: true,
              privacy_mode: 'redaction',
              created_at: '2026-05-12T00:00:00Z'
            })
          )
        ),
        http.patch(
          `${API_BASE}/accounts/${ACCOUNT_ID}/registrar/registrations/example.com`,
          async ({ request }) => {
            state.updates.push(await request.json())
            return HttpResponse.json(
              cfSuccess({ completed: true, state: 'succeeded', links: { self: '/status' } })
            )
          }
        )
      )
      return state
    }

    describe.each([
      [
        'execute',
        MCP_URL,
        'execute',
        (body: { auto_renew: boolean }) => ({
          code: `async () => cloudflare.request({ method: "PATCH", path: "/accounts/${ACCOUNT_ID}/registrar/registrations/example.com", body: { auto_renew: ${body.auto_renew ? 'true' : 'false'} } })`
        })
      ],
      [
        'the generated tool',
        `${MCP_URL}?codemode=false`,
        'registrar_registrations_update',
        (body: { auto_renew: boolean }) => ({
          path: { account_id: ACCOUNT_ID, domain_name: 'example.com' },
          body
        })
      ]
    ])('%s', (_route, url, name, makeArgs) => {
      it('prompts before enabling auto_renew and sends once confirmed', async () => {
        const api = mockUpdateApi()
        const body = { auto_renew: true }
        const key = await autoRenewKey('example.com', body)

        const first = await exports.default
          .fetch(
            modernMcpRequest(
              API_TOKEN,
              'tools/call',
              { name, arguments: makeArgs(body) },
              { url, clientCapabilities: CAN_ASK }
            )
          )
          .then(parseMcpResult)
        expect(first.result?.resultType).toBe('input_required')
        expect(first.result?.inputRequests?.[key]?.params.message).toContain(
          'Enable automatic renewal for "example.com"'
        )
        expect(first.result?.inputRequests?.[key]?.params.message).toContain(
          'Current expiration: 2028-05-12.'
        )
        expect(api.updates).toEqual([])

        const confirmed = await exports.default
          .fetch(
            modernMcpRequest(
              API_TOKEN,
              'tools/call',
              { name, arguments: makeArgs(body), inputResponses: accept(key) },
              { url, clientCapabilities: CAN_ASK }
            )
          )
          .then(parseMcpResult)
        expect(confirmed.result?.isError).not.toBe(true)
        expect(api.updates).toEqual([body])
      })

      it('refuses without prompting when GET registration returns 404', async () => {
        const api = mockUpdateApi()
        server.use(
          http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/registrar/registrations/example.com`, () =>
            HttpResponse.json(
              { success: false, errors: [{ code: 1000, message: 'Not found' }] },
              { status: 404 }
            )
          )
        )
        const result = await exports.default
          .fetch(
            modernMcpRequest(
              API_TOKEN,
              'tools/call',
              { name, arguments: makeArgs({ auto_renew: true }) },
              { url, clientCapabilities: CAN_ASK }
            )
          )
          .then(parseMcpResult)
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('was not found')
        expect(api.updates).toEqual([])
      })

      it('allows disabling auto_renew without confirmation', async () => {
        const api = mockUpdateApi()
        const body = { auto_renew: false }
        const result = await exports.default
          .fetch(
            modernMcpRequest(
              API_TOKEN,
              'tools/call',
              { name, arguments: makeArgs(body) },
              { url, clientCapabilities: {} }
            )
          )
          .then(parseMcpResult)
        expect(result.result?.isError).not.toBe(true)
        expect(api.updates).toEqual([body])
      })
    })
  })
})
