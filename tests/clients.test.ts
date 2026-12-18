import { describe, expect, it, vi } from 'vitest'
import { identifyClient, refusalClientFor, SPEC_BEHAVIOR } from '../src/clients'

const noRedirectUris = () => Promise.resolve([])
const CHATGPT = { id: 'chatgpt', behavior: { scopeChallenge: 'tool', eventErrorCodes: 'draft' } }

describe('identifyClient', () => {
  it('recognises Codex by its Client ID Metadata Document without reading redirect URIs', async () => {
    const redirectUris = vi.fn(noRedirectUris)
    const client = await identifyClient({
      clientId: 'https://chatgpt.com/oauth/codex/client.json',
      redirectUris
    })

    expect(client).toEqual({
      id: 'codex',
      behavior: { scopeChallenge: 'tool', eventErrorCodes: 'spec' }
    })
    expect(redirectUris).not.toHaveBeenCalled()
  })

  it('recognises the ChatGPT connector by its Client ID Metadata Document without reading redirect URIs', async () => {
    const redirectUris = vi.fn(noRedirectUris)
    const client = await identifyClient({
      clientId: 'https://chatgpt.com/oauth/client.json',
      redirectUris
    })

    expect(client).toEqual(CHATGPT)
    expect(redirectUris).not.toHaveBeenCalled()
  })

  it('recognises a per-connection ChatGPT Client ID Metadata Document without reading redirect URIs', async () => {
    const redirectUris = vi.fn(noRedirectUris)
    const client = await identifyClient({
      clientId: 'https://chatgpt.com/oauth/1a2b3c4d/client.json',
      redirectUris
    })

    expect(client).toEqual(CHATGPT)
    expect(redirectUris).not.toHaveBeenCalled()
  })

  it.each([
    'https://chatgpt.com/oauth/1a2b3c4d/client.json?redirect=x',
    'https://chatgpt.com/oauth/1a2b3c4d/extra/client.json',
    'https://chatgpt.com.evil.example/oauth/1a2b3c4d/client.json',
    'http://chatgpt.com/oauth/1a2b3c4d/client.json'
  ])('does not treat %s as ChatGPT', async (clientId) => {
    const client = await identifyClient({ clientId, redirectUris: noRedirectUris })

    expect(client).toEqual({ id: undefined, behavior: SPEC_BEHAVIOR })
  })

  it('gives any other metadata document client the spec behavior without reading redirect URIs', async () => {
    const redirectUris = vi.fn(noRedirectUris)
    const client = await identifyClient({
      clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
      redirectUris
    })

    expect(client).toEqual({ id: undefined, behavior: SPEC_BEHAVIOR })
    expect(redirectUris).not.toHaveBeenCalled()
  })

  it('recognises a registered ChatGPT connector by its redirect URI', async () => {
    const client = await identifyClient({
      clientId: 'registered-client',
      redirectUris: () => Promise.resolve(['https://chatgpt.com/connector_platform_oauth_redirect'])
    })

    expect(client).toEqual(CHATGPT)
  })

  it('gives other registered clients the spec behavior', async () => {
    const client = await identifyClient({
      clientId: 'registered-client',
      redirectUris: () =>
        Promise.resolve(['https://app.example.com/cb', 'https://chatgpt.com.evil.example/cb'])
    })

    expect(client).toEqual({ id: undefined, behavior: SPEC_BEHAVIOR })
  })

  it('falls back to the spec behavior when the redirect URIs cannot be read', async () => {
    const client = await identifyClient({
      clientId: 'registered-client',
      redirectUris: () => Promise.reject(new Error('KV unavailable'))
    })

    expect(client.behavior).toEqual(SPEC_BEHAVIOR)
  })
})

describe('refusalClientFor', () => {
  it.each([
    [{ knownId: 'chatgpt' }, 'chatgpt'],
    [{ knownId: 'codex' }, 'codex'],
    [{ clientId: 'https://chatgpt.com/oauth/client.json' }, 'chatgpt'],
    [{ clientId: 'https://chatgpt.com/oauth/1a2b3c4d/client.json' }, 'chatgpt'],
    [{ clientId: 'https://chatgpt.com/oauth/codex/client.json' }, 'codex'],
    [{ clientId: 'https://claude.ai/oauth/claude-code-client-metadata' }, 'claude'],
    [{ clientName: 'openai-mcp' }, 'chatgpt'],
    [{ clientName: 'openai-mcp (ChatGPT)' }, 'chatgpt'],
    [{ clientName: 'openai-mcp (Codex)' }, 'codex'],
    [{ clientName: 'codex-mcp-client' }, 'codex'],
    [{ clientName: 'claude-code' }, 'claude'],
    [{ clientName: 'Anthropic/ClaudeAI' }, 'claude'],
    [{ clientName: 'Claude-User' }, 'claude'],
    [{ clientName: 'Cursor' }, 'other'],
    [{ clientId: 'http://claude.ai/oauth/client.json' }, 'other'],
    [{}, 'other']
  ] as const)('maps %j to %s', (input, expected) => {
    expect(refusalClientFor(input)).toBe(expected)
  })
})
