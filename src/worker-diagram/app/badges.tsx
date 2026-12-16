import { CloudflareLogo } from '@cloudflare/kumo'
import { InfoIcon, WarningCircleIcon } from '@phosphor-icons/react'
import type { CoverageTone } from './model'

/*
 * The card's small pieces, drawn with host colours: an On/Off pill with a status dot, the
 * dashboard's square count badge, its Worker glyph and blue dot, and the Open in Cloudflare button.
 * The button names where it goes with Cloudflare's cloud glyph, drawn in one colour, the button's
 * text colour: a destination mark on a link out to cloudflare.com, not branding on the response.
 * Both hosts ask for monochrome icons in their text colour, so it is never orange.
 */

export type ItemState = 'enabled' | 'disabled' | 'unknown'

export function StatusPill({
  state,
  onLabel = 'Enabled',
  offLabel = 'Disabled'
}: {
  state: ItemState
  onLabel?: string
  offLabel?: string
}) {
  const label = state === 'enabled' ? onLabel : state === 'unknown' ? 'Unknown' : offLabel
  return (
    <span className="wd-pill" data-state={state}>
      {label}
    </span>
  )
}

export function CountBadge({
  text,
  count,
  incomplete
}: {
  text: string
  count: number
  incomplete: boolean
}) {
  const tone = incomplete ? 'warn' : count > 0 ? undefined : 'empty'
  return (
    <span className="wd-badge" data-tone={tone} aria-hidden="true">
      {text}
    </span>
  )
}

export { WorkerIcon } from '../../mcp-apps/app-shell/worker-icon'

/** The blue dot at the end of the dashboard's Worker node header. */
export function WorkerDot() {
  return <span className="wd-live-dot" aria-hidden="true" />
}

/** "Open in Cloudflare": an outline button with the Cloudflare glyph in the text colour. */
export function OpenInCloudflare({
  workerName,
  onOpen
}: {
  workerName: string
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      className="wd-btn wd-btn-ghost wd-btn-cf wd-tap-target"
      data-action="openLink"
      aria-label={`Open ${workerName} in the Cloudflare dashboard`}
      onClick={onOpen}
    >
      <span className="wd-btn-cf-label">
        <CloudflareLogo
          variant="glyph"
          color="white"
          aria-hidden="true"
          className="wd-btn-cf-mark"
        />
        Open in Cloudflare
      </span>
    </button>
  )
}

/** The coverage banner's icon: information for a calm notice, a warning for a failed read. */
export function GapIcon({ tone, className }: { tone: CoverageTone | null; className?: string }) {
  const Icon = tone === 'notice' ? InfoIcon : WarningCircleIcon
  return <Icon size={13} weight="bold" className={className} aria-hidden="true" />
}
