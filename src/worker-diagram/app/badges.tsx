import { ArrowSquareOutIcon } from '@phosphor-icons/react'

/*
 * The card's small pieces, drawn with host colours: an On/Off pill with a status dot, the
 * dashboard's square count badge, its Worker glyph and blue dot, and the Open in Cloudflare button.
 * The host draws Cloudflare's logo above the card, so the button carries an outlined "open" icon
 * in the text colour, not the logo (ChatGPT: "Do not include your logo as part of the response").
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

/** "Open in Cloudflare": an outline button with a monochrome, outlined "open" icon. */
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
      className="wd-btn wd-btn-ghost wd-tap-target"
      data-action="openLink"
      aria-label={`Open ${workerName} in the Cloudflare dashboard`}
      onClick={onOpen}
    >
      <ArrowSquareOutIcon size={12} weight="bold" aria-hidden="true" />
      Open in Cloudflare
    </button>
  )
}
