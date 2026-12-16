import type {
  Annotations,
  Icon,
  ReadResourceResult,
  Resource as SdkResource,
  Variables
} from '@modelcontextprotocol/server'
import type { HandleContext } from './context.js'

interface ResourceMetadata {
  /** A short name for the resource, shown in lists. */
  readonly name: string
  readonly title?: string
  readonly description?: string
  /**
   * The media type clients see in lists. The server doesn't add it to what
   * `handle` returns, so set `mimeType` on each content as well.
   */
  readonly mimeType?: string
  readonly annotations?: Annotations
  readonly icons?: ReadonlyArray<Icon>
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- MCP's _meta is an open object whose keys and values the protocol leaves to each extension.
  readonly _meta?: { readonly [key: string]: unknown }
}

/**
 * A resource at a fixed URI, which clients can list and read. Define one with
 * {@link resource}.
 */
export interface Resource extends ResourceMetadata {
  /** The resource's URI, unique within the server. */
  readonly uri: string
  /** The size of the resource's content in bytes, if known. */
  readonly size?: number
  /** Returns the resource's contents, each with the resource's `uri`. */
  handle(context: HandleContext): ReadResourceResult | Promise<ReadResourceResult>
}

/**
 * Resources whose URIs match an RFC 6570 URI template, such as
 * `repo://{owner}/{name}/readme`. Define one with {@link resourceTemplate}.
 */
export interface ResourceTemplate extends ResourceMetadata {
  readonly uriTemplate: string
  /**
   * Lists the resources the template names right now, for clients that list
   * resources. Leave it out when they can't be listed. Clients can still read
   * any URI that matches the template.
   */
  list?(context: HandleContext): ReadonlyArray<SdkResource> | Promise<ReadonlyArray<SdkResource>>
  /**
   * Reads the resource at `uri`. `variables` holds the values the template
   * matched in it. For the template `repo://{owner}/{name}/readme` and the URI
   * `repo://cloudflare/mcp/readme`, they're `{ owner: 'cloudflare', name: 'mcp' }`.
   */
  handle(
    uri: string,
    variables: Variables,
    context: HandleContext
  ): ReadResourceResult | Promise<ReadResourceResult>
}

/**
 * Defines a resource at a fixed URI.
 *
 * @example
 * ```ts
 * const readme = resource({
 *   uri: 'docs://readme',
 *   name: 'readme',
 *   mimeType: 'text/markdown',
 *   handle: () => ({ contents: [{ uri: 'docs://readme', mimeType: 'text/markdown', text: '# Hello' }] })
 * })
 * ```
 */
export function resource(spec: Resource): Resource {
  return spec
}

/**
 * Defines the resources a URI template names.
 *
 * @example
 * ```ts
 * const notes = resourceTemplate({
 *   uriTemplate: 'notes://{id}',
 *   name: 'note',
 *   handle: (uri, { id }) => ({ contents: [{ uri, text: `Note ${String(id)}` }] })
 * })
 * ```
 */
export function resourceTemplate(spec: ResourceTemplate): ResourceTemplate {
  return spec
}
