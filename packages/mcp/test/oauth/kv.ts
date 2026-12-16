import type { JsonValue } from '../../src/oauth/index.js'

interface Entry {
  readonly value: string
  readonly metadata?: JsonValue
  readonly expiresAt?: number
}

/** An in-memory KV namespace with the operations workers-oauth-provider uses. */
export class MemoryKV {
  readonly #entries = new Map<string, Entry>()

  #live(key: string): Entry | undefined {
    const entry = this.#entries.get(key)
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.#entries.delete(key)
      return undefined
    }
    return entry
  }

  async get(key: string, options?: string | { type?: string }): Promise<JsonValue> {
    const entry = this.#live(key)
    if (!entry) {
      return null
    }
    const type = typeof options === 'string' ? options : options?.type
    // oxlint-disable-next-line typescript/no-unsafe-return -- Stored KV entries are JSON-serialized by the provider.
    return type === 'json' ? JSON.parse(entry.value) : entry.value
  }

  async getWithMetadata(
    key: string,
    options?: string | { type?: string }
  ): Promise<{ value: JsonValue; metadata: JsonValue }> {
    const value = await this.get(key, options)
    return { value, metadata: value === null ? null : (this.#live(key)?.metadata ?? null) }
  }

  async put(
    key: string,
    value: string,
    options: { expirationTtl?: number; expiration?: number; metadata?: JsonValue } = {}
  ): Promise<void> {
    const expiresAt =
      options.expirationTtl !== undefined
        ? Date.now() + options.expirationTtl * 1000
        : options.expiration !== undefined
          ? options.expiration * 1000
          : undefined
    this.#entries.set(key, {
      value,
      ...(options.metadata !== undefined && { metadata: options.metadata }),
      ...(expiresAt !== undefined && { expiresAt })
    })
  }

  async delete(key: string): Promise<void> {
    this.#entries.delete(key)
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const keys: Array<{ name: string; metadata?: JsonValue }> = []
    for (const name of [...this.#entries.keys()].sort()) {
      const entry = this.#live(name)
      if (entry && name.startsWith(options.prefix ?? '')) {
        keys.push({ name, ...(entry.metadata !== undefined && { metadata: entry.metadata }) })
      }
    }
    return { keys, list_complete: true, cacheStatus: null }
  }
}
