import { z } from 'zod'
import { AlertArguments, descriptorSchema } from './ans-bridge'
import { EventApiError } from './api'
import type { EventApi } from './api'
import {
  InvalidPollParams,
  MOST_EVENTS_PER_POLL,
  NEXT_POLL_MS,
  comparePositions,
  decodeCursor,
  encodeCursor
} from './poll-common'
import type { PollParams, Position } from './poll-common'

/**
 * Poll-only MCP Events, read straight from a Cloudflare list API. Nothing is
 * provisioned and nothing is stored: the cursor carries the position.
 */
export const ISSUE_CREATED = 'cloudflare.workers.issue_created'

/** Pages of 100 read before a resume gives up on reaching its cursor (`truncated: true`). */
const MOST_PAGES_PER_POLL = 5
const PER_PAGE = 100
export const ISSUES = '/workers/observability/issues'

const IssueArguments = z
  .object({
    account_id: AlertArguments.shape.account_id,
    service: AlertArguments.shape.service.describe('Worker name; omit for every Worker')
  })
  .strict()

const IssuePayload = z
  .object({
    id: z.string(),
    service: z.string().describe('Worker name'),
    title: z.string(),
    created: z.iso.datetime().describe('When Workers Observability first recorded the issue')
  })
  .strict()

const IssuePosition = z.object({
  created: z.number().int().nonnegative().max(8.64e15),
  id: z.string().min(1).max(256).nullable()
})

const Cursor = z
  .object({
    v: z.literal(1),
    account: AlertArguments.shape.account_id,
    service: z.string().max(128).nullable(),
    at: IssuePosition
  })
  .strict()

const Issue = z.object({
  id: IssuePosition.shape.id.unwrap(),
  service: z.string(),
  title: z.string(),
  created: IssuePosition.shape.created,
  type: z.string().optional(),
  members: z.array(z.unknown()).optional()
})
type Issue = z.infer<typeof Issue>

export const ISSUE_DESCRIPTOR = {
  name: ISSUE_CREATED,
  title: 'Workers issue created',
  description:
    'Fires when Workers Observability records a new issue for a Worker in the account. Read-only; needs Workers Observability Read.',
  delivery: ['poll'],
  inputSchema: descriptorSchema(IssueArguments),
  payloadSchema: descriptorSchema(IssuePayload)
}

export interface IssuePoll {
  readonly accountId: string
  readonly service: string | null
  readonly cursor: Position | null
  readonly maxAgeMs?: number
  readonly maxEvents: number
}

/**
 * Check a poll of {@link ISSUE_CREATED} before anything is sent.
 *
 * @throws {InvalidPollParams} For arguments outside the input schema, or a
 *   malformed cursor or one for a different account or Worker.
 */
export function issuePoll(params: PollParams): IssuePoll {
  const args = IssueArguments.safeParse(params.arguments)
  if (!args.success) {
    throw new InvalidPollParams('Invalid arguments: account_id and an optional service only')
  }
  const service = args.data.service ?? null
  const cursor = typeof params.cursor === 'string' ? decodeCursor(Cursor, params.cursor) : null
  if (cursor && (cursor.account !== args.data.account_id || cursor.service !== service)) {
    throw new InvalidPollParams('The cursor belongs to a different account or Worker')
  }
  return {
    accountId: args.data.account_id,
    service,
    cursor: cursor?.at ?? null,
    maxAgeMs: params.maxAgeMs,
    maxEvents: Math.min(params.maxEvents ?? MOST_EVENTS_PER_POLL, MOST_EVENTS_PER_POLL)
  }
}

function encodeIssueCursor(poll: IssuePoll, at: Position) {
  return encodeCursor({ v: 1, account: poll.accountId, service: poll.service, at })
}

async function readPage(api: EventApi, poll: IssuePoll, page: number) {
  const query = new URLSearchParams({
    order: 'desc',
    orderBy: 'created',
    perPage: String(PER_PAGE),
    page: String(page)
  })
  if (poll.service !== null) {
    query.set('service', poll.service)
  }
  const envelope = await api.request(`${ISSUES}?${query.toString()}`)
  const issues = z.array(Issue).safeParse(envelope.result)
  if (!issues.success) {
    throw new EventApiError(502)
  }
  const totalPages = envelope.result_info?.total_pages
  return {
    issues: issues.data,
    last: issues.data.length < PER_PAGE || (totalPages !== undefined && page >= totalPages)
  }
}

/** A synthetic group of issues the user merged, not an issue of its own. */
function isGroup(issue: Issue) {
  return issue.type === 'group' || issue.members !== undefined
}

function occurrence(poll: IssuePoll, issue: Issue) {
  const created = new Date(issue.created).toISOString()
  return {
    eventId: `${poll.accountId}:${issue.id}`,
    name: ISSUE_CREATED,
    timestamp: created,
    data: { id: issue.id, service: issue.service, title: issue.title, created }
  }
}

/**
 * Answer one `events/poll` of {@link ISSUE_CREATED}.
 *
 * Without a cursor it only checks the credential may read issues, and returns
 * a cursor past every issue created up to `now`. With one, it reads the list
 * newest first until it passes the cursor, or `now - maxAgeMs` when that is
 * later, and returns what is newer and created before `now`, oldest first.
 * It says `truncated` when the floor skipped an issue newer than the cursor,
 * or past {@link MOST_PAGES_PER_POLL} pages. The returned cursor
 * never passes an issue newer than the floor that it has not returned.
 *
 * @param api - The Cloudflare API, for the poll's account.
 * @param poll - The checked request.
 * @param now - The time the poll arrived.
 */
export async function pollIssues(api: EventApi, poll: IssuePoll, now: number) {
  const answer = (
    events: Array<ReturnType<typeof occurrence>>,
    at: Position,
    flags: { truncated: boolean; hasMore: boolean }
  ) => ({ events, cursor: encodeIssueCursor(poll, at), ...flags, nextPollMs: NEXT_POLL_MS })

  if (!poll.cursor) {
    await readPage(api, poll, 1)
    return answer([], { created: now, id: null }, { truncated: false, hasMore: false })
  }
  const cursor = poll.cursor
  const floor =
    poll.maxAgeMs === undefined ? undefined : { created: now - poll.maxAgeMs - 1, id: null }
  const start = floor && comparePositions(floor, cursor) > 0 ? floor : cursor

  const newer: Array<Issue> = []
  const seen = new Set<string>()
  let reached: Issue | undefined
  let listEnded = false
  for (let page = 1; page <= MOST_PAGES_PER_POLL && !reached && !listEnded; page++) {
    const { issues, last } = await readPage(api, poll, page)
    reached = issues.find((issue) => comparePositions(issue, start) <= 0)
    for (const issue of issues) {
      if (issue === reached) {
        break
      }
      // Issues created while the pages are read push older ones onto the next page.
      // Only closed milliseconds: another issue can still land in the current one.
      if (issue.created < now && !isGroup(issue) && !seen.has(issue.id)) {
        seen.add(issue.id)
        newer.push(issue)
      }
    }
    listEnded = last
  }
  // A gap only when the floor skipped an issue newer than the cursor, not merely because it moved.
  const skipped = start !== cursor && reached !== undefined && comparePositions(reached, cursor) > 0
  const pending = newer.reverse()
  const sent = pending.slice(0, poll.maxEvents)
  const last = sent.at(-1)
  return answer(
    sent.map((issue) => occurrence(poll, issue)),
    last ? { created: last.created, id: last.id } : start,
    {
      truncated: skipped || (!reached && !listEnded),
      hasMore: pending.length > sent.length
    }
  )
}

/** What a poll's error says, by Cloudflare's status. */
export function issuePollErrorMessage(status: number | undefined) {
  if (status === 401 || status === 403) {
    return 'Cloudflare refused to list Workers issues: allow Workers Observability Read for the account, and check Workers Observability is on for it.'
  }
  if (status === undefined) {
    return 'Polling Workers issues failed. Poll again with the same cursor.'
  }
  return 'Cloudflare could not list Workers issues. Poll again with the same cursor.'
}
