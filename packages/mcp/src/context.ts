/**
 * A typed key for a value in a {@link Context}. Create one with
 * {@link createContextKey}.
 */
export interface ContextKey<T> {
  /** Identifies the key. No two keys share one, even with the same description. */
  readonly id: symbol
  /** The value `get` returns while the context holds none for this key. */
  readonly defaultValue: T
}

/**
 * Creates a key for a value in a {@link Context}. Until a value is set, `get`
 * returns `defaultValue`. The `description` labels the key when debugging.
 *
 * @example
 * ```ts
 * const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })
 *
 * const context = createContext().set(kTenant, 'acme')
 * context.get(kTenant) // 'acme'
 * ```
 */
export function createContextKey<T>(
  defaultValue: T,
  options: { readonly description?: string } = {}
): ContextKey<T> {
  return { id: Symbol(options.description), defaultValue }
}

/**
 * Values your Worker passes to the tools, resources and prompts serving one
 * request, such as the tenant or a credential to forward.
 *
 * It works like React's `Context`. Create one with {@link createContext}, set
 * its values, and pass it to `server.fetch(request, { context })`. Handlers
 * read and write it through their {@link HandleContext}.
 */
export interface Context {
  /** The value under `key`, or the key's default if none is set. */
  get<T>(key: ContextKey<T>): T
  /** Sets the value under `key`. Returns the context, so calls can be chained. */
  set<T>(key: ContextKey<T>, value: T): this
  /** Removes the value under `key`, so `get` returns the key's default again. */
  delete(key: ContextKey<unknown>): this
}

class Values implements Context {
  readonly #values = new Map<symbol, unknown>()

  get<T>(key: ContextKey<T>): T {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only set() writes under key.id, with a value of the key's type.
    return this.#values.has(key.id) ? (this.#values.get(key.id) as T) : key.defaultValue
  }

  set<T>(key: ContextKey<T>, value: T): this {
    this.#values.set(key.id, value)
    return this
  }

  delete(key: ContextKey<unknown>): this {
    this.#values.delete(key.id)
    return this
  }
}

/**
 * Creates an empty {@link Context}, to fill and pass to
 * `server.fetch(request, { context })`.
 */
export function createContext(): Context {
  return new Values()
}

/**
 * The context a tool, resource or prompt handles a request in. It holds the
 * {@link Context} the request was served with, and the call's `signal`.
 *
 * All calls in one request share the same values. A value one handler sets is
 * visible to the request's later calls, and to the `Context` you passed to
 * `server.fetch`.
 *
 * To answer the HTTP request itself, such as with a `401` or `403`
 * authorization challenge, throw a `Response` from the handler.
 */
export interface HandleContext extends Context {
  /**
   * Aborted when the client cancels the call or disconnects. Pass it to the
   * `fetch` calls and other work the handler starts, so they stop too.
   *
   * On Workers, a disconnect aborts it with a compatibility date of
   * 2026-11-17 or later, or with the `enable_request_signal` flag.
   */
  readonly signal: AbortSignal
}

/**
 * A call's context, which reads and writes its values in `values`.
 */
export function handleContext(signal: AbortSignal, values: Context): HandleContext {
  return {
    signal,
    get: (key) => values.get(key),
    set(key, value) {
      values.set(key, value)
      return this
    },
    delete(key) {
      values.delete(key)
      return this
    }
  }
}
