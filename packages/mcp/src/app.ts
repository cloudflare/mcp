import type { HandleContext } from './context.js'
import type { Resource } from './resource.js'

/** Standard MIME type for MCP App HTML UI resources. */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app' as const

/** Content Security Policy configuration for an MCP App UI resource. */
export interface AppResourceCsp {
  /** Origins for network requests (`connect-src`). */
  readonly connectDomains?: ReadonlyArray<string>
  /** Origins for static resources (`img-src`, `script-src`, `style-src`, `font-src`, `media-src`). */
  readonly resourceDomains?: ReadonlyArray<string>
  /** Origins for nested iframes (`frame-src`). */
  readonly frameDomains?: ReadonlyArray<string>
  /** Allowed base URIs for the document (`base-uri`). */
  readonly baseUriDomains?: ReadonlyArray<string>
}

/** Sandbox permissions requested by an MCP App UI resource. */
export interface AppResourcePermissions {
  readonly camera?: Readonly<Record<string, never>>
  readonly microphone?: Readonly<Record<string, never>>
  readonly geolocation?: Readonly<Record<string, never>>
  readonly clipboardWrite?: Readonly<Record<string, never>>
}

/** UI metadata on an MCP App resource (`_meta.ui`). */
export interface AppResourceMeta {
  /** Content Security Policy configuration for the UI resource. */
  readonly csp?: AppResourceCsp
  /** Sandbox permissions requested by the UI resource. */
  readonly permissions?: AppResourcePermissions
  /** Dedicated origin for the view sandbox (host-dependent). */
  readonly domain?: string
  /** Whether the view prefers a visible border and background from the host. */
  readonly prefersBorder?: boolean
}

/** Who can see and call a tool with an MCP App UI. */
export type AppToolVisibility = 'model' | 'app'

/** UI metadata on a tool (`_meta.ui`). */
export interface AppToolMeta {
  /** URI of the UI resource to display for this tool. */
  readonly resourceUri?: string
  /** Who can access this tool. Defaults to `['model', 'app']`. */
  readonly visibility?: ReadonlyArray<AppToolVisibility>
  /** `csp` belongs on the UI resource ({@link AppResourceMeta}), not the tool. */
  readonly csp?: never
  /** `permissions` belongs on the UI resource ({@link AppResourceMeta}), not the tool. */
  readonly permissions?: never
  /** `domain` belongs on the UI resource ({@link AppResourceMeta}), not the tool. */
  readonly domain?: never
  /** `prefersBorder` belongs on the UI resource ({@link AppResourceMeta}), not the tool. */
  readonly prefersBorder?: never
}

/**
 * A resource representing an MCP App HTML view (`text/html;profile=mcp-app`).
 *
 * Returned by `?mcp-app` Vite imports and by {@link appResource}. Can be
 * passed directly to `tool({ ui })`, registered explicitly in `resources`, or
 * spread to override `name`, `uri`, or `_meta`.
 */
export interface AppResource extends Resource {
  readonly uri: `ui://${string}`
  readonly mimeType: typeof MCP_APP_MIME_TYPE
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- MCP's _meta is an open object whose keys and values the protocol leaves to each extension.
  readonly _meta?: { readonly [key: string]: unknown; readonly ui?: AppResourceMeta }
}

/** Options for {@link appResource}. */
export interface AppResourceOptions extends Omit<AppResource, 'mimeType' | 'handle'> {
  /**
   * The app's HTML content, as a static string or a function that loads it per
   * request (for example, from a Workers Static Assets binding on context).
   */
  readonly html: string | ((context: HandleContext) => string | Promise<string>)
}

/**
 * Defines an MCP App HTML UI resource (`text/html;profile=mcp-app`).
 *
 * Use this for raw HTML imports (`import html from './card.html?raw'`) or HTML
 * loaded dynamically per request. For bundled multi-file apps, import the app
 * directory or `index.html` with `?mcp-app` via `@cloudflare/mcp/vite`.
 *
 * Spreading the returned resource to override `name`, `uri`, or `_meta` keeps
 * `handle` returning the overridden `uri` and `_meta` in `resources/read`.
 */
export function appResource(options: AppResourceOptions): AppResource {
  const { html, ...metadata } = options
  const defaultUri = options.uri
  const defaultMeta = options._meta
  return {
    ...metadata,
    mimeType: MCP_APP_MIME_TYPE,
    async handle(this: Partial<AppResource> | undefined, context: HandleContext) {
      const text = typeof html === 'function' ? await html(context) : html
      const uri = this?.uri ?? defaultUri
      const mimeType = this?.mimeType ?? MCP_APP_MIME_TYPE
      const meta = this ? this._meta : defaultMeta
      return {
        contents: [
          {
            uri,
            mimeType,
            text,
            ...(meta !== undefined && { _meta: meta })
          }
        ]
      }
    }
  }
}
