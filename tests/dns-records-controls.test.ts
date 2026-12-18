import { describe, expect, it } from 'vitest'
import { DNS_RECORDS_CONTROLS } from '../src/dns-records/usage-controls'
import { USAGE_CONTROL } from '../src/mcp-apps/app-shell/usage-event-fields'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import cardSource from '../src/dns-records/app/dns-records-app.tsx?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import workspaceSource from '../src/dns-records/app/workspace.tsx?raw'

describe('the DNS records App’s controls', () => {
  it('are each one word the Worker accepts', () => {
    for (const control of DNS_RECORDS_CONTROLS) {
      expect(control).toMatch(USAGE_CONTROL)
    }
  })

  it('are each recorded somewhere in the view, and nothing else is', () => {
    const source = `${String(cardSource)}${String(workspaceSource)}`
    const named = [...source.matchAll(/recordControl\('([a-z_]+)'\)/g)].map((m) => m[1])
    expect(new Set(named)).toEqual(new Set(DNS_RECORDS_CONTROLS))
  })
})
