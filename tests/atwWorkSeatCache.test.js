// CR-15 work-seat association cache: persistence round-trip, damage handling,
// pruning, and the history roster honoring cached bindings. Run with vitest.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadWorkSeatCache, saveWorkSeatCache } from '../src/systems/atwWorkSeatCache.js'
import { historyRosterFor, startDashboardIntegration } from '../src/inference/dashboardIntegration.js'
import { workSeatFor } from '../src/systems/atwChoreography.js'
import { useOfficeStore } from '../src/systems/store.js'

// The vitest default environment has no localStorage — stub the tiny surface
// the cache uses so the real read/write/prune paths are exercised.
class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null }
  setItem(key, value) { this.map.set(key, String(value)) }
  removeItem(key) { this.map.delete(key) }
  clear() { this.map.clear() }
}

const stepsWith = (members) => [{ snapshot: { members: members.map(({ id, role }) => ({ id, role, status: 'working' })) } }]

describe('atwWorkSeatCache', () => {
  beforeEach(() => {
    globalThis.localStorage = new MemoryStorage()
  })
  afterEach(() => {
    delete globalThis.localStorage
    useOfficeStore.getState().setAtwWorkSeatCache(null)
  })

  it('round-trips one task member↔seat bindings', () => {
    const seats = { 'executor-1': { x: 340, y: 364 }, 'reviewer-1': { x: 140, y: 384 } }
    saveWorkSeatCache('proj', 'task-a', seats)
    const loaded = loadWorkSeatCache('proj', 'task-a')
    expect(loaded.get('executor-1')).toEqual({ x: 340, y: 364 })
    expect(loaded.get('reviewer-1')).toEqual({ x: 140, y: 384 })
    expect(loadWorkSeatCache('proj', 'task-b')).toBeNull() // per-task isolation
  })

  it('filters invalid entries and keeps the first claimant of a duplicated seat', () => {
    saveWorkSeatCache('proj', 'task-a', {
      'ok-1': { x: 340, y: 364 },
      bad: { x: Number.NaN, y: 100 },
      'ok-2': { x: 340, y: 364 }, // duplicate seat — cache damage
    })
    const loaded = loadWorkSeatCache('proj', 'task-a')
    expect(loaded.size).toBe(1)
    expect(loaded.has('ok-1')).toBe(true)
    expect(loaded.has('ok-2')).toBe(false)
  })

  it('ignores corrupted storage and rebuilds on the next save', () => {
    globalThis.localStorage.setItem('avo:atw-work-seats:v1', '{broken json')
    expect(loadWorkSeatCache('proj', 'task-a')).toBeNull()
    saveWorkSeatCache('proj', 'task-a', { 'executor-1': { x: 340, y: 364 } })
    expect(loadWorkSeatCache('proj', 'task-a').get('executor-1')).toEqual({ x: 340, y: 364 })
  })

  it('prunes to the eight most recently written tasks', () => {
    for (let i = 0; i < 9; i += 1) {
      saveWorkSeatCache('proj', `task-${i}`, { 'executor-1': { x: 340 + i, y: 364 } })
    }
    expect(loadWorkSeatCache('proj', 'task-0')).toBeNull() // oldest evicted
    expect(loadWorkSeatCache('proj', 'task-8').get('executor-1')).toEqual({ x: 348, y: 364 })
    expect(loadWorkSeatCache('proj', 'task-1').get('executor-1')).toEqual({ x: 341, y: 364 })
  })

  it('keeps the newest task after a page reload resets the module counter', () => {
    const previous = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
      JSON.stringify(['proj', `old-${i}`]), { rank: 100 + i, seats: { old: { x: 340, y: 364 } } },
    ]))
    globalThis.localStorage.setItem('avo:atw-work-seats:v1', JSON.stringify(previous))
    saveWorkSeatCache('proj', 'new', { member: { x: 460, y: 364 } })
    expect(loadWorkSeatCache('proj', 'new')?.get('member')).toEqual({ x: 460, y: 364 })
    expect(loadWorkSeatCache('proj', 'old-0')).toBeNull()
  })

  it('reserves a later historical member before allocating a newcomer', () => {
    const established = workSeatFor('executor', 0)
    const roster = historyRosterFor(stepsWith([
      { id: 'new', role: 'executor' }, { id: 'established', role: 'executor' },
    ]), new Map([['established', established]]))
    expect(roster['established~executor'].atw.workSeat).toEqual(established)
    expect(roster['new~executor'].atw.workSeat).not.toEqual(established)
  })

  it('history roster honors cached bindings; manager stays on the gate; uncached fill freely', () => {
    saveWorkSeatCache('proj', 'task-a', {
      'executor-1': { x: 460, y: 364 },
      'decision-maker-1': { x: 260, y: 264 },
      'manager-1': { x: 500, y: 500 }, // cache must never move the manager off the gate
    })
    const roster = historyRosterFor(stepsWith([
      { id: 'manager-1', role: 'manager' },
      { id: 'decision-maker-1', role: 'decision-maker' },
      { id: 'executor-1', role: 'executor' },
      { id: 'executor-2', role: 'executor' },
    ]), loadWorkSeatCache('proj', 'task-a'))
    const seatOf = (key) => Object.values(roster).find((entry) => entry.atw.key === key).atw.workSeat
    expect(seatOf('executor-1')).toEqual({ x: 460, y: 364 })
    expect(seatOf('decision-maker-1')).toEqual({ x: 260, y: 264 })
    expect(seatOf('manager-1')).toEqual({ x: 100, y: 80 }) // CR-2 gate
    // the uncached second executor fills a free seat, never a cached one
    expect(JSON.stringify(seatOf('executor-2'))).not.toBe(JSON.stringify({ x: 460, y: 364 }))
    // every seat is unique across the roster
    const signatures = Object.values(roster).map((entry) => `${entry.atw.workSeat.x},${entry.atw.workSeat.y}`)
    expect(new Set(signatures).size).toBe(signatures.length)
  })

  it('a roster change keeps cached members pinned and re-randomizes only newcomers', () => {
    saveWorkSeatCache('proj', 'task-a', {
      'executor-1': { x: 340, y: 364 },
      'executor-gone': { x: 460, y: 364 },
    })
    const roster = historyRosterFor(stepsWith([
      { id: 'executor-1', role: 'executor' },
      { id: 'executor-new', role: 'executor' },
    ]), loadWorkSeatCache('proj', 'task-a'))
    const seatOf = (key) => Object.values(roster).find((entry) => entry.atw.key === key).atw.workSeat
    expect(seatOf('executor-1')).toEqual({ x: 340, y: 364 }) // pinned
    const signatures = Object.values(roster).map((entry) => `${entry.atw.workSeat.x},${entry.atw.workSeat.y}`)
    expect(new Set(signatures).size).toBe(signatures.length) // newcomer got a free seat
  })
})

// Store build-time consult (the user-visible half of CR-15): a reloaded task
// must MOUNT figures at their cached desks — the build-time workSeat stamp runs
// before the choreographer, so a random stamp here would visibly change the
// association before any later correction.
describe('CR-15 store build-time seat consult', () => {
  beforeEach(() => {
    globalThis.localStorage = new MemoryStorage()
  })
  afterEach(() => {
    delete globalThis.localStorage
    useOfficeStore.getState().setAtwWorkSeatCache(null)
  })

  function atwEnvelope(members) {
    return { server_epoch: 1, seq: 1,
      snapshot: { schema: 'avo.atw-snapshot/1', workflow: 'ATW 流程', quality: 'ok', quality_detail: null,
        terminal: null, sampled_at: 1000,
        members: members.map(({ id, role, status }) => ({
          id, role, status, label: id, round: 1, task_kind: 'dev', verdict: null })) } }
  }

  it('a reloaded task mounts members at their cached desks', () => {
    const store = useOfficeStore
    store.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null })
    saveWorkSeatCache('proj', 'task-a', { 'executor-1': { x: 460, y: 364 }, 'reviewer-1': { x: 140, y: 384 } })
    store.getState().setAtwWorkSeatCache(loadWorkSeatCache('proj', 'task-a'))
    store.getState().applyAtwSnapshot(atwEnvelope([
      { id: 'manager-1', role: 'manager', status: 'working' },
      { id: 'executor-1', role: 'executor', status: 'working' },
      { id: 'reviewer-1', role: 'reviewer', status: 'working' },
    ]))
    const agents = store.getState().agents
    const agentOf = (key) => Object.values(agents).find((agent) => agent.atw?.key === key)
    expect(agentOf('executor-1').atw.workSeat).toEqual({ x: 460, y: 364 })
    expect(agentOf('executor-1').position).toEqual({ x: 460, y: 364 }) // mounts AT the cached desk
    expect(agentOf('reviewer-1').atw.workSeat).toEqual({ x: 140, y: 384 })
    expect(agentOf('reviewer-1').position).toEqual({ x: 140, y: 384 })
    expect(agentOf('manager-1').position).toEqual({ x: 100, y: 80 }) // CR-2 gate
  })

  it('an absent cache keeps the random allocation unique without crashing', () => {
    const store = useOfficeStore
    store.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null })
    store.getState().setAtwWorkSeatCache(null)
    store.getState().applyAtwSnapshot(atwEnvelope([
      { id: 'executor-1', role: 'executor', status: 'working' },
      { id: 'executor-2', role: 'executor', status: 'working' },
    ]))
    const [a, b] = Object.values(store.getState().agents).map((agent) => agent.atw.workSeat)
    expect(`${a.x},${a.y}`).not.toBe(`${b.x},${b.y}`)
  })

  it('reserves all cached seats before building earlier uncached members', () => {
    const store = useOfficeStore
    const established = workSeatFor('executor', 0)
    store.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null })
    store.getState().setAtwWorkSeatCache(new Map([['established', established]]))
    store.getState().applyAtwSnapshot(atwEnvelope([
      { id: 'new', role: 'executor', status: 'working' },
      { id: 'established', role: 'executor', status: 'working' },
    ]))
    expect(store.getState().agents['established~executor'].position).toEqual(established)
    expect(store.getState().agents['new~executor'].atw.workSeat).not.toEqual(established)
  })

  it('rejects unsafe cached geometry while keeping other established desks', () => {
    const store = useOfficeStore
    store.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null })
    store.getState().setAtwWorkSeatCache(new Map([
      ['invalid', { x: 700, y: 150 }], // meeting table, outside the working area
      ['established', { x: 460, y: 364 }],
    ]))
    store.getState().applyAtwSnapshot(atwEnvelope([
      { id: 'invalid', role: 'executor', status: 'working' },
      { id: 'established', role: 'executor', status: 'working' },
    ]))
    expect(store.getState().agents['invalid~executor'].atw.workSeat).not.toEqual({ x: 700, y: 150 })
    expect(store.getState().agents['established~executor'].atw.workSeat).toEqual({ x: 460, y: 364 })
  })
})

describe('Dashboard workstation persistence lifecycle', () => {
  let stop
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('localStorage', new MemoryStorage())
    useOfficeStore.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null,
      isPaused: false, dashboardHistory: null, dashboardRetry: 0, dashboardHistoryToggle: 0 })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true,
      data: { server_epoch: 1, seq: 1, snapshot: { schema: 'avo.atw-snapshot/1', workflow: 'develop',
        terminal: null, quality: 'ok', quality_detail: null, sampled_at: 1000, execution_state: 'started',
        members: [{ id: 'member', role: 'executor', status: 'working', label: 'work', detail: null,
          round: 1, task_kind: 'dev', verdict: null, terminate: null, stalled: false }] } } }) })))
  })
  afterEach(() => {
    stop?.(); stop = null; useOfficeStore.getState().setAtwWorkSeatCache(null)
    vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
  })

  it('persists the accepted binding before a quick navigation can discard its timer', async () => {
    stop = startDashboardIntegration(useOfficeStore, { project: 'proj', task: 'quick' })
    await vi.advanceTimersByTimeAsync(0)
    const assigned = useOfficeStore.getState().agents['member~executor'].atw.workSeat
    expect(loadWorkSeatCache('proj', 'quick')?.get('member')).toEqual(assigned)
    stop(); stop = null
    expect(loadWorkSeatCache('proj', 'quick')?.get('member')).toEqual(assigned)
  })

  it('does not rewrite unchanged bindings on each background poll', async () => {
    const writes = vi.spyOn(globalThis.localStorage, 'setItem')
    stop = startDashboardIntegration(useOfficeStore, { project: 'proj', task: 'poll' })
    await vi.advanceTimersByTimeAsync(0)
    expect(writes).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(6000)
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('persists additions on reconnect and leaves no delayed write after task replacement', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const first = await (await fetch()).json()
    const next = structuredClone(first)
    next.data.seq = 2
    next.data.snapshot.members.unshift({ ...next.data.snapshot.members[0], id: 'new-member' })
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, status: 200, json: async () => first })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ok: true, status: 200, json: async () => next })
    stop = startDashboardIntegration(useOfficeStore, { project: 'proj', task: 'reconnect' })
    await vi.advanceTimersByTimeAsync(0)
    const established = useOfficeStore.getState().agents['member~executor'].atw.workSeat
    await vi.advanceTimersByTimeAsync(4000)
    const saved = loadWorkSeatCache('proj', 'reconnect')
    expect(saved.get('member')).toEqual(established)
    expect(saved.get('new-member')).toEqual(useOfficeStore.getState().agents['new-member~executor'].atw.workSeat)
    stop(); stop = null
    const raw = globalThis.localStorage.getItem('avo:atw-work-seats:v1')
    await vi.advanceTimersByTimeAsync(1000)
    expect(globalThis.localStorage.getItem('avo:atw-work-seats:v1')).toBe(raw)
  })
})
