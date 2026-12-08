import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import schema from '../src/api-requests.schema.json'
import {
  UNMATCHED_TEMPLATE,
  apiPathOf,
  callerKeyOf,
  apiRequestRow,
  outcomeOf,
  recordApiRequest,
  startApiRun
} from '../src/api-requests'
import type { ApiRequestRow, ApiRun } from '../src/api-requests'
import type { AuthProps } from '../src/auth/types'
import { ERROR_KIND_HEADER } from '../src/api-refusals'
import { NOT_SENT_HEADER } from '../src/rate-limit'
import { clearSpec, seedSpec } from './helpers/spec'

const API_BASE = 'https://api.cloudflare.com/client/v4'

const RUN: ApiRun = {
  id: 'run-1',
  kind: 'execute',
  startedAt: 1_000,
  client: {
    name: 'claude-code',
    version: '2.1.0',
    userAgent: 'claude-code/2.1.0',
    protocol: '2026-07-28',
    mode: 'codemode',
    connection: 'oauth'
  },
  caller: 'c0ffee'
}

const USER: AuthProps = {
  type: 'user_token',
  accessToken: 'token',
  user: { id: 'user-123', email: 'someone@example.com' },
  accounts: []
}
const ACCOUNT: AuthProps = {
  type: 'account_token',
  accessToken: 'token',
  account: { id: 'acc-456', name: 'Acc' }
}

/** Run `body` with `API_REQUEST_CALLER_KEY` set to `secret`, or unset for `undefined`. */
async function withCallerSecret(secret: string | undefined, body: () => Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(env, 'API_REQUEST_CALLER_KEY')
  Object.defineProperty(env, 'API_REQUEST_CALLER_KEY', { value: secret, configurable: true })
  try {
    await body()
  } finally {
    if (previous) {
      Object.defineProperty(env, 'API_REQUEST_CALLER_KEY', previous)
    } else {
      Reflect.deleteProperty(env, 'API_REQUEST_CALLER_KEY')
    }
  }
}

const ANSWERED = { status: 200, notSent: false, arrivedAt: 1_250, answeredAt: 1_300 }

beforeEach(async () => {
  await seedSpec(
    {
      '/zones/{zone_id}/dnssec': { get: { summary: 'DNSSEC', 'x-api-token-group': ['DNS Read'] } },
      '/accounts/{account_id}/d1/database': {
        get: { summary: 'List D1', 'x-api-token-group': ['D1 Read'] }
      },
      '/zones/{zone_id}': { get: { summary: 'Zone details', 'x-api-token-group': ['Zone Read'] } },
      '/accounts/{account_id}/r2/buckets/{bucket_name}/objects/{object_key}': {
        get: { summary: 'Get object', 'x-api-token-group': ['Workers R2 Storage Read'] }
      },
      '/accounts/{account_id}/ai/run/{model_name}': {
        post: { summary: 'Run model', 'x-api-token-group': ['Workers AI Read'] }
      }
    },
    ['dns']
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearSpec()
})

describe('apiRequestRow', () => {
  it('describes a request by its template, never its path', () => {
    const row = apiRequestRow(
      RUN,
      { method: 'get', apiPath: '/zones/023e105f4ecef8ad9ca31a8372d0c353/dnssec' },
      ANSWERED
    )

    expect(row).toEqual({
      v: 1,
      ts: '1970-01-01T00:00:01.250Z',
      run_id: 'run-1',
      run_kind: 'execute',
      caller: 'c0ffee',
      t_ms: 250,
      method: 'GET',
      template: '/zones/{zone_id}/dnssec',
      product: 'dnssec',
      status: 200,
      not_sent: false,
      error_kind: '',
      duration_ms: 50,
      harness: 'claude-code',
      harness_version: '2.1.0',
      user_agent: 'claude-code/2.1.0',
      protocol: '2026-07-28',
      tool_mode: 'codemode',
      connection: 'oauth',
      server_version: '0.1.0'
    })
    expect(JSON.stringify(row)).not.toContain('023e105f')
  })

  it('records (unmatched) for a path the spec lacks, and for a URL outside the API base', () => {
    const lookedUp = apiRequestRow(RUN, { method: 'GET', apiPath: '/nothing/here' }, ANSWERED)
    const unknown = apiRequestRow(RUN, { method: 'GET', apiPath: undefined }, ANSWERED)

    for (const row of [lookedUp, unknown]) {
      expect(row.template).toBe(UNMATCHED_TEMPLATE)
      expect(row.product).toBe(UNMATCHED_TEMPLATE)
    }
  })

  it('records the GraphQL Analytics API, which the spec lacks, as /graphql', () => {
    const row = apiRequestRow(RUN, { method: 'POST', apiPath: '/graphql' }, ANSWERED)

    expect(row.template).toBe('/graphql')
    expect(row.product).toBe('graphql')
  })

  it('matches an R2 object key or a Workers AI model name that contains slashes', () => {
    const object = apiRequestRow(
      RUN,
      {
        method: 'GET',
        apiPath: '/accounts/acc123/r2/buckets/my-bucket/objects/live/2026/12/04/file.json'
      },
      ANSWERED
    )
    const model = apiRequestRow(
      RUN,
      { method: 'POST', apiPath: '/accounts/acc123/ai/run/@cf/meta/llama-3.1-8b-instruct' },
      ANSWERED
    )

    expect(object.template).toBe(
      '/accounts/{account_id}/r2/buckets/{bucket_name}/objects/{object_key}'
    )
    expect(model.template).toBe('/accounts/{account_id}/ai/run/{model_name}')
    for (const secret of ['acc123', 'my-bucket', 'live', 'file.json', 'llama']) {
      expect(JSON.stringify([object, model])).not.toContain(secret)
    }
  })

  it('leaves a slashed path (unmatched) when its template does not list the method', () => {
    // The Workers AI run template lists only POST.
    const row = apiRequestRow(
      RUN,
      { method: 'GET', apiPath: '/accounts/acc123/ai/run/@cf/meta/llama-3.1-8b-instruct' },
      ANSWERED
    )

    expect(row.template).toBe(UNMATCHED_TEMPLATE)
  })

  it('matches /graphql and a slashed path with a trailing slash', () => {
    const graphql = apiRequestRow(RUN, { method: 'POST', apiPath: '/graphql/' }, ANSWERED)
    const model = apiRequestRow(
      RUN,
      { method: 'POST', apiPath: '/accounts/acc123/ai/run/@cf/meta/llama-3.1-8b-instruct/' },
      ANSWERED
    )

    expect(graphql.template).toBe('/graphql')
    expect(model.template).toBe('/accounts/{account_id}/ai/run/{model_name}')
  })

  it('does not let any other trailing parameter swallow extra segments', () => {
    const row = apiRequestRow(RUN, { method: 'GET', apiPath: '/zones/abc/junk/more' }, ANSWERED)

    expect(row.template).toBe(UNMATCHED_TEMPLATE)
  })

  it("uses the caller's template as it is", () => {
    const row = apiRequestRow(
      RUN,
      { method: 'GET', template: '/accounts/{account_id}/d1/database' },
      ANSWERED
    )

    expect(row).toMatchObject({ template: '/accounts/{account_id}/d1/database', product: 'd1' })
  })

  it('names an empty client with empty strings, not nulls', () => {
    const row = apiRequestRow(
      { ...RUN, client: { protocol: '2025', mode: 'direct', connection: 'direct' } },
      { method: 'GET', template: '/zones' },
      ANSWERED
    )

    expect(row).toMatchObject({ harness: '', harness_version: '', user_agent: '' })
  })

  it.each([
    [200, ''],
    [404, 'api_4xx'],
    [429, 'rate_limited'],
    [503, 'api_5xx']
  ])('classifies status %i as %j when the host named no kind', (status, kind) => {
    const row = apiRequestRow(RUN, { method: 'GET', template: '/zones' }, { ...ANSWERED, status })

    expect(row.error_kind).toBe(kind)
  })

  it('prefers the kind the host named', () => {
    const row = apiRequestRow(
      RUN,
      { method: 'GET', template: '/zones' },
      { ...ANSWERED, status: 403, errorKind: 'refused_missing_scope' }
    )

    expect(row.error_kind).toBe('refused_missing_scope')
  })

  it('records status 0 for a request that was not sent, whatever status the host made up', () => {
    const notSent = { ...ANSWERED, status: 403, notSent: true }

    const named = apiRequestRow(
      RUN,
      { method: 'GET', template: '/zones' },
      { ...notSent, errorKind: 'policy_refused' }
    )
    const unnamed = apiRequestRow(RUN, { method: 'GET', template: '/zones' }, notSent)

    expect(named).toMatchObject({ status: 0, not_sent: true, error_kind: 'policy_refused' })
    expect(unnamed).toMatchObject({ status: 0, not_sent: true, error_kind: 'api_4xx' })
  })

  it('has exactly the stream schema fields', () => {
    const row = apiRequestRow(RUN, { method: 'GET', template: '/zones' }, ANSWERED)

    expect(Object.keys(row)).toEqual(schema.fields.map(({ name }) => name))
  })
})

describe('outcomeOf', () => {
  it('reads the headers GlobalOutbound sets on a refusal it made itself', () => {
    const response = new Response('no', {
      status: 403,
      headers: { [NOT_SENT_HEADER]: '1', [ERROR_KIND_HEADER]: 'policy_refused' }
    })

    expect(outcomeOf(response, 10, 20)).toEqual({
      status: 403,
      notSent: true,
      errorKind: 'policy_refused',
      arrivedAt: 10,
      answeredAt: 20
    })
  })

  it('drops a kind it does not know', () => {
    const response = new Response('no', {
      status: 403,
      headers: { [ERROR_KIND_HEADER]: 'free-text' }
    })

    expect(outcomeOf(response, 10, 20)).not.toHaveProperty('errorKind')
  })
})

describe('apiPathOf', () => {
  it.each([
    [`${API_BASE}/zones/abc/dnssec?x=1`, '/zones/abc/dnssec'],
    [`${API_BASE}/`, '/'],
    [API_BASE, ''],
    ['https://example.com/client/v4/zones', undefined],
    ['https://api.cloudflare.com/other', undefined],
    ['https://api.cloudflare.com/client/v4evil/zones', undefined]
  ])('%s -> %j', (url, path) => {
    expect(apiPathOf(url, API_BASE)).toBe(path)
  })
})

describe('recordApiRequest', () => {
  const row = apiRequestRow(RUN, { method: 'GET', template: '/zones' }, ANSWERED)

  it('sends one row in the background', async () => {
    const waited: Array<Promise<unknown>> = []
    const send = vi.fn(async (_rows: Array<ApiRequestRow>) => {})

    recordApiRequest({ waitUntil: (promise) => waited.push(promise) }, { send }, () => row)
    await Promise.all(waited)

    expect(waited).toHaveLength(1)
    expect(send).toHaveBeenCalledExactlyOnceWith([row])
  })

  it('does nothing without a sink, and builds no row', () => {
    const waitUntil = vi.fn()
    const buildRow = vi.fn(() => row)

    expect(() => recordApiRequest({ waitUntil }, undefined, buildRow)).not.toThrow()
    expect(buildRow).not.toHaveBeenCalled()
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('logs a failed send by metadata only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const waited: Array<Promise<unknown>> = []
    const send = vi.fn(async () => {
      throw new Error('boom /zones/secret-id')
    })

    recordApiRequest({ waitUntil: (promise) => waited.push(promise) }, { send }, () => row)
    await expect(Promise.all(waited)).resolves.toBeDefined()

    const logged = warn.mock.calls.flat().join(' ')
    expect(JSON.parse(logged)).toEqual({
      message: 'api_request_record_failed',
      stage: 'send',
      error: 'Error',
      run_id: row.run_id,
      run_kind: row.run_kind,
      method: 'GET',
      template: '/zones'
    })
    expect(logged).not.toContain('boom')
    expect(logged).not.toContain('secret-id')
  })

  it('survives a sink that throws at once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const waited: Array<Promise<unknown>> = []
    const send = () => {
      throw new Error('sync')
    }

    expect(() =>
      recordApiRequest({ waitUntil: (promise) => waited.push(promise) }, { send }, () => row)
    ).not.toThrow()
    await expect(Promise.all(waited)).resolves.toBeDefined()
  })
})

describe('recordApiRequest when the row cannot be built', () => {
  it('sends nothing and logs the error name only', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const send = vi.fn(async (_rows: Array<ApiRequestRow>) => {})
    const waitUntil = vi.fn()

    expect(() =>
      recordApiRequest({ waitUntil }, { send }, () => {
        throw new TypeError('/zones/secret-id')
      })
    ).not.toThrow()

    expect(send).not.toHaveBeenCalled()
    expect(waitUntil).not.toHaveBeenCalled()
    const logged = warn.mock.calls.flat().join(' ')
    expect(JSON.parse(logged)).toEqual({
      message: 'api_request_record_failed',
      stage: 'build',
      error: 'TypeError'
    })
    expect(logged).not.toContain('secret-id')
  })
})

describe('startApiRun', () => {
  it('gives each run its own ID, and the caller key of its credential', async () => {
    await withCallerSecret('test-secret', async () => {
      const first = await startApiRun('direct', RUN.client, USER)
      const second = await startApiRun('direct', RUN.client, USER)

      expect(first.id).not.toBe(second.id)
      expect(first).toMatchObject({ kind: 'direct', client: RUN.client })
      expect(first.caller).toBe(await callerKeyOf(USER))
      expect(second.caller).toBe(first.caller)
    })
  })
})

describe('callerKeyOf', () => {
  it('is 32 hex characters, the same for one credential, and holds no ID', async () => {
    await withCallerSecret('test-secret', async () => {
      const user = await callerKeyOf(USER)
      const account = await callerKeyOf(ACCOUNT)

      expect(user).toMatch(/^[0-9a-f]{32}$/)
      expect(await callerKeyOf({ ...USER, accessToken: 'refreshed' })).toBe(user)
      expect(account).not.toBe(user)
      for (const id of ['user-123', 'acc-456']) {
        expect(user + account).not.toContain(id)
      }
    })
  })

  it('changes with the secret', async () => {
    let first = ''
    await withCallerSecret('one', async () => {
      first = await callerKeyOf(USER)
    })
    await withCallerSecret('two', async () => {
      expect(await callerKeyOf(USER)).not.toBe(first)
    })
  })

  it('is empty while the secret is unset', async () => {
    await withCallerSecret(undefined, async () => {
      expect(await callerKeyOf(USER)).toBe('')
    })
  })
})
