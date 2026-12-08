/**
 * MCP clients that need behavior other than the spec's, and how to recognise them.
 *
 * Add an entry only for a client that deviates from the spec, and give it only
 * the fields that differ. Every other client gets {@link SPEC_BEHAVIOR}.
 */

/** What can differ between MCP clients. */
export interface ClientBehavior {
  /**
   * How the client learns it needs another OAuth scope.
   *
   * - `http`: the spec's `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`
   *   replaces the response. Claude and Claude Code step up on it; an error tool
   *   result never prompts them.
   * - `tool`: the error tool result carries the same challenge in
   *   `_meta["mcp/www_authenticate"]`. Codex and ChatGPT step up only on this;
   *   an HTTP `403` fails their tool call (openai/codex#20518).
   */
  readonly scopeChallenge: 'http' | 'tool'
  /**
   * Which JSON-RPC error codes MCP Events failures carry.
   *
   * - `spec`: the Events extension's (`io.modelcontextprotocol/events`):
   *   NotFound `-32023`, Forbidden `-32024`, CallbackEndpointError `-32027`.
   * - `draft`: the earlier `experimental-ext-triggers-events` draft's, `-32011`,
   *   `-32012` and `-32015`, which ChatGPT implements
   *   (https://developers.openai.com/plugins/build/mcp-events).
   */
  readonly eventErrorCodes: 'spec' | 'draft'
}

/** What the server knows about a connection's client. */
export interface ClientIdentity {
  /** The OAuth client ID: a Client ID Metadata Document URL or a registered ID. */
  readonly clientId: string
  /** Redirect URIs of a registered client. Read only when the client ID alone doesn't decide. */
  readonly redirectUris: () => Promise<ReadonlyArray<string>>
}

interface KnownClient {
  readonly id: string
  readonly name: string
  /** The exact client ID the client publishes as its Client ID Metadata Document. */
  readonly clientIdMetadataDocument?: string
  /**
   * Client IDs the client publishes one per connection, as a pattern. Exact
   * {@link KnownClient.clientIdMetadataDocument} matches win over patterns.
   */
  readonly clientIdMetadataDocumentPattern?: URLPattern
  /** A registered client is this one when any of its redirect URIs is on one of these hosts. */
  readonly redirectUriHosts?: ReadonlyArray<string>
  readonly behavior: Partial<ClientBehavior>
}

/** Behavior for every client that isn't listed in {@link KNOWN_CLIENTS}. */
export const SPEC_BEHAVIOR: ClientBehavior = { scopeChallenge: 'http', eventErrorCodes: 'spec' }

const KNOWN_CLIENTS: ReadonlyArray<KnownClient> = [
  {
    id: 'codex',
    name: 'Codex',
    clientIdMetadataDocument: 'https://chatgpt.com/oauth/codex/client.json',
    behavior: { scopeChallenge: 'tool' }
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    // The ChatGPT connector authorizes with this Client ID Metadata Document; older
    // connections were dynamically registered with a chatgpt.com redirect URI.
    clientIdMetadataDocument: 'https://chatgpt.com/oauth/client.json',
    // When the authorization server doesn't support RFC 9207 issuer identification,
    // ChatGPT publishes one document per connection instead
    // (https://developers.openai.com/apps-sdk/build/auth). Codex's document has the
    // same shape and is matched exactly first.
    clientIdMetadataDocumentPattern: new URLPattern({
      protocol: 'https',
      username: '',
      password: '',
      hostname: 'chatgpt.com',
      port: '',
      pathname: '/oauth/:callbackId/client.json',
      search: '',
      hash: ''
    }),
    redirectUriHosts: ['chatgpt.com'],
    behavior: { scopeChallenge: 'tool', eventErrorCodes: 'draft' }
  }
]

function hostname(value: string): string | undefined {
  return URL.canParse(value) ? new URL(value).hostname : undefined
}

/**
 * Find the known client a connection belongs to.
 *
 * A URL client ID is a Client ID Metadata Document and is matched without I/O,
 * exactly first and then by pattern. Only a registered client ID needs its
 * redirect URIs.
 *
 * @param identity - The connection's client.
 * @returns The matching entry's id and behavior, or the spec's behavior.
 */
export async function identifyClient(
  identity: ClientIdentity
): Promise<{ readonly id: string | undefined; readonly behavior: ClientBehavior }> {
  const known = URL.canParse(identity.clientId)
    ? matchClientIdMetadataDocument(identity.clientId)
    : await matchRegisteredClient(identity)
  return {
    id: known?.id,
    behavior: { ...SPEC_BEHAVIOR, ...known?.behavior }
  }
}

function matchClientIdMetadataDocument(clientId: string): KnownClient | undefined {
  return (
    KNOWN_CLIENTS.find((client) => client.clientIdMetadataDocument === clientId) ??
    KNOWN_CLIENTS.find((client) => client.clientIdMetadataDocumentPattern?.test(clientId))
  )
}

async function matchRegisteredClient(identity: ClientIdentity): Promise<KnownClient | undefined> {
  if (!KNOWN_CLIENTS.some((client) => client.redirectUriHosts)) {
    return undefined
  }
  const hosts = new Set((await identity.redirectUris().catch(() => [])).map(hostname))
  return KNOWN_CLIENTS.find((client) =>
    (client.redirectUriHosts ?? []).some((host) => hosts.has(host))
  )
}
