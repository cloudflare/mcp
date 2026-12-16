export { OAuth2Error, oauth2 } from './client.js'
export type {
  AuthStyle,
  AuthorizeUrlInput,
  ExchangeInput,
  JsonObject,
  JsonValue,
  OAuth2Client,
  OAuth2Config,
  OAuth2Endpoint,
  OAuth2Token
} from './client.js'

export {
  WWW_AUTHENTICATE_META_KEY,
  accessToken,
  authOf,
  authorizedFetch,
  oauthContext,
  stepUp,
  stepUpChallenge,
  tokenOf,
  tokenProps,
  withAuth
} from './context.js'
export type {
  AuthContext,
  AuthInit,
  AuthorizedFetchOptions,
  ProviderResourceContext,
  StepUpChallenge,
  StepUpChallengeResult,
  TokenProps
} from './context.js'

export { handleUpstream, redirectToUpstream, refreshUpstream } from './upstream-flow.js'
export type {
  ConsentOptions,
  ConsentRenderer,
  GrantResolution,
  RefreshUpstreamOptions,
  UpstreamFlowOptions
} from './upstream-flow.js'

export { createResourceAuth } from './resource.js'
export type { AuthResult, ResourceAuth, ResourceAuthOptions, TokenValidator } from './resource.js'

export { createOAuth } from './oauth.js'
export type { OAuth, OAuthEndpoints, OAuthOptions, WorkerContext } from './oauth.js'
