import { CloudflareLogo } from '@cloudflare/kumo'
import { InfoIcon, WarningCircleIcon } from '@phosphor-icons/react'
import type { CoverageTone } from './model'

/*
 * The card's small pieces, drawn with host colours: an On/Off pill with a status dot, the
 * dashboard's square count badge (only for a partial read), its Worker glyph and blue dot, and the Open in Cloudflare button.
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
  incomplete
}: {
  text: string
  count: number
  incomplete: boolean
}) {
  // A whole read's count only restates the list under it; a partial one ("3+", "?") says more may be unread.
  if (!incomplete) {
    return null
  }
  return (
    <span className="wd-badge" data-tone="warn" aria-hidden="true">
      {text}
    </span>
  )
}

/** The dashboard's Worker glyph (Stratus `<Icon type="edgeworker" />`), in the text colour. */
export function WorkerIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="currentColor"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6.21 12.293l-3.215-4.3 3.197-4.178-.617-.842-3.603 4.712-.005.603 3.62 4.847.623-.842z" />
      <path d="M7.332 1.988H6.095l4.462 6.1-4.357 5.9h1.245L11.8 8.09 7.332 1.988z" />
      <path d="M9.725 1.988H8.472l4.533 6.027-4.533 5.973h1.255l4.303-5.67v-.603L9.725 1.988z" />
    </svg>
  )
}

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
