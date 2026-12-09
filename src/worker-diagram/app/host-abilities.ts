import type { McpUiHostCapabilities } from '@modelcontextprotocol/ext-apps'
import type { GroundedAction } from './model'

/** What the connected host lets the view do, from the capabilities it declared. */
export interface HostAbilities {
  readonly canCallTools: boolean
  readonly canSendMessage: boolean
  readonly canOpenLinks: boolean
}

/**
 * The host's abilities from `app.getHostCapabilities()`. Before `connect()` succeeds, or after it
 * fails, the host has declared nothing, so the view offers none of these.
 */
export function hostAbilities(capabilities: McpUiHostCapabilities | undefined): HostAbilities {
  return {
    canCallTools: Boolean(capabilities?.serverTools),
    canSendMessage: Boolean(capabilities?.message),
    canOpenLinks: Boolean(capabilities?.openLinks)
  }
}

/**
 * Whether the view shows this action: a dashboard link needs a host that opens links, and one that
 * sends a chat message a host that takes them.
 */
export function actionAvailable(action: GroundedAction, host: HostAbilities): boolean {
  return action.kind === 'open-link' ? host.canOpenLinks : host.canSendMessage
}
