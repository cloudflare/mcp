import { describe, expect, it } from 'vitest'
import { CLOUDFLARE_ICONS, SERVER_INFO } from '../src/constants'

/** The PNG's width and height, from its IHDR chunk. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

describe('CLOUDFLARE_ICONS', () => {
  // Claude's MCP Apps design guidelines: an inline PNG or JPEG of 64-128 px under 10 KB; SVG is removed.
  it('declares a PNG data URI first, 128x128 and under 10 KB, for Claude', () => {
    const [first] = CLOUDFLARE_ICONS
    expect(first.mimeType).toBe('image/png')
    expect(first.sizes).toEqual(['128x128'])
    const prefix = 'data:image/png;base64,'
    expect(first.src.startsWith(prefix)).toBe(true)
    const bytes = Uint8Array.from(atob(first.src.slice(prefix.length)), (c) => c.charCodeAt(0))
    expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(pngSize(bytes)).toEqual({ width: 128, height: 128 })
    expect(bytes.byteLength).toBeLessThan(10 * 1024)
  })

  it('keeps the SVG after it for other clients', () => {
    expect(CLOUDFLARE_ICONS.slice(1).map((icon) => icon.mimeType)).toEqual(['image/svg+xml'])
  })

  // Claude drops the whole serverInfo over about 16,000 characters of JSON.
  it('keeps serverInfo under 16,000 characters of JSON', () => {
    expect(JSON.stringify(SERVER_INFO).length).toBeLessThan(16_000)
  })
})
