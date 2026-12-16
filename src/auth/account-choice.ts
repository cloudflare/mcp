import { z } from 'zod'
import { inputRequired, inputResponse } from '@modelcontextprotocol/server'
import type { InputRequiredResult, ServerContext } from '@modelcontextprotocol/server'
import { canAskUser, carriedAnswers, mintCarriedAnswers } from '../ask-user'
import { choosableAccounts } from './account-access'
import { credentialSubject } from './types'
import type { AuthProps } from './types'

const ACCOUNT_INPUT_KEY = 'account'

/** What the user, or the call's own state, says about the account. */
export type AccountChoice =
  | { readonly kind: 'chosen'; readonly accountId: string }
  | { readonly kind: 'declined' }
  | { readonly kind: 'unasked' }

/** Why a call the user declined to pick an account for was not sent. */
export const ACCOUNT_DECLINED_HINT =
  'The user declined to choose an account, so nothing was sent. Do not ask again unless they change their mind.'

/** Why a program that had already changed something isn't rerun to ask for an account. */
export const UNSAFE_TO_ASK_ACCOUNT =
  'The user could be asked to choose an account, which reruns this program. Earlier requests in it may already have changed resources, so it was not rerun. Pass account_id instead.'

const Answer = z.object({ account_id: z.string() })

/**
 * The account for this call: one carried from an earlier round of it, else the
 * user's answer to the question. Either counts only while the session still
 * offers that account, since the session can narrow within a carried state's TTL.
 */
export function accountChoice(ctx: ServerContext, props: AuthProps, tool: string): AccountChoice {
  const offered = (accountId: string | undefined): accountId is string =>
    accountId !== undefined &&
    (choosableAccounts(props)?.some((account) => account.id === accountId) ?? false)
  const carried = carriedAnswers(ctx, props, tool)?.accountId
  if (offered(carried)) {
    return { kind: 'chosen', accountId: carried }
  }
  const answer = inputResponse(ctx.mcpReq.inputResponses, ACCOUNT_INPUT_KEY)
  if (answer.kind !== 'elicit') {
    return { kind: 'unasked' }
  }
  if (answer.action !== 'accept') {
    return { kind: 'declined' }
  }
  const accountId = Answer.safeParse(answer.content).data?.account_id
  return offered(accountId) ? { kind: 'chosen', accountId } : { kind: 'unasked' }
}

/**
 * The `input_required` result that asks the user to pick one of the session's
 * accounts, or `undefined` when they can't be asked: the client can't show a
 * form, the account list isn't known, or there is nothing to choose between.
 */
export async function askForAccount(
  ctx: ServerContext,
  props: AuthProps,
  message: string
): Promise<InputRequiredResult | undefined> {
  const accounts = choosableAccounts(props)
  if (!accounts || !canAskUser(ctx)) {
    return undefined
  }
  return inputRequired({
    inputRequests: {
      [ACCOUNT_INPUT_KEY]: inputRequired.elicit({
        message,
        requestedSchema: {
          type: 'object',
          required: ['account_id'],
          properties: {
            account_id: {
              type: 'string',
              title: 'Account',
              oneOf: accounts.map((account) => ({
                const: account.id,
                title: `${account.name} (${account.id})`
              }))
            }
          }
        }
      })
    }
  })
}

/** The `requestState` that carries a chosen account into the next round of this call, or `undefined` when none was chosen. */
export async function carryAccount(
  choice: AccountChoice,
  props: AuthProps,
  tool: string
): Promise<string | undefined> {
  return choice.kind === 'chosen'
    ? await mintCarriedAnswers({
        subject: credentialSubject(props),
        tool,
        accountId: choice.accountId
      })
    : undefined
}
