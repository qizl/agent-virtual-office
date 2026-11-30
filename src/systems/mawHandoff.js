import { ZONE_FLOOR_RECTS, isOnFloor, isOnObstacle } from './movementSystem.js'

// Keep the handoff offset away from the receiving sprite while remaining on the
// visible office floor. Both live and recorded choreography use this helper so
// the two paths cannot disagree about where a conversation takes place.
export function handoffApproachPoint(recipientSeat) {
  if (!recipientSeat || !Number.isFinite(recipientSeat.x) || !Number.isFinite(recipientSeat.y)) return null
  const candidates = [{ x: -36, y: 0 }, { x: 36, y: 0 }, { x: 0, y: 44 }, { x: -36, y: 24 }, { x: 36, y: 24 }]
  for (const delta of candidates) {
    const p = { x: recipientSeat.x + delta.x, y: recipientSeat.y + delta.y }
    if (p.x >= 24 && p.x <= 778 && p.y >= 64 && p.y <= 500 && isOnFloor(p.x, p.y) && !isOnObstacle(p.x, p.y)) return p
  }
  return null
}

// Bring the manager to the Office side of the gate. An ordinary member can
// meet the manager there without crossing into the manager-only entrance.
export function roleHandoffMeetingPoints(recipientSeat) {
  if (!recipientSeat) return null
  const office = ZONE_FLOOR_RECTS.mainOffice
  const recipient = { x: recipientSeat.x, y: office.y1 + 22 }
  const sender = handoffApproachPoint(recipient)
  if (!sender || !isOnFloor(recipient.x, recipient.y) || isOnObstacle(recipient.x, recipient.y)) return null
  return { recipient, sender }
}
