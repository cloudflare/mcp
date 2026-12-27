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
 * Poll-only `cloudflare.pages.deployment`, read from one Pages project's
 * deployments list. Nothing is provisioned or stored: the cursor carries the
 * position and the deployments still running.
 */
export const PAGES_DEPLOYMENT = 'cloudflare.pages.deployment'
export const PAGES_DEPLOYMENTS_TEMPLATE = '/pages/projects/{project_name}/deployments'

const PER_PAGE = 25
/** The list has no documented order past `created_on` and a poll is stateless, so it reads the newest 50 only. */
const MOST_PAGES_PER_POLL = 2
const MOST_DEPLOYMENTS = PER_PAGE * MOST_PAGES_PER_POLL
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const Environment = z.enum(['production', 'preview'])
const PagesEvent = z.enum(['started', 'succeeded', 'failed'])
type PagesEvent = z.infer<typeof PagesEvent>

const PagesArguments = z
  .object({
    account_id: AlertArguments.shape.account_id,
    project_name: z
      .string()
      .max(58)
      .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
      .describe('Pages project name'),
    environment: Environment.optional().describe('Omit for production and preview deployments'),
    event: PagesEvent.optional().describe('Omit for started, succeeded and failed')
  })
  .strict()

const PagesPayload = z
  .object({
    id: z.string().describe('Deployment ID'),
    project_name: z.string(),
    environment: Environment,
    event: PagesEvent
  })
  .strict()

export const PAGES_DESCRIPTOR = {
  name: PAGES_DEPLOYMENT,
  title: 'Pages deployment started, succeeded or failed',
  description:
    'Fires when a deployment of a Pages project is created, finishes successfully, or fails. Read-only; needs Pages Metadata Read. Reads the 50 newest deployments of one project.',
  delivery: ['poll'],
  inputSchema: descriptorSchema(PagesArguments),
  payloadSchema: descriptorSchema(PagesPayload)
}

const DeploymentId = z.string().regex(UUID)

const PagesPosition = z.object({
  created: z.number().int().nonnegative().max(8.64e15),
  id: DeploymentId.nullable()
})

const PagesCursor = z
  .object({
    v: z.literal(1),
    account: PagesArguments.shape.account_id,
    project: PagesArguments.shape.project_name,
    environment: Environment.nullable(),
    event: PagesEvent.nullable(),
    at: PagesPosition,
    open: z.array(DeploymentId).max(MOST_DEPLOYMENTS)
  })
  .strict()

/** UTC milliseconds. A stage's end can come without a zone, as the API's example does. */
const Timestamp = z
  .string()
  .max(64)
  .transform((value) => Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`))
  .pipe(z.number().int().min(0).max(8.64e15))

/** Only what a poll reads: every other field of a deployment is dropped on parse. */
const Deployment = z.object({
  id: DeploymentId,
  environment: Environment,
  created_on: Timestamp,
  is_skipped: z.boolean().optional(),
  latest_stage: z.object({
    name: z.string().max(64),
    status: z.string().max(64),
    ended_on: Timestamp.nullish()
  })
})
type Deployment = z.infer<typeof Deployment>

export interface PagesPoll {
  readonly accountId: string
  readonly project: string
  readonly environment: z.infer<typeof Environment> | null
  readonly event: PagesEvent | null
  readonly cursor: { readonly at: Position; readonly open: ReadonlyArray<string> } | null
  readonly maxAgeMs?: number
  readonly maxEvents: number
}

/**
 * Check a poll of {@link PAGES_DEPLOYMENT} before anything is sent.
 *
 * @throws {InvalidPollParams} For arguments outside the input schema, or a
 *   malformed cursor or one for different arguments.
 */
export function pagesPoll(params: PollParams): PagesPoll {
  const args = PagesArguments.safeParse(params.arguments)
  if (!args.success) {
    throw new InvalidPollParams(
      'Invalid arguments: account_id, project_name and an optional environment and event only'
    )
  }
  const poll = {
    accountId: args.data.account_id,
    project: args.data.project_name,
    environment: args.data.environment ?? null,
    event: args.data.event ?? null
  }
  const cursor = typeof params.cursor === 'string' ? decodeCursor(PagesCursor, params.cursor) : null
  if (
    cursor &&
    (cursor.account !== poll.accountId ||
      cursor.project !== poll.project ||
      cursor.environment !== poll.environment ||
      cursor.event !== poll.event)
  ) {
    throw new InvalidPollParams('The cursor belongs to different arguments')
  }
  return {
    ...poll,
    cursor: cursor && { at: cursor.at, open: cursor.open },
    maxAgeMs: params.maxAgeMs,
    maxEvents: Math.min(params.maxEvents ?? MOST_EVENTS_PER_POLL, MOST_EVENTS_PER_POLL)
  }
}

/** Where a deployment stands, from its latest stage. */
type Outcome = 'open' | 'succeeded' | 'failed' | 'canceled' | 'skipped'

function outcomeOf({ is_skipped, latest_stage: { name, status } }: Deployment): Outcome {
  if (is_skipped || status === 'skipped') {
    return 'skipped'
  }
  if (status === 'failure') {
    return 'failed'
  }
  if (status === 'canceled') {
    return 'canceled'
  }
  // A stage that succeeded before `deploy` leaves the deployment running.
  return status === 'success' && name === 'deploy' ? 'succeeded' : 'open'
}

function positionOf(deployment: Deployment): Position {
  return { created: deployment.created_on, id: deployment.id }
}

/**
 * A change in a deployment's life. `dropped` is a watched deployment that ended
 * without an event, `skipped` one created without a start event. `time` is when it happened, in UTC milliseconds: for a
 * finish, no earlier than the deployment's creation.
 */
interface Transition {
  readonly kind: PagesEvent | 'dropped' | 'skipped'
  readonly deployment: Deployment
  readonly time: number
}

function transitionOf(kind: Transition['kind'], deployment: Deployment): Transition {
  const ended = deployment.latest_stage.ended_on ?? deployment.created_on
  return {
    kind,
    deployment,
    time:
      kind === 'started' || kind === 'skipped'
        ? deployment.created_on
        : Math.max(ended, deployment.created_on)
  }
}

const isFinish = ({ kind }: Transition) => kind !== 'started' && kind !== 'skipped'

/** Chronological, then by ID, and a deployment's start before its finish. */
function compareTransitions(left: Transition, right: Transition) {
  if (left.time !== right.time) {
    return left.time - right.time
  }
  if (left.deployment.id !== right.deployment.id) {
    return left.deployment.id < right.deployment.id ? -1 : 1
  }
  return Number(isFinish(left)) - Number(isFinish(right))
}

async function readWindow(
  api: EventApi,
  poll: PagesPoll,
  enough: (seen: ReadonlyMap<string, Deployment>) => boolean
) {
  const seen = new Map<string, Deployment>()
  let ended = false
  for (let page = 1; page <= MOST_PAGES_PER_POLL && !ended; page++) {
    const query = new URLSearchParams()
    if (poll.environment) {
      query.set('env', poll.environment)
    }
    query.set('page', String(page))
    query.set('per_page', String(PER_PAGE))
    const envelope = await api.request(
      `${PAGES_DEPLOYMENTS_TEMPLATE.replace('{project_name}', poll.project)}?${query.toString()}`
    )
    const deployments = z.array(Deployment).max(PER_PAGE).safeParse(envelope.result)
    if (!deployments.success) {
      throw new EventApiError(502)
    }
    // A deployment created while the pages are read pushes an older one onto the next page.
    for (const deployment of deployments.data) {
      seen.set(deployment.id, deployment)
    }
    const totalPages = envelope.result_info?.total_pages
    ended = deployments.data.length < PER_PAGE || (totalPages !== undefined && page >= totalPages)
    if (enough(seen)) {
      break
    }
  }
  return { seen, ended }
}

function oldestCreation(seen: ReadonlyMap<string, Deployment>) {
  return Math.min(...[...seen.values()].map((deployment) => deployment.created_on))
}

function occurrence(poll: PagesPoll, transition: Transition & { kind: PagesEvent }) {
  const { deployment, kind } = transition
  return {
    eventId: `${poll.accountId}:${poll.project}:${deployment.id}:${kind}`,
    name: PAGES_DEPLOYMENT,
    timestamp: new Date(transition.time).toISOString(),
    data: {
      id: deployment.id,
      project_name: poll.project,
      environment: deployment.environment,
      event: kind
    }
  }
}

/**
 * Pages sorts by creation, not completion. The cursor tracks both the last
 * creation consumed and deployments that could still have a finish to report.
 * Each poll applies transitions in time order up to the first unsent match.
 *
 * @param api - The Cloudflare API, for the poll's account.
 * @param poll - The checked request.
 * @param now - The time the poll arrived.
 */
export async function pollPages(api: EventApi, poll: PagesPoll, now: number) {
  const watching = poll.event !== 'started'
  const answer = (
    events: Array<ReturnType<typeof occurrence>>,
    at: Position,
    open: Iterable<string>,
    flags: { truncated: boolean; hasMore: boolean }
  ) => ({
    events,
    cursor: encodeCursor({
      v: 1,
      account: poll.accountId,
      project: poll.project,
      environment: poll.environment,
      event: poll.event,
      at,
      open: [...open].sort()
    }),
    ...flags,
    nextPollMs: NEXT_POLL_MS
  })

  if (!poll.cursor) {
    const mark = { created: now, id: null }
    const { seen } = await readWindow(api, poll, () => !watching)
    const open = watching
      ? [...seen.values()].filter(
          (deployment) => deployment.created_on <= mark.created && outcomeOf(deployment) === 'open'
        )
      : []
    return answer(
      [],
      mark,
      open.map((deployment) => deployment.id),
      { truncated: false, hasMore: false }
    )
  }

  const mark = poll.cursor.at
  const open = new Set(poll.cursor.open)
  // The list sorts by `created_on` alone, so deployments of the mark's millisecond
  // can sit on either side of a page boundary. Only a strictly older one proves
  // every deployment after the mark was listed, unless the mark closes its millisecond.
  const reachedMark = (seen: ReadonlyMap<string, Deployment>) => {
    const oldest = oldestCreation(seen)
    return oldest < mark.created || (oldest === mark.created && mark.id === null)
  }
  const { seen, ended } = await readWindow(
    api,
    poll,
    (read) => reachedMark(read) && [...open].every((id) => read.has(id))
  )
  const overrun = !ended && !reachedMark(seen)
  // A window that doesn't reach the mark loses what lies between: say so once, and move past it.
  const gapEnd: Position = { created: oldestCreation(seen) - 1, id: null }
  const base = overrun && comparePositions(gapEnd, mark) > 0 ? gapEnd : mark
  const missing = [...open].some((id) => !seen.has(id))

  const transitions: Array<Transition> = []
  for (const deployment of seen.values()) {
    const outcome = outcomeOf(deployment)
    const watched = open.has(deployment.id)
    // Only closed milliseconds: another deployment can still land in the current one.
    const started =
      deployment.created_on < now && comparePositions(positionOf(deployment), base) > 0
    if (outcome === 'skipped') {
      // Consumed like a start, so skipped deployments never leave a gap behind the position.
      if (started) {
        transitions.push(transitionOf('skipped', deployment))
      }
      if (watched) {
        transitions.push(transitionOf('dropped', deployment))
      }
      continue
    }
    if (started) {
      transitions.push(transitionOf('started', deployment))
    }
    if (watching && (started || watched) && outcome !== 'open') {
      transitions.push(transitionOf(outcome === 'canceled' ? 'dropped' : outcome, deployment))
    }
  }
  transitions.sort(compareTransitions)

  const floor = poll.maxAgeMs === undefined ? -Infinity : now - poll.maxAgeMs
  const sent: Array<ReturnType<typeof occurrence>> = []
  const watchedNow = new Set([...open].filter((id) => seen.has(id)))
  let at = base
  let expired = false
  let hasMore = false
  for (const transition of transitions) {
    const { kind, deployment } = transition
    if (kind !== 'dropped' && kind !== 'skipped' && (poll.event === null || poll.event === kind)) {
      if (transition.time < floor) {
        expired = true
      } else if (sent.length === poll.maxEvents) {
        hasMore = true
        break
      } else {
        sent.push(occurrence(poll, { ...transition, kind }))
      }
    }
    // Starts come in creation order, so the last one consumed is the position reached.
    if (!isFinish(transition)) {
      const position = positionOf(deployment)
      at = comparePositions(position, at) > 0 ? position : at
      if (watching && kind === 'started') {
        watchedNow.add(deployment.id)
      }
    } else {
      watchedNow.delete(deployment.id)
    }
  }
  if (overrun && !hasMore) {
    // The rest of that millisecond may be unlisted: it is in the gap just flagged, so don't flag it again.
    at = { created: at.created, id: null }
  }
  return answer(sent, at, watchedNow, {
    truncated: expired || overrun || missing,
    hasMore
  })
}

/** What a poll's error says, by Cloudflare's status. */
export function pagesPollErrorMessage(status: number | undefined) {
  if (status === 401 || status === 403) {
    return 'Cloudflare refused to list Pages deployments: allow Pages Metadata Read for the account.'
  }
  if (status === 404) {
    return 'Cloudflare could not find that Pages project: check account_id and project_name.'
  }
  if (status === undefined) {
    return 'Polling Pages deployments failed. Poll again with the same cursor.'
  }
  return 'Cloudflare could not list Pages deployments. Poll again with the same cursor.'
}
