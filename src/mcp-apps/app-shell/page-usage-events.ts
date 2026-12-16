import type { App } from '@modelcontextprotocol/ext-apps'
import { USAGE_EVENTS_TAG_NAME, usageHost, usageLanguage, usageWidth } from './usage-event-fields'
import { usageEvents } from './usage-events'
import type { UsageEvents } from './usage-events'

/**
 * A view's usage events on this page: off unless the HTML's tag or a tool
 * result turns them on, each event saying where the view is from the host's
 * context, and what is queued sent when the page is hidden. `appName` is the
 * App's tool name, when the tag and the result don't name it (the host's
 * `toolInfo`). For `mountMcpApp`, and an App that mounts itself.
 */
export function pageUsageEvents(app: App, appName: () => string | undefined): UsageEvents {
  const events = usageEvents({
    tag: () =>
      document.querySelector(`meta[name="${USAGE_EVENTS_TAG_NAME}"]`)?.getAttribute('content'),
    context: () => {
      const context = app.getHostContext()
      return {
        app: appName() ?? '',
        host: usageHost(app.getHostVersion()?.name, context?.userAgent),
        display: context?.displayMode,
        theme: context?.theme,
        width: usageWidth(window.innerWidth),
        language: usageLanguage(context?.locale)
      }
    }
  })
  window.addEventListener('pagehide', () => events.flush())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      events.flush()
    }
  })
  return events
}
