/**
 * Cloudflare Workers runtime for Beta MCP Events (`io.modelcontextprotocol/events`),
 * backed by SQLite Durable Objects (`createEventHub`), optional Cloudflare Queues,
 * fail-closed public webhook egress, and Web Crypto AES-256-GCM secret encryption.
 *
 * @beta Both the MCP Events wire spec (`modelcontextprotocol/ext-events`) and
 * this TypeScript API are Beta and may change with breaking updates.
 * @module
 */

export { createEventHub } from './hub.js'
export type { CreateEventHubOptions } from './hub.js'
export { workersEventRuntime } from './runtime.js'
export type { CallbackErrorReason } from '../runtime.js'
export type {
  WebhookDeliveryInfo,
  WorkersEventRuntime,
  WorkersEventRuntimeOptions,
  WorkersQueueMessage
} from './types.js'
