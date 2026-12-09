import { describe, expect, it } from 'vitest'
import { actionAvailable, hostAbilities } from '../../src/worker-diagram/app/host-abilities'
import type { GroundedAction } from '../../src/worker-diagram/app/model'

const action = (kind: GroundedAction['kind']): GroundedAction => ({ id: kind, label: kind, kind })

describe('what the Worker diagram offers on a host', () => {
  it('offers nothing before the host connects, or when the connection failed', () => {
    expect(hostAbilities(undefined)).toEqual({
      canCallTools: false,
      canSendMessage: false,
      canOpenLinks: false
    })
  })

  it('offers chat messages only to a host that declares message', () => {
    const silent = hostAbilities({ serverTools: {}, openLinks: {} })
    expect(silent.canSendMessage).toBe(false)
    expect(actionAvailable(action('ask-in-chat'), silent)).toBe(false)
    expect(actionAvailable(action('draft'), silent)).toBe(false)
    const chatty = hostAbilities({ message: { text: {} } })
    expect(actionAvailable(action('ask-in-chat'), chatty)).toBe(true)
    expect(actionAvailable(action('draft'), chatty)).toBe(true)
  })

  it('offers dashboard links only to a host that declares openLinks', () => {
    expect(actionAvailable(action('open-link'), hostAbilities({ message: { text: {} } }))).toBe(
      false
    )
    expect(actionAvailable(action('open-link'), hostAbilities({ openLinks: {} }))).toBe(true)
  })
})
