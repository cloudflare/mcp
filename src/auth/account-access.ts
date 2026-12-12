import { LEGACY_ACCOUNTS_PAGE_SIZE } from './types'
import type { AccountSchema, AuthProps } from './types'

/** Concise Code-Mode guidance for unresolved multi-account execution errors. */
export const ACCOUNT_DISCOVERY_GUIDANCE = 'Call GET /accounts to discover available accounts.'

/** How to find the accounts, stated as facts, for the `execute` tool description. */
export const ACCOUNT_DISCOVERY_DESCRIPTION =
  'GET /accounts lists the available accounts, paginated, and GET /accounts?name=<exact account name> finds one by name.'

/**
 * Account selection helpers — the single source of truth for how a session's
 * `props` map onto "which Cloudflare account does an API call target". Keep all
 * `props.type` / `accounts.length` reasoning here so callers read intent, not
 * shape.
 */

/**
 * The account id usable without asking the user: an account token's fixed
 * account, or a single-account user token's only account. `undefined` when the
 * caller must choose (or there is no account context).
 */
export function autoResolvedAccountId(props?: AuthProps): string | undefined {
  if (props?.type === 'account_token') {
    return props.account.id
  }
  if (props?.type === 'user_token' && props.accounts.length === 1) {
    return props.accounts[0].id
  }
  return undefined
}

/**
 * The session's complete account list, or `undefined` when it isn't known: the
 * list was omitted because it was too long (only the count was kept), or it is
 * a pre-versioning grant that was probably truncated to the old first page.
 *
 * The list is a snapshot from when the grant was issued, so it is only used to
 * explain failures, never to reject an account_id up front.
 */
function knownAccounts(props: AuthProps): Array<AccountSchema> | undefined {
  if (props.type === 'account_token') {
    return [props.account]
  }
  if (props.accounts.length === 0 && props.accountCount !== undefined) {
    return undefined
  }
  if (props.version === undefined && props.accounts.length === LEGACY_ACCOUNTS_PAGE_SIZE) {
    return undefined
  }
  return props.accounts
}

/**
 * The accounts the user can be asked to choose between: the session's complete
 * list when it has more than one, else `undefined`.
 */
export function choosableAccounts(props: AuthProps): Array<AccountSchema> | undefined {
  const accounts = knownAccounts(props)
  return accounts && accounts.length > 1 ? accounts : undefined
}

function formatAccount(account: AccountSchema): string {
  return `${account.id} (${account.name})`
}

function formatAccounts(accounts: Array<AccountSchema>): string {
  return accounts.map((account) => `- ${formatAccount(account)}`).join('\n')
}

/**
 * Error for a call that needs an account when none was passed or auto-resolved.
 * Tool results reach only the calling session, so unlike tool metadata they can
 * name its accounts. `discoveryGuidance` is used when the list isn't known.
 * `argument` names where the account goes, such as `path.account_id`.
 */
export function missingAccountMessage(
  props: AuthProps,
  discoveryGuidance: string,
  argument = 'account_id'
): string {
  const accounts = knownAccounts(props)
  if (accounts?.length) {
    return `No account selected. Pass ${argument} with one of this session's accounts:\n${formatAccounts(accounts)}`
  }
  if (accounts) {
    return 'No account selected: no Cloudflare accounts are authorized for this session.'
  }

  const count = props.type === 'user_token' ? props.accountCount : undefined
  return `No account selected: this token has access to ${count ?? 'multiple'} accounts. ${discoveryGuidance}`
}

/**
 * Hint for a failed call whose `account_id` isn't one of the session's known
 * accounts, or `''` when it is (or the list isn't known), so the failure had
 * some other cause.
 */
export function unknownAccountHint(props: AuthProps, accountId: string): string {
  const accounts = knownAccounts(props)
  if (!accounts || accounts.some((account) => account.id === accountId)) {
    return ''
  }

  if (props.type === 'account_token') {
    return `account_id ${accountId} is not this token's account. This token is scoped to ${formatAccount(props.account)}; omit account_id to use it.`
  }
  return `account_id ${accountId} is not one of this session's accounts:\n${formatAccounts(accounts)}`
}

/**
 * Hint for a refused request whose path names an account that isn't one of
 * the session's known accounts, or `''` when it is (or the list isn't known).
 */
export function unknownPathAccountHint(props: AuthProps, accountId: string): string {
  const accounts = knownAccounts(props)
  if (!accounts || accounts.some((account) => account.id === accountId)) {
    return ''
  }

  if (props.type === 'account_token') {
    return `The request's account ${accountId} is not this token's account. This token is scoped to ${formatAccount(props.account)}; use \`accountId\` in the path.`
  }
  return `The request's account ${accountId} is not one of this session's accounts. Use one of these, or pass it as account_id and use \`accountId\` in the path:\n${formatAccounts(accounts)}`
}
