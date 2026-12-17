import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyLater } from '../src/mcp-apps/app-shell/clipboard'

// Node's process (nodejs_compat), typed only as far as this test uses it.
const { process } = globalThis as unknown as {
  process: {
    on: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
    off: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
  }
}

class FakeClipboardItem {
  constructor(readonly items: Record<string, Promise<Blob>>) {}
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('copyLater', () => {
  it('writes the text once it arrives', async () => {
    // Arrange
    let written = ''
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    vi.stubGlobal('navigator', {
      clipboard: {
        write: async ([item]: Array<FakeClipboardItem>) => {
          written = await (await item.items['text/plain']).text()
        }
      }
    })

    // Act
    const ok = await copyLater(Promise.resolve('example.com.\t1\tIN\tA\t192.0.2.10'))

    // Assert
    expect(ok).toBe(true)
    expect(written).toBe('example.com.\t1\tIN\tA\t192.0.2.10')
  })

  it("says it didn't copy when the clipboard refuses before reading and the text fails, with no unhandled rejection", async () => {
    // Arrange
    const unhandled: Array<unknown> = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    vi.stubGlobal('navigator', {
      clipboard: { write: () => Promise.reject(new Error('Document is not focused.')) }
    })

    // Act
    const ok = await copyLater(Promise.reject(new Error('Cloudflare refused the export')))
    await new Promise((resolve) => setTimeout(resolve, 0))
    process.off('unhandledRejection', onUnhandled)

    // Assert
    expect(ok).toBe(false)
    expect(unhandled).toEqual([])
  })
})
