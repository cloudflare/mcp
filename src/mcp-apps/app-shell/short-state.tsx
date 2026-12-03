import { Button } from '@cloudflare/kumo'
import { WarningCircleIcon } from '@phosphor-icons/react'

/** What a short state's action does: one button, such as Try again. */
export interface ShortStateAction {
  readonly label: string
  readonly onClick: () => void
}

export interface ShortStateProps {
  /** For CSS and tests: `pending`, `cancelled`, `malformed`, `disconnected`, or an App's own. */
  readonly state: string
  /** `danger` puts a warning glyph before the title (a failure); `neutral` has none (a cancel, a wait). */
  readonly tone?: 'neutral' | 'danger'
  /** `alert` for a failure the user should hear now; `status` for anything else. */
  readonly live?: 'status' | 'alert'
  readonly title: string
  /** What the state is about, such as the Worker or database the call named. */
  readonly subject?: string
  readonly body?: string
  readonly action?: ShortStateAction
}

/**
 * A state with little to say (loading, cancelled, a result that can't be
 * shown, no host): its title, what it's about and one sentence at the card's
 * top start, an optional action under them, and a dashed drawing standing on
 * the card's floor behind the copy's end. The card is at least
 * `--mcp-app-short-state-height` tall (200 px in ChatGPT), so the frame is
 * never a thin strip and the drawing has room. Styles: `short-state.css`,
 * which `base.css` imports; an App without `base.css` imports it itself.
 *
 * role="status" (or "alert") rather than <output>: an explicit live region is
 * announced in every screen reader; <output>'s implicit one isn't.
 */
export function ShortState({
  state,
  tone = 'neutral',
  live = 'status',
  title,
  subject,
  body,
  action
}: ShortStateProps) {
  return (
    <section className="mcp-app-state" data-state={state} data-tone={tone}>
      <div className="mcp-ss-copy" role={live}>
        <h2 className="mcp-ss-title">
          {tone === 'danger' && (
            <WarningCircleIcon
              className="mcp-ss-glyph"
              size={16}
              weight="fill"
              aria-hidden="true"
            />
          )}
          <span>{title}</span>
        </h2>
        {subject && (
          <p className="mcp-ss-subject">
            <bdi>{subject}</bdi>
          </p>
        )}
        {body && <p className="mcp-ss-body">{body}</p>}
      </div>
      {action && (
        <Button variant="outline" size="sm" className="mcp-ss-action" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
      <div className="mcp-ss-stage" aria-hidden="true">
        <ShortStateArt />
      </div>
    </section>
  )
}

/**
 * The dashed cloud of circles the usage alert draws for an empty or failed
 * read, in the text colour at low ink; its dashes crawl unless the user
 * prefers reduced motion.
 */
function ShortStateArt() {
  const line = { stroke: 'currentColor', strokeWidth: 1.5 }
  const dash = { ...line, strokeDasharray: '3 3' }
  return (
    <svg
      className="mcp-ss-art"
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="xMidYMax meet"
      viewBox="0 0 455 209"
      fill="none"
    >
      <circle cx="114.453" cy="113.587" r="48.4347" {...dash} className="mcp-ss-dash-r" />
      <line
        x1="208.629"
        y1="207.904"
        x2="4.24023"
        y2="207.904"
        {...dash}
        className="mcp-ss-dash-r"
      />
      <line
        x1="449.281"
        y1="207.943"
        x2="280.042"
        y2="207.943"
        {...dash}
        className="mcp-ss-dash-r"
      />
      <line x1="280.93" y1="207.939" x2="208.946" y2="207.939" {...line} />
      <path
        d="M449.299 208.419C452.346 199.411 453.999 189.761 453.999 179.725C453.999 130.292 413.926 90.2192 364.494 90.2192C315.061 90.2192 274.988 130.292 274.988 179.725C274.988 189.761 276.641 199.411 279.688 208.419"
        {...dash}
        className="mcp-ss-dash"
      />
      <path
        d="M142.289 208.277C142.952 204.384 143.299 200.383 143.299 196.302C143.299 157.246 111.639 125.587 72.5835 125.586C33.5269 125.586 1.86365 157.245 1.86328 196.302C1.86328 200.384 2.21464 204.384 2.87857 208.277"
        {...dash}
        className="mcp-ss-dash"
      />
      <path
        d="M314.396 208.419C314.458 206.848 314.498 205.27 314.498 203.684C314.498 137.921 261.188 84.6075 195.425 84.6064C129.662 84.6064 76.3477 137.92 76.3477 203.684C76.3477 205.27 76.3882 206.848 76.4496 208.419"
        {...dash}
        className="mcp-ss-dash"
      />
      <path
        d="M244.943 0.835938C303.403 0.835938 350.883 47.8566 351.622 106.141L351.631 107.52C351.631 153.749 322.222 193.108 281.094 207.919H208.798C167.669 193.109 138.261 153.749 138.261 107.52C138.261 48.6007 186.025 0.8368 244.943 0.835938Z"
        fill="url(#mcp-ss-hatch)"
        {...line}
      />
      <defs>
        <pattern
          id="mcp-ss-hatch"
          patternUnits="userSpaceOnUse"
          patternTransform="matrix(17.55 0 0 17.55 137.762 0.336914)"
          preserveAspectRatio="none"
          viewBox="0 0 16.32 16.32"
          width="1.5"
          height="1.5"
        >
          <use href="#mcp-ss-hatch-inner" transform="translate(-16.32 -16.32)" />
          <use href="#mcp-ss-hatch-inner" transform="translate(0 -16.32)" />
          <use href="#mcp-ss-hatch-inner" transform="translate(-16.32 0)" />
          <g id="mcp-ss-hatch-inner">
            <line x1="17.3536" y1="0.353553" x2="0.353554" y2="17.3536" stroke="currentColor" />
          </g>
        </pattern>
      </defs>
    </svg>
  )
}
