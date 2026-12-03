/** The document root as the theme sets it: `data-mode` for Kumo's tokens and ShortState, `color-scheme` for the canvas. */
export interface ThemedRoot {
  readonly dataset: { mode?: string }
  readonly style: { colorScheme: string }
}

/** The system's `prefers-color-scheme: dark` query, as the follower reads it. */
export interface SystemDark {
  readonly matches: boolean
  addEventListener(type: 'change', listener: () => void): void
  removeEventListener(type: 'change', listener: () => void): void
}

/** The theme {@link followTheme} keeps: the host's, once it sends one. */
export interface ThemeFollower {
  /** Apply the host context's theme; `undefined` keeps the current one. */
  host(mode: string | undefined): void
}

/**
 * Follow the system's theme until the host sends its own, then the host's.
 *
 * Before the host context arrives (and if it never does: a lost host), the
 * view has no theme, and a light card in a dark host is a white rectangle. The
 * system's theme, which the host's usually follows, is the better guess. Only
 * `data-mode` follows it: the root's `color-scheme` stays `light dark` from
 * `base.css`, so the canvas follows the system too. The host's theme, once it
 * sends one, sets both and wins from then on.
 *
 */
export function followTheme(root: ThemedRoot, systemDark: SystemDark): ThemeFollower {
  const followSystem = () => {
    root.dataset.mode = systemDark.matches ? 'dark' : 'light'
  }
  followSystem()
  systemDark.addEventListener('change', followSystem)
  return {
    host(mode) {
      if (!mode) {
        return
      }
      systemDark.removeEventListener('change', followSystem)
      root.dataset.mode = mode
      root.style.colorScheme = mode
    }
  }
}
