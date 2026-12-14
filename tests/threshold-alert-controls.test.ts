import { describe, expect, it } from 'vitest'
import { USAGE_CONTROL } from '../src/mcp-apps/app-shell/usage-event-fields'
import { checkedUsageEvents, knownNames, sparrowEventName } from '../src/mcp-apps/usage-events'
import { THRESHOLD_ALERT_CONTROLS } from '../src/threshold-alert/usage-controls'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import viewSource from '../src/workers-usage-alert/app/usage-alert-app.tsx?raw'

describe('the threshold alert card’s controls', () => {
  it('are each one word the Worker accepts', () => {
    for (const control of THRESHOLD_ALERT_CONTROLS) {
      expect(control).toMatch(USAGE_CONTROL)
    }
  })

  it('are each recorded somewhere in the view, and nothing else is', () => {
    const named = [...String(viewSource).matchAll(/record\('([a-z_]+)'\)/g)].map((m) => m[1])
    expect(new Set(named)).toEqual(new Set(THRESHOLD_ALERT_CONTROLS))
  })

  it('are the usage alert’s, which the Worker accepts and names in the event', () => {
    expect([...(knownNames().controls.get('usage_alert') ?? [])]).toEqual([
      ...THRESHOLD_ALERT_CONTROLS
    ])
    const [event] = checkedUsageEvents([
      { app: 'usage_alert', action: 'control', control: 'drag_line', host: 'chatgpt' }
    ])
    expect(sparrowEventName(event!)).toBe('mcp app: usage_alert control drag_line - chatgpt')
  })
})
