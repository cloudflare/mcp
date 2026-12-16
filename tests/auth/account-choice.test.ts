import { describe, expect, it } from 'vitest'
import type {
  ClientCapabilities,
  InputResponses,
  ServerContext
} from '@modelcontextprotocol/server'
import { REQUEST_STATE_OPTIONS, carriedAnswers, mintCarriedAnswers } from '../../src/ask-user'
import { accountChoice, askForAccount, carryAccount } from '../../src/auth/account-choice'
import { AUTH_PROPS_VERSION } from '../../src/auth/types'
import type { AuthProps } from '../../src/auth/types'

const ACCOUNTS = [
  { id: 'acct-1', name: 'Account 1' },
  { id: 'acct-2', name: 'Account 2' }
]

function userToken(overrides: Partial<Extract<AuthProps, { type: 'user_token' }>> = {}): AuthProps {
  return {
    type: 'user_token',
    accessToken: 't',
    user: { id: 'u1', email: 'u@example.com' },
    accounts: ACCOUNTS,
    version: AUTH_PROPS_VERSION,
    ...overrides
  }
}

const CAN_ASK = { elicitation: {} }

function context({
  capabilities = CAN_ASK,
  inputResponses,
  requestState
}: {
  capabilities?: Record<string, unknown>
  inputResponses?: Record<string, unknown>
  requestState?: unknown
} = {}): ServerContext {
  return {
    mcpReq: {
      envelope: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': capabilities
      },
      inputResponses,
      requestState: () => requestState
    }
  } as unknown as ServerContext
}

const answer = (accountId: string) => ({
  account: { action: 'accept', content: { account_id: accountId } }
})

describe('accountChoice', () => {
  it('is chosen from an accepted answer naming an offered account', () => {
    const ctx = context({ inputResponses: answer('acct-2') })
    expect(accountChoice(ctx, userToken(), 'execute')).toEqual({
      kind: 'chosen',
      accountId: 'acct-2'
    })
  })

  it.each([
    ['an account that was not offered', answer('acct-3')],
    ['no account', { account: { action: 'accept', content: {} } }],
    ['an account of the wrong type', { account: { action: 'accept', content: { account_id: 2 } } }],
    ['no answer', undefined],
    ['an answer to another question', { 'subscription:x': { action: 'accept', content: {} } }]
  ])('is unasked for %s', (_name, inputResponses) => {
    expect(accountChoice(context({ inputResponses }), userToken(), 'execute')).toEqual({
      kind: 'unasked'
    })
  })

  it('is unasked when the session has no list to offer', () => {
    const props = userToken({ accounts: [], accountCount: 137 })
    expect(accountChoice(context({ inputResponses: answer('acct-1') }), props, 'execute')).toEqual({
      kind: 'unasked'
    })
  })

  it.each(['decline', 'cancel'])('is declined when the user chose to %s', (action) => {
    const ctx = context({ inputResponses: { account: { action } } })
    expect(accountChoice(ctx, userToken(), 'execute')).toEqual({ kind: 'declined' })
  })

  describe('an account carried from an earlier round', () => {
    const carried = { subject: 'user:u1', tool: 'execute', accountId: 'acct-1' }

    it('counts for the same subject and tool, over an answer', () => {
      const ctx = context({ requestState: carried, inputResponses: answer('acct-2') })
      expect(accountChoice(ctx, userToken(), 'execute')).toEqual({
        kind: 'chosen',
        accountId: 'acct-1'
      })
    })

    it('does not count for another tool', () => {
      expect(accountChoice(context({ requestState: carried }), userToken(), 'd1_list')).toEqual({
        kind: 'unasked'
      })
    })

    it('does not count for another subject', () => {
      const other = userToken({ user: { id: 'u2', email: 'v@example.com' } })
      expect(accountChoice(context({ requestState: carried }), other, 'execute')).toEqual({
        kind: 'unasked'
      })
    })

    it('does not count once the session no longer offers that account', () => {
      const narrowed = userToken({
        accounts: [ACCOUNTS[1], { id: 'acct-3', name: 'Account 3' }]
      })
      expect(accountChoice(context({ requestState: carried }), narrowed, 'execute')).toEqual({
        kind: 'unasked'
      })
    })

    it('does not count when the session has no list to offer', () => {
      const props = userToken({ accounts: [], accountCount: 137 })
      expect(accountChoice(context({ requestState: carried }), props, 'execute')).toEqual({
        kind: 'unasked'
      })
    })

    it('does not count when it is not a carried account', () => {
      expect(accountChoice(context({ requestState: 'abc' }), userToken(), 'execute')).toEqual({
        kind: 'unasked'
      })
    })
  })
})

describe('askForAccount', () => {
  it('offers the accounts as a titled single select', async () => {
    const result = await askForAccount(context(), userToken(), 'Which account?')
    expect(result?.resultType).toBe('input_required')
    expect(result?.inputRequests?.account).toMatchObject({
      method: 'elicitation/create',
      params: {
        message: 'Which account?',
        requestedSchema: {
          type: 'object',
          required: ['account_id'],
          properties: {
            account_id: {
              type: 'string',
              title: 'Account',
              oneOf: [
                { const: 'acct-1', title: 'Account 1 (acct-1)' },
                { const: 'acct-2', title: 'Account 2 (acct-2)' }
              ]
            }
          }
        }
      }
    })
  })

  it('is undefined for a client that cannot show a form', async () => {
    expect(
      await askForAccount(context({ capabilities: {} }), userToken(), 'Which?')
    ).toBeUndefined()
    expect(
      await askForAccount(
        context({ capabilities: { elicitation: { url: {} } } }),
        userToken(),
        'Which?'
      )
    ).toBeUndefined()
  })

  it('is undefined for a 2025-era request', async () => {
    const ctx = { mcpReq: { envelope: undefined } } as unknown as ServerContext
    expect(await askForAccount(ctx, userToken(), 'Which?')).toBeUndefined()
  })

  it('is undefined when the account list is not known', async () => {
    const props = userToken({ accounts: [], accountCount: 137 })
    expect(await askForAccount(context(), props, 'Which?')).toBeUndefined()
  })

  it('is undefined when there is one account', async () => {
    expect(
      await askForAccount(context(), userToken({ accounts: ACCOUNTS.slice(0, 1) }), 'Which?')
    ).toBeUndefined()
  })
})

describe('carryAccount', () => {
  const ctx = context()

  it('carries only a chosen account', async () => {
    expect(await carryAccount({ kind: 'unasked' }, userToken(), 'execute')).toBeUndefined()
    expect(await carryAccount({ kind: 'declined' }, userToken(), 'execute')).toBeUndefined()
  })

  it('is verified by the SDK hook, and carries the subject, the tool and the account', async () => {
    const state = await carryAccount(
      { kind: 'chosen', accountId: 'acct-2' },
      userToken(),
      'execute'
    )
    expect(await REQUEST_STATE_OPTIONS.verify(state!, ctx)).toEqual({
      subject: 'user:u1',
      tool: 'execute',
      accountId: 'acct-2'
    })
  })

  it('is refused by the SDK hook once altered', async () => {
    const state = await mintCarriedAnswers({ subject: 'user:u1', tool: 'execute', accountId: 'a' })
    const [version, body, mac] = state.split('.')
    const forged = btoa(
      JSON.stringify({ p: { subject: 'user:u1', tool: 'execute', accountId: 'b' } })
    )
    await expect(REQUEST_STATE_OPTIONS.verify(`${version}.${forged}.${mac}`, ctx)).rejects.toThrow(
      /mac|malformed/
    )
    await expect(REQUEST_STATE_OPTIONS.verify(`${version}.${body}x.${mac}`, ctx)).rejects.toThrow(
      /mac|malformed/
    )
  })

  it('is read back only for the same subject and tool', async () => {
    const minted = { subject: 'user:u1', tool: 'execute', accountId: 'acct-1' }
    const verified = await REQUEST_STATE_OPTIONS.verify(await mintCarriedAnswers(minted), ctx)
    const carried = context({ requestState: verified })
    expect(carriedAnswers(carried, userToken(), 'execute')).toEqual(minted)
    expect(carriedAnswers(carried, userToken(), 'd1_list')).toBeUndefined()
  })
})
