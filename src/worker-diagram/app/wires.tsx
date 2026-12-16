import { useLayoutEffect, useRef, useState } from 'react'

type Box = { left: number; right: number; top: number; bottom: number; mid: number }
type WirePath = { id: string; d: string; arrow: string }

// Allow for the rounded stroke and half-pixel snapping so at least 4px stays clear.
export const WIRE_INSET = 5
const R = 4
const snap = (v: number) => Math.round(v * 2) / 2

function measureBox(el: Element, origin: DOMRect): Box {
  const r = el.getBoundingClientRect()
  const anchor = el.querySelector('[data-fs-anchor]')?.getBoundingClientRect() ?? r
  return {
    left: r.left - origin.left,
    right: r.right - origin.left,
    top: r.top - origin.top,
    bottom: r.bottom - origin.top,
    mid: (anchor.top + anchor.bottom) / 2 - origin.top
  }
}

/** Rounded orthogonal elbow moving right from (x1, y1) to (x2, y2), turning vertically at xTurn. */
function elbowRight(x1: number, y1: number, x2: number, y2: number, xTurn: number): string {
  if (Math.abs(y1 - y2) < 1) {
    return `M${snap(x1)} ${snap(y1)}H${snap(x2)}`
  }
  const dy = Math.sign(y2 - y1)
  const r = Math.min(R, Math.abs(y2 - y1) / 2, Math.abs(xTurn - x1), Math.abs(x2 - xTurn))
  return [
    `M${snap(x1)} ${snap(y1)}`,
    `H${snap(xTurn - r)}`,
    `Q${snap(xTurn)} ${snap(y1)} ${snap(xTurn)} ${snap(y1 + dy * r)}`,
    `V${snap(y2 - dy * r)}`,
    `Q${snap(xTurn)} ${snap(y2)} ${snap(xTurn + r)} ${snap(y2)}`,
    `H${snap(x2)}`
  ].join('')
}

function arrowRight(x: number, y: number): string {
  return `M${snap(x - 6)} ${snap(y - 3.5)}L${snap(x)} ${snap(y)}L${snap(x - 6)} ${snap(y + 3.5)}`
}

interface WireLayout {
  readonly wires: ReadonlyArray<WirePath>
  readonly w: number
  readonly h: number
}

function computeFullscreenWires(root: HTMLElement): WireLayout {
  const origin = root.getBoundingClientRect()
  const workerEl = root.querySelector('[data-fs-worker]')
  if (!workerEl || origin.width < 1 || origin.height < 1) {
    return { wires: [], w: 0, h: 0 }
  }
  const W = measureBox(workerEl, origin)
  const wires: Array<WirePath> = []

  const inputs = Array.from(root.querySelectorAll('[data-fs-in]')).map((el) => ({
    id: `in-${el.getAttribute('data-fs-in') ?? ''}`,
    b: measureBox(el, origin)
  }))
  const horizontalInputs = inputs.filter((i) => i.b.right <= W.left + 2)
  if (horizontalInputs.length > 0) {
    const xTurn = (Math.max(...horizontalInputs.map((i) => i.b.right)) + W.left) / 2
    const arr = arrowRight(W.left - WIRE_INSET, W.mid)
    for (const item of horizontalInputs) {
      wires.push({
        id: item.id,
        d: elbowRight(item.b.right + WIRE_INSET, item.b.mid, W.left - WIRE_INSET, W.mid, xTurn),
        arrow: arr
      })
    }
  }

  const outputs = Array.from(root.querySelectorAll('[data-fs-out]')).map((el) => ({
    id: `out-${el.getAttribute('data-fs-out') ?? ''}`,
    b: measureBox(el, origin)
  }))
  const horizontalOutputs = outputs.filter((o) => o.b.left >= W.right - 2)
  if (horizontalOutputs.length > 0) {
    const xTurn = (W.right + Math.min(...horizontalOutputs.map((o) => o.b.left))) / 2
    for (const item of horizontalOutputs) {
      wires.push({
        id: item.id,
        d: elbowRight(W.right + WIRE_INSET, W.mid, item.b.left - WIRE_INSET, item.b.mid, xTurn),
        arrow: arrowRight(item.b.left - WIRE_INSET, item.b.mid)
      })
    }
  }

  return { wires, w: Math.ceil(origin.width), h: Math.ceil(origin.height) }
}

/** Measured SVG bus for the fullscreen 3-column Stratus canvas. */
export function FullscreenWires({ depKey }: { depKey: string }) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [layout, setLayout] = useState<WireLayout>({
    wires: [],
    w: 0,
    h: 0
  })

  useLayoutEffect(() => {
    const root = svgRef.current?.parentElement
    if (!root) {
      return
    }
    let raf = 0
    const measure = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => setLayout(computeFullscreenWires(root)))
    }
    setLayout(computeFullscreenWires(root))
    const ro = new ResizeObserver(measure)
    ro.observe(root)
    // A height-only resize can change the Worker's alignment without resizing any node.
    window.addEventListener('resize', measure)
    root
      .querySelectorAll('[data-fs-in], [data-fs-worker], [data-fs-out]')
      .forEach((el) => ro.observe(el))
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', measure)
      ro.disconnect()
    }
  }, [depKey])

  const arrows = Array.from(new Set(layout.wires.map((w) => w.arrow)))
  return (
    <svg
      ref={svgRef}
      className="wd-fs-wires"
      width={layout.w}
      height={layout.h}
      viewBox={`0 0 ${layout.w || 1} ${layout.h || 1}`}
      aria-hidden="true"
    >
      {/* One path, painted once: wires sharing a trunk don't draw it darker where they overlap. */}
      {layout.wires.length ? (
        <path
          d={[...layout.wires.map((w) => w.d), ...arrows].join('')}
          className="wd-fs-wire-path"
        />
      ) : null}
    </svg>
  )
}
