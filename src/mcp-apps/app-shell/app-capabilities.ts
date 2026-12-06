import type { McpUiAppCapabilities, McpUiDisplayMode } from '@modelcontextprotocol/ext-apps'

/**
 * The capabilities an App sends the host in `ui/initialize`. `displayModes`
 * becomes `availableDisplayModes`: the Apps spec says a view MUST declare every
 * display mode it supports there, so the host offers only those (an App that
 * can't fill a fullscreen frame declares `['inline']`). Absent, nothing is
 * declared and the host decides.
 */
export function appCapabilities(
  displayModes: ReadonlyArray<McpUiDisplayMode> | undefined
): McpUiAppCapabilities {
  return displayModes ? { availableDisplayModes: [...displayModes] } : {}
}
