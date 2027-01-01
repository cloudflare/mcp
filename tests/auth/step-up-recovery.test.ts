import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_SCOPES, SCOPE_TEMPLATES } from '../../src/auth/scopes'
import {
  REFUSAL_WINDOW_MS,
  buildAuthUserGrant,
  classifyGrantKind,
  computeAddedScopes,
  formatScopeSummary,
  matchRecentRefusal,
  recordRecentRefusal,
  resolveGrantMetrics
} from '../../src/auth/step-up-recovery'
import { API_BASE, cfError } from '../helpers/cloudflare-api'
import { clearKv } from '../helpers/kv'
import { modernMcpRequest } from '../helpers/mcp'
import { connectWithOAuth } from '../helpers/oauth'
import { clearSpec, seedSpec } from '../helpers/spec'
import { server } from '../setup/msw'

const ZONE_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const DNS_PATH = `/zones/${ZONE_ID}/dns_records`
const GET_DNS = `async () => cloudflare.request({ method: "GET", path: "${DNS_PATH}" })`
const BASELINE = ['user:read', 'account:read']
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'

describe('classifyGrantKind', () => {
  it('classifies built-in templates and custom scope sets', () => {
    expect(classifyGrantKind(SCOPE_TEMPLATES.minimal.scopes)).toBe('minimal')
    expect(classifyGrantKind(BASELINE)).toBe('minimal')
    expect(classifyGrantKind(SCOPE_TEMPLATES['read-only'].scopes)).toBe('read-only')
    expect(classifyGrantKind(SCOPE_TEMPLATES['full-access'].scopes)).toBe('full-access')
    expect(classifyGrantKind([...REQUIRED_SCOPES, 'dns.read'])).toBe('custom')
  })
})

describe('computeAddedScopes and formatScopeSummary', () => {
  it('returns sorted unique scopes absent from the baseline, excluding offline_access', () => {
    expect(
      computeAddedScopes(
        ['user:read', 'account:read', 'offline_access', 'zone.read', 'dns.read', 'dns.read'],
        ['user:read', 'account:read']
      )
    ).toEqual(['dns.read', 'zone.read'])
  })

  it('keeps whole scope names and appends +N when over the character budget', () => {
    const many = Array.from({ length: 20 }, (_, i) => `product-${String(i).padStart(2, '0')}.read`)
    const summary = formatScopeSummary(many, 48)!

    expect(summary.length).toBeLessThanOrEqual(48)
    expect(summary).toMatch(/,\+\d+$/)
    expect(summary.startsWith('product-00.read,')).toBe(true)
  })
})

describe('matchRecentRefusal and buildAuthUserGrant', () => {
  const now = 1_700_000_000_000

  it('prefers exact clientIdHash, then knownClient, then normalized name, without crossing known clients', () => {
    const refusals = [
      {
        at: now - 30_000,
        client: 'openai-mcp',
        knownClient: 'chatgpt',
        clientIdHash: 'hash-chatgpt-1',
        missingScopes: ['page.read'],
        heldScopes: BASELINE,
        delivery: 'tool' as const
      },
      {
        at: now - 60_000,
        client: 'claude-code',
        clientIdHash: 'hash-claude-1',
        missingScopes: ['dns.read'],
        heldScopes: BASELINE,
        delivery: 'http' as const
      }
    ]

    // Per-connection CIMD or re-added ChatGPT connector gets a new clientIdHash but keeps knownClient.
    expect(
      matchRecentRefusal(refusals, {
        clientIdHash: 'hash-chatgpt-2',
        knownClient: 'chatgpt',
        now
      })?.match.missingScopes
    ).toEqual(['page.read'])

    // Codex callback must not match ChatGPT's or Claude Code's refusal.
    expect(
      matchRecentRefusal(refusals, {
        clientIdHash: 'hash-codex-1',
        knownClient: 'codex',
        now
      })
    ).toBeUndefined()

    // Unrelated client with no matching identity must not consume another client's refusal.
    expect(
      matchRecentRefusal(refusals, {
        clientIdHash: 'hash-cursor-1',
        oauthClientName: 'Cursor',
        now
      })
    ).toBeUndefined()

    // Normalized name matches "Claude Code" to "claude-code" even after DCR re-registration.
    expect(
      matchRecentRefusal(refusals, {
        clientIdHash: 'hash-claude-2',
        oauthClientName: 'Claude Code',
        now
      })?.match.missingScopes
    ).toEqual(['dns.read'])

    // Client family matches Anthropic/ClaudeAI refusal to Claude OAuth clientName.
    expect(
      matchRecentRefusal(
        [
          {
            at: now - 20_000,
            client: 'Anthropic/ClaudeAI',
            clientIdHash: 'hash-claude-web-1',
            missingScopes: ['zone.read'],
            heldScopes: BASELINE,
            delivery: 'http' as const
          }
        ],
        {
          clientIdHash: 'hash-claude-web-2',
          oauthClientName: 'Claude',
          now
        }
      )?.match.missingScopes
    ).toEqual(['zone.read'])
  })

  it('ignores refusals outside the 15-minute window', () => {
    const expired = [
      {
        at: now - REFUSAL_WINDOW_MS - 1,
        client: 'claude-code',
        clientIdHash: 'hash-1',
        missingScopes: ['dns.read'],
        heldScopes: BASELINE,
        delivery: 'http' as const
      }
    ]
    expect(matchRecentRefusal(expired, { clientIdHash: 'hash-1', now })).toBeUndefined()
  })

  it('reports recovered vs not_recovered and counts scopes added relative to the refused grant', () => {
    const refusal = {
      at: now - 45_000,
      client: 'openai-mcp',
      knownClient: 'chatgpt',
      clientIdHash: 'hash-1',
      missingScopes: ['page.read'],
      heldScopes: [...BASELINE, 'dns.read'],
      delivery: 'tool' as const
    }

    const recovered = buildAuthUserGrant({
      oauthClient: 'chatgpt',
      grantedScopes: [...BASELINE, 'dns.read', 'page.read', 'offline_access'],
      refusal,
      now
    })
    expect(recovered).toEqual({
      client: 'chatgpt',
      grantKind: 'custom',
      addedScopes: 'page.read',
      recovery: 'recovered',
      refusalClient: 'openai-mcp',
      refusalScope: 'page.read',
      challengeDelivery: 'tool',
      grantedScopeCount: 4,
      addedScopeCount: 1,
      recoverySeconds: 45
    })

    const looped = buildAuthUserGrant({
      oauthClient: 'chatgpt',
      grantedScopes: [...BASELINE, 'offline_access'],
      refusal,
      now
    })
    expect(looped).toMatchObject({
      grantKind: 'minimal',
      addedScopes: undefined,
      addedScopeCount: 0,
      recovery: 'not_recovered',
      refusalClient: 'openai-mcp',
      refusalScope: 'page.read',
      recoverySeconds: 45
    })
  })
})

describe('step-up recovery tracking in KV and through the real worker', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    await clearKv(env.OAUTH_KV)
    await clearSpec()
  })

  it('keeps an unresolved refusal until a later grant satisfies it, then clears it', async () => {
    const t0 = 1_700_000_000_000
    await recordRecentRefusal(env.OAUTH_KV, {
      userId: 'user-1',
      clientId: 'https://chatgpt.com/oauth/client.json',
      client: 'openai-mcp',
      knownClient: 'chatgpt',
      missingScopes: ['page.read'],
      heldScopes: BASELINE,
      delivery: 'tool',
      now: t0
    })

    // First reconnect lands on Minimal again: recorded as not_recovered and refusal stays linkable.
    const first = await resolveGrantMetrics({
      kv: env.OAUTH_KV,
      userId: 'user-1',
      clientId: 'https://chatgpt.com/oauth/client.json',
      redirectUri: CHATGPT_REDIRECT,
      grantedScopes: [...REQUIRED_SCOPES],
      lookupClient: async () => ({ clientName: 'ChatGPT', redirectUris: [CHATGPT_REDIRECT] }),
      now: t0 + 30_000
    })
    expect(first.recovery).toBe('not_recovered')
    expect(first.addedScopeCount).toBe(0)

    // Second reconnect chooses Read only (includes page.read): recovered, and clears the refusal.
    const second = await resolveGrantMetrics({
      kv: env.OAUTH_KV,
      userId: 'user-1',
      clientId: 'https://chatgpt.com/oauth/client.json',
      redirectUri: CHATGPT_REDIRECT,
      grantedScopes: [...SCOPE_TEMPLATES['read-only'].scopes],
      lookupClient: async () => ({ clientName: 'ChatGPT', redirectUris: [CHATGPT_REDIRECT] }),
      now: t0 + 90_000
    })
    expect(second.recovery).toBe('recovered')
    expect(second.grantKind).toBe('read-only')
    expect(second.recoverySeconds).toBe(90)

    // Third unrelated sign-in is not double-counted as a second recovery.
    const third = await resolveGrantMetrics({
      kv: env.OAUTH_KV,
      userId: 'user-1',
      clientId: 'https://chatgpt.com/oauth/client.json',
      redirectUri: CHATGPT_REDIRECT,
      grantedScopes: [...SCOPE_TEMPLATES['read-only'].scopes],
      lookupClient: async () => ({ clientName: 'ChatGPT', redirectUris: [CHATGPT_REDIRECT] }),
      now: t0 + 120_000
    })
    expect(third.recovery).toBe('none')
  })

  it('does not let an unrelated client consume another client’s pending refusal', async () => {
    const t0 = 1_700_000_000_000
    await recordRecentRefusal(env.OAUTH_KV, {
      userId: 'user-1',
      clientId: 'claude-client-id',
      client: 'claude-code',
      missingScopes: ['dns.read'],
      heldScopes: BASELINE,
      delivery: 'http',
      now: t0
    })

    // Codex signs in with Full access: must not match or delete Claude Code's pending refusal.
    const codexGrant = await resolveGrantMetrics({
      kv: env.OAUTH_KV,
      userId: 'user-1',
      clientId: 'https://chatgpt.com/oauth/codex/client.json',
      redirectUri: 'http://localhost:1455/auth/callback',
      grantedScopes: [...SCOPE_TEMPLATES['full-access'].scopes],
      lookupClient: async () => ({ clientName: 'Codex', redirectUris: [] }),
      now: t0 + 15_000
    })
    expect(codexGrant.recovery).toBe('none')

    // Claude Code's refusal is still intact and matches Claude Code's own callback.
    const claudeGrant = await resolveGrantMetrics({
      kv: env.OAUTH_KV,
      userId: 'user-1',
      clientId: 'claude-client-id',
      redirectUri: 'http://localhost:8080/cb',
      grantedScopes: [...BASELINE, 'dns.read'],
      lookupClient: async () => ({ clientName: 'Claude Code', redirectUris: [] }),
      now: t0 + 30_000
    })
    expect(claudeGrant.recovery).toBe('recovered')
    expect(claudeGrant.refusalClient).toBe('claude-code')
  })

  it('links a refused execute call to the follow-up OAuth callback in auth_user metrics', async () => {
    await seedSpec(
      {
        '/zones/{zone_id}/dns_records': {
          get: {
            summary: 'List DNS Records',
            'x-api-token-group': ['DNS Read', 'DNS Write'],
            parameters: [{ name: 'zone_id', in: 'path', required: true }]
          }
        }
      },
      ['dns']
    )
    server.use(
      http.get(`${API_BASE}${DNS_PATH}`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )

    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const authUserEvents = () =>
      (writeSpy.mock.calls as unknown[][])
        .map(
          (args) =>
            args[0] as { indexes?: string[]; blobs?: Array<string | null>; doubles?: number[] }
        )
        .filter((dp) => dp?.indexes?.[0] === 'auth_user')

    // 1. Initial Minimal sign-in for ChatGPT (no prior refusal).
    const initialToken = await connectWithOAuth(BASELINE, undefined, undefined, CHATGPT_REDIRECT)
    const initialAuth = authUserEvents().at(-1)!
    expect(initialAuth.blobs?.slice(4)).toEqual([
      'chatgpt',
      'minimal',
      null,
      'none',
      null,
      null,
      null
    ])
    expect(initialAuth.doubles).toEqual([2, 0, 0])

    // 2. Execute hits a missing-scope refusal -> tool challenge delivered -> refusal recorded in KV.
    const refused = await exports.default.fetch(
      modernMcpRequest(initialToken, 'tools/call', {
        name: 'execute',
        arguments: { code: GET_DNS }
      })
    )
    expect(refused.status).toBe(200)

    // 3. User reconnects with Minimal again -> not_recovered.
    await connectWithOAuth(BASELINE, undefined, undefined, CHATGPT_REDIRECT)
    const loopedAuth = authUserEvents().at(-1)!
    expect(loopedAuth.blobs?.slice(4)).toEqual([
      'chatgpt',
      'minimal',
      null,
      'not_recovered',
      'cloudflare-mcp-tests',
      'dns.read',
      'tool'
    ])
    expect(loopedAuth.doubles?.slice(0, 2)).toEqual([2, 0])

    // 4. User reconnects and grants dns.read -> recovered, adding 1 scope.
    await connectWithOAuth([...BASELINE, 'dns.read'], undefined, undefined, CHATGPT_REDIRECT)
    const recoveredAuth = authUserEvents().at(-1)!
    expect(recoveredAuth.blobs?.slice(4)).toEqual([
      'chatgpt',
      'custom',
      'dns.read',
      'recovered',
      'cloudflare-mcp-tests',
      'dns.read',
      'tool'
    ])
    expect(recoveredAuth.doubles?.slice(0, 2)).toEqual([3, 1])
  })
})
