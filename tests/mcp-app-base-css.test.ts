import { describe, expect, it } from 'vitest'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import baseCss from '../src/mcp-apps/app-shell/base.css?raw'

describe('app-shell base.css', () => {
  // Kumo's light-dark() tokens compile to variables that only a stylesheet color-scheme switches.
  it.each(['light', 'dark'])("sets the %s color-scheme from the theme's data-mode", (mode) => {
    expect(String(baseCss).replace(/\s+/g, ' ')).toContain(
      `:root[data-mode='${mode}'] { color-scheme: ${mode}; }`
    )
  })
})
