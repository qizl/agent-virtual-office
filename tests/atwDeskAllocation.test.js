import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Identity shuffle assigns reviewers the one-desk corner: the reported edge.
let store, historyRosterFor, workSeatFor
const desks = [
  { x: 340, y: 364 }, { x: 460, y: 364 }, { x: 400, y: 244 }, { x: 520, y: 244 },
  { x: 260, y: 264 }, { x: 140, y: 264 }, { x: 140, y: 384 },
]
const atDesk = (point) => desks.some((desk) => desk.x === point.x && desk.y === point.y)
const members = [
  { id: 'dm', role: 'decision-maker' }, { id: 'e1', role: 'executor' },
  { id: 'e2', role: 'executor' }, { id: 'mgr', role: 'manager' },
  { id: 'r1', role: 'reviewer' }, { id: 'r2', role: 'reviewer' },
].map((member) => ({ ...member, status: 'idle' }))
const oldBindings = () => new Map([
  ['dm', { x: 260, y: 264 }], ['e1', { x: 340, y: 364 }], ['e2', { x: 460, y: 364 }],
  ['r1', { x: 140, y: 384 }], ['r2', { x: 450, y: 300 }],
])
const envelope = (roster = members) => ({
  server_epoch: 1, seq: 1,
  snapshot: { schema: 'avo.atw-snapshot/1', workflow: 'active', quality: 'ok', terminal: null,
    sampled_at: 1, execution_state: 'started', members: roster },
})
const roleSeats = (agents) => Object.values(agents).filter((agent) => agent.atw.role !== 'manager')
const key = (point) => JSON.stringify(point)

beforeAll(async () => {
  vi.resetModules()
  vi.spyOn(Math, 'random').mockReturnValue(0.99)
  ;({ useOfficeStore: store } = await import('../src/systems/store.js'))
  ;({ historyRosterFor } = await import('../src/inference/dashboardIntegration.js'))
  ;({ workSeatFor } = await import('../src/systems/atwChoreography.js'))
})
beforeEach(() => {
  store.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null, isPaused: false })
  store.getState().setAtwWorkSeatCache(null)
})
afterAll(() => { store.getState().setAtwWorkSeatCache(null); vi.restoreAllMocks() })

describe('Physical desks before office-floor overflow', () => {
  it('offers a real desk after the one-seat reviewer cluster is exhausted', () => {
    expect(atDesk(workSeatFor('reviewer', 1))).toBe(true)
  })

  it('places all five non-manager members at distinct real desks', () => {
    store.getState().applyAtwSnapshot(envelope())
    const seats = roleSeats(store.getState().agents).map((agent) => agent.atw.workSeat)
    expect(seats.every(atDesk)).toBe(true)
    expect(new Set(seats.map(key)).size).toBe(5)
  })

  it('repairs old overflow on re-entry without moving established desk owners', () => {
    const cache = oldBindings()
    store.getState().setAtwWorkSeatCache(cache)
    store.getState().applyAtwSnapshot(envelope())
    const agents = store.getState().agents
    expect(atDesk(agents['r2~reviewer'].atw.workSeat)).toBe(true)
    expect(agents['r2~reviewer'].position).toEqual(agents['r2~reviewer'].atw.workSeat)
    for (const member of members.filter((m) => !['r2', 'mgr'].includes(m.id))) {
      expect(agents[member.id + '~' + member.role].atw.workSeat).toEqual(cache.get(member.id))
    }
  })

  it('uses the same real desk during recorded history compilation', () => {
    const roster = historyRosterFor([{ snapshot: { members } }], oldBindings())
    expect(atDesk(roster['r2~reviewer'].atw.workSeat)).toBe(true)
    expect(new Set(roleSeats(roster).map((agent) => key(agent.atw.workSeat))).size).toBe(5)
    for (const member of members.filter((m) => !['r2', 'mgr'].includes(m.id))) {
      expect(roster[member.id + '~' + member.role].atw.workSeat).toEqual(oldBindings().get(member.id))
    }
  })

  it('preserves cached overflow when all seven desks have established owners', () => {
    const roster = [...Array.from({ length: 7 }, (_, i) => ({ id: 'desk' + i, role: 'executor', status: 'idle' })),
      { id: 'extra', role: 'reviewer', status: 'idle' }]
    const cache = new Map(desks.map((desk, i) => ['desk' + i, desk]))
    cache.set('extra', { x: 450, y: 300 })
    store.getState().setAtwWorkSeatCache(cache)
    store.getState().applyAtwSnapshot(envelope(roster))
    expect(store.getState().agents['extra~reviewer'].atw.workSeat).toEqual(cache.get('extra'))
  })
})
