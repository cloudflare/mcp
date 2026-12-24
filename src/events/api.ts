import { z } from 'zod'
import { isRefusal } from '../api-permissions'
import { fetchWithRetry } from '../utils/fetch-retry'
import { readJson } from './ans-bridge'

/** A Cloudflare API request an events method sent, and the body of Cloudflare's refusal. */
export interface RefusedRequest {
  readonly method: string
  /** The request path below the API base, without its query. */
  readonly path: string
  /** The parsed body of a 401 or 403, which says whether it refused the credential. */
  readonly body?: unknown
}

const MAX_REFUSAL_BYTES = 64 * 1024

export class EventApiError extends Error {
  /**
   * @param status - Cloudflare's HTTP status, or the one this server answers with.
   * @param refused - The request Cloudflare refused, for a step-up challenge.
   * @param rejection - Cloudflare's error messages for a 400, which name what it rejected.
   */
  constructor(
    readonly status: number,
    readonly refused?: RefusedRequest,
    readonly rejection?: string
  ) {
    super(
      status === 401 || status === 403
        ? 'Cloudflare permission required: allow Notifications Edit for the selected account. Workers issues also require Workers Observability Edit.'
        : status === 404
          ? 'The requested notification resource or issue automation is unavailable for this account.'
          : status === 400
            ? `Cloudflare rejected the subscription${rejection ? `: ${rejection}` : '.'}`
            : 'Cloudflare could not complete the subscription operation. Retry the request.'
    )
  }
}

const MAX_REJECTION_BYTES = 16 * 1024
const Rejection = z.object({
  errors: z.array(z.object({ message: z.string() })).default([])
})

/** Cloudflare's own words for a 400, such as a filter value ANS doesn't accept, cut to 500 characters. */
async function rejectionOf(response: Response) {
  const body = Rejection.safeParse(
    await readJson(response, MAX_REJECTION_BYTES).catch(() => undefined)
  )
  const messages = body.success ? body.data.errors.map(({ message }) => message).join('; ') : ''
  return messages ? messages.slice(0, 500) : undefined
}

const Envelope = z.object({
  success: z.boolean(),
  result: z.unknown(),
  result_info: z.object({ total_pages: z.number().optional() }).optional()
})
const Resource = z.object({ id: z.string().min(1), name: z.string().optional() })

export class EventApi {
  constructor(
    readonly base: string,
    readonly token: string,
    readonly accountId: string,
    readonly signal?: AbortSignal
  ) {}

  async request(path: string, method = 'GET', body?: unknown) {
    const init: RequestInit = {
      method,
      redirect: 'manual',
      signal: this.signal
        ? AbortSignal.any([this.signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }
    }
    if (body !== undefined) {
      init.body = JSON.stringify(body)
    }
    const response = await fetchWithRetry(`${this.base}/accounts/${this.accountId}${path}`, init, {
      maxRetries: 0,
      caller: 'mcp_events_api'
    })
    if (!response.ok) {
      if (response.status === 400) {
        throw new EventApiError(400, undefined, await rejectionOf(response))
      }
      if (!isRefusal(response.status)) {
        await response.body?.cancel()
        throw new EventApiError(response.status)
      }
      const body = await readJson(response, MAX_REFUSAL_BYTES).catch(() => undefined)
      throw new EventApiError(response.status, {
        method,
        path: `/accounts/${this.accountId}${path.split('?', 1)[0]}`,
        body
      })
    }
    const envelope = Envelope.parse(await readJson(response, 2 * 1024 * 1024))
    if (!envelope.success) {
      throw new EventApiError(502)
    }
    return envelope
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- The result shape varies by endpoint and the caller supplies its schema.
  async result(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    return (await this.request(path, method, body)).result
  }

  /**
   * Find a managed resource by its exact name.
   *
   * ANS lists are paginated. The issue automations list is not, and rejects
   * any `page` or `per_page` query with 400 (an account holds at most 50).
   */
  async find(path: string, name: string, listing: Listing = PAGED): Promise<string | undefined> {
    for (let page = 1; page <= 100; page++) {
      const envelope = await this.request(
        listing.pagination === 'paged' ? `${path}?page=${page}&per_page=100` : path
      )
      const resources = z.array(Resource).parse(listed(envelope.result, listing))
      const found = resources.find((resource) => resource.name === name)
      if (resources.filter((resource) => resource.name === name).length > 1) {
        throw new EventApiError(409)
      }
      if (found) {
        return found.id
      }
      if (listing.pagination === 'unpaged') {
        return
      }
      if (!envelope.result_info?.total_pages || page >= envelope.result_info.total_pages) {
        return
      }
    }
    throw new EventApiError(503)
  }

  /**
   * Find every resource with this exact name. Used for destinations, which can
   * briefly share a name while a signing secret rotates.
   */
  async findAll(path: string, name: string): Promise<Array<string>> {
    return (await this.idsByName(path)).get(name) ?? []
  }

  /** Every resource's id, grouped by name, from one listing. */
  async idsByName(path: string, listing: Listing = PAGED): Promise<Map<string, Array<string>>> {
    const ids = new Map<string, Array<string>>()
    for (const { id, name } of z.array(Resource).parse(await this.list(path, listing))) {
      if (name !== undefined) {
        ids.set(name, [...(ids.get(name) ?? []), id])
      }
    }
    return ids
  }

  async list(path: string, listing: Listing = PAGED): Promise<Array<unknown>> {
    if (listing.pagination === 'unpaged') {
      return listed((await this.request(path)).result, listing)
    }
    const items: Array<unknown> = []
    for (let page = 1; page <= 100; page++) {
      const envelope = await this.request(`${path}?page=${page}&per_page=100`)
      items.push(...listed(envelope.result, listing))
      if (!envelope.result_info?.total_pages || page >= envelope.result_info.total_pages) {
        return items
      }
    }
    throw new EventApiError(503)
  }

  async create(path: string, body: unknown, collection?: string): Promise<string> {
    const result = await this.result(path, 'POST', body)
    return Resource.parse(
      collection ? z.record(z.string(), z.unknown()).parse(result)[collection] : result
    ).id
  }

  async remove(path: string): Promise<void> {
    try {
      await this.result(path, 'DELETE')
    } catch (error) {
      if (!(error instanceof EventApiError && error.status === 404)) {
        throw error
      }
    }
  }
}

/** How a Cloudflare list endpoint pages its results and where it nests them. */
export interface Listing {
  readonly pagination: 'paged' | 'unpaged'
  readonly collection?: string
}

const PAGED: Listing = { pagination: 'paged' }

function listed(result: unknown, listing: Listing): Array<unknown> {
  return z
    .array(z.unknown())
    .parse(
      listing.collection
        ? z.record(z.string(), z.unknown()).parse(result)[listing.collection]
        : result
    )
}

/** The issue automations list: one unpaginated page under `result.automations`. */
export const AUTOMATIONS_LISTING: Listing = { pagination: 'unpaged', collection: 'automations' }

export const WEBHOOKS = '/alerting/v3/destinations/webhooks'
export const POLICIES = '/alerting/v3/policies'
export const AUTOMATIONS = '/workers/observability/issues/automations'
