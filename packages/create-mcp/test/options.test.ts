import { describe, expect, it } from 'vitest'
import { parseCommand } from '../src/args.js'
import {
  detectPackageManager,
  nameFromDirectory,
  nameProblem,
  parseScopes,
  resolveAgentOptions
} from '../src/options.js'

describe('parseCommand', () => {
  it('reads the directory and every flag', () => {
    const command = parseCommand([
      'acme',
      '--agent',
      '--json',
      '--openapi',
      './openapi.yaml',
      '--base-url',
      'https://api.acme.com',
      '--auth',
      'oauth',
      '--oauth-authorize-url',
      'https://auth.acme.com/authorize',
      '--oauth-token-url',
      'https://auth.acme.com/token',
      '--oauth-scopes',
      'read,write',
      '--name',
      'acme-mcp',
      '--package-manager',
      'npm',
      '--no-install',
      '--force'
    ])
    expect(command).toEqual({
      agent: true,
      json: true,
      help: false,
      version: false,
      flags: {
        directory: 'acme',
        openapi: './openapi.yaml',
        baseUrl: 'https://api.acme.com',
        auth: 'oauth',
        oauthAuthorizeUrl: 'https://auth.acme.com/authorize',
        oauthTokenUrl: 'https://auth.acme.com/token',
        oauthScopes: 'read,write',
        name: 'acme-mcp',
        packageManager: 'npm',
        install: false,
        force: true
      }
    })
  })

  it('refuses unknown flags and a second directory', () => {
    expect(() => parseCommand(['--opnapi', 'x'])).toThrow(/opnapi/)
    expect(() => parseCommand(['one', 'two'])).toThrow('Pass one directory')
  })
})

describe('resolveAgentOptions', () => {
  it('requires the directory, --openapi and --auth', () => {
    const resolution = resolveAgentOptions({}, undefined)
    expect(resolution.ok).toBe(false)
    expect(!resolution.ok && resolution.problems).toEqual([
      'Pass the directory to create, such as `my-mcp-server`',
      '--openapi is required: a path or URL of an OpenAPI 3.x or Swagger 2.0 document, or `none`',
      '--auth is required: one of none, oauth, bearer'
    ])
  })

  it('fills in the rest', () => {
    const resolution = resolveAgentOptions(
      { directory: 'apps/Acme MCP', openapi: 'none', auth: 'none' },
      'npm/11.0.0 node/v24.0.0'
    )
    expect(resolution).toEqual({
      ok: true,
      options: {
        directory: 'apps/Acme MCP',
        name: 'acme-mcp',
        openapi: undefined,
        baseUrl: undefined,
        auth: 'none',
        oauth: undefined,
        packageManager: 'npm',
        install: true,
        force: false
      }
    })
  })

  it('keeps the OAuth settings for the oauth flow', () => {
    const resolution = resolveAgentOptions(
      { directory: 'acme', openapi: 'none', auth: 'oauth', oauthScopes: 'read, write read' },
      undefined
    )
    expect(resolution.ok && resolution.options.oauth).toEqual({
      authorizeUrl: undefined,
      tokenUrl: undefined,
      scopes: ['read', 'write']
    })
  })

  it('names every invalid value', () => {
    const resolution = resolveAgentOptions(
      {
        directory: 'acme',
        openapi: 'ftp://example.com/openapi.yaml',
        auth: 'basic',
        name: 'Acme',
        packageManager: 'deno',
        baseUrl: 'api.acme.com',
        oauthScopes: 'read'
      },
      undefined
    )
    expect(!resolution.ok && resolution.problems).toEqual([
      '--name Acme: Use 1-63 lowercase letters, digits and dashes, starting and ending with a letter or digit',
      '--auth basic: use one of none, oauth, bearer',
      '--package-manager deno: use one of pnpm, npm, yarn, bun',
      '--base-url: api.acme.com is not a URL',
      '--oauth-* flags need --auth oauth'
    ])
  })
})

describe('names', () => {
  it('derives a Worker name from the directory', () => {
    expect(nameFromDirectory('./My_Server')).toBe('my-server')
    expect(nameFromDirectory('/tmp/---')).toBe('mcp-server')
    expect(nameFromDirectory(`/tmp/${'a'.repeat(70)}`)).toHaveLength(63)
  })

  it('checks Worker names', () => {
    expect(nameProblem('acme-mcp')).toBeUndefined()
    expect(nameProblem('-acme')).toBeDefined()
    expect(nameProblem('acme_mcp')).toBeDefined()
  })
})

describe('detectPackageManager', () => {
  it('reads npm_config_user_agent', () => {
    expect(detectPackageManager('pnpm/11.0.0 npm/? node/v24.0.0')).toBe('pnpm')
    expect(detectPackageManager('yarn/4.0.0 npm/? node/v24.0.0')).toBe('yarn')
    expect(detectPackageManager('bun/1.3.0')).toBe('bun')
    expect(detectPackageManager(undefined)).toBe('pnpm')
    expect(detectPackageManager('deno/2.0.0')).toBe('pnpm')
  })
})

describe('parseScopes', () => {
  it('splits on commas and spaces', () => {
    expect(parseScopes('read, write  admin,')).toEqual(['read', 'write', 'admin'])
    expect(parseScopes(undefined)).toEqual([])
  })
})
