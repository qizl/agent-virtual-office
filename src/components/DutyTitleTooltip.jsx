import React, { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { CARD } from '../systems/officePalette'

export default function DutyTitleTooltip({ anchor }) {
  const tooltip = useRef(null)
  useLayoutEffect(() => {
    const tip = tooltip.current
    const { ownerDocument } = anchor
    const view = ownerDocument.defaultView
    function place() {
      if (!anchor.isConnected || anchor.scrollWidth <= anchor.clientWidth) {
        tip.style.visibility = 'hidden'
        return
      }
      const { left, top, bottom } = anchor.getBoundingClientRect()
      const { offsetWidth, offsetHeight } = tip
      const { clientWidth, clientHeight } = ownerDocument.documentElement
      const above = top - offsetHeight - 6
      tip.style.left = `${Math.max(8, Math.min(left, clientWidth - offsetWidth - 8))}px`
      tip.style.top = `${Math.max(8, Math.min(above >= 8 ? above : bottom + 6, clientHeight - offsetHeight - 8))}px`
      tip.style.visibility = 'visible'
    }
    place()
    view.addEventListener('resize', place)
    return () => view.removeEventListener('resize', place)
  })

  return createPortal(
    <div ref={tooltip} role="tooltip"
      className="pointer-events-none fixed z-50 w-max max-w-[min(24rem,calc(100vw-16px))] rounded-md px-2 py-1 text-sm [overflow-wrap:anywhere] shadow-md"
      style={{ color: CARD.ink, background: CARD.paper, border: `1px solid ${CARD.line}`, visibility: 'hidden' }}>
      {anchor.textContent}
    </div>,
    anchor.ownerDocument.body,
  )
}
