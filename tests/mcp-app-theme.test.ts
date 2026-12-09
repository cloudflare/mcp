import { describe, expect, it } from 'vitest'
import { followTheme, type SystemDark } from '../src/mcp-apps/app-shell/theme'

function fakeRoot() {
  return { dataset: {} as { mode?: string }, style: { colorScheme: '' } }
}

function fakeSystem(initiallyDark: boolean) {
  let dark = initiallyDark
  const listeners = new Set<() => void>()
  const system: SystemDark = {
    get matches() {
      return dark
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener)
  }
  const set = (next: boolean) => {
    dark = next
    for (const listener of listeners) listener()
  }
  return Object.assign(system, { set })
}

describe('followTheme', () => {
  it("draws in the system's theme before the host context arrives", () => {
    const root = fakeRoot()
    followTheme(root, fakeSystem(true))
    expect(root.dataset.mode).toBe('dark')
    // The canvas keeps base.css's `light dark`, so it follows the system too.
    expect(root.style.colorScheme).toBe('')
  })

  it('follows the system while the host is silent, including a lost host', () => {
    const root = fakeRoot()
    const system = fakeSystem(false)
    const theme = followTheme(root, system)
    expect(root.dataset.mode).toBe('light')
    theme.host(undefined)
    system.set(true)
    expect(root.dataset.mode).toBe('dark')
  })

  it("takes the host's theme once it arrives, and keeps it when the system changes", () => {
    const root = fakeRoot()
    const system = fakeSystem(true)
    const theme = followTheme(root, system)
    theme.host('light')
    expect(root.dataset.mode).toBe('light')
    expect(root.style.colorScheme).toBe('light')
    system.set(true)
    system.set(false)
    system.set(true)
    expect(root.dataset.mode).toBe('light')
  })
})
