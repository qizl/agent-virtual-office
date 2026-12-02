import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ZONE_FLOOR_RECTS } from '../src/systems/movementSystem.js'
import { useOfficeStore } from '../src/systems/store.js'
import {
  restSeatFor,
  workSeatFor,
  REST_SEATS,
  violatesMemberZone,
  phaseOf,
  behaviorFor,
  wanderPoint,
  wanderCandidates,
  planChoreography,
  startAtwChoreography,
  STAGGER_MS,
  MANAGER_GATE,
  clampToMemberZone,
} from '../src/systems/atwChoreography.js'

// Zone rules (plan §5.1): the manager may enter every area; other members may
// enter the meeting room, the main office and BOTH bottom rooms (lounge,
// research) — never the entrance area where the gate sits. Rest SEATS live in
// the meeting room only (§4.2: the bottom rooms are wander scenery).

const ENTRANCE = { x1: 0, y1: 0, x2: 598, y2: 148 }
const MEETING = ZONE_FLOOR_RECTS.meetingRoom
const MAIN = ZONE_FLOOR_RECTS.mainOffice
const LOUNGE = ZONE_FLOOR_RECTS.lounge
const RESEARCH = ZONE_FLOOR_RECTS.research

function member(id, role, status) {
  return { id, role, status }
}

describe('atw choreography planning', () => {
  it('rest seats land inside the meeting room, stay stable and seat everyone uniquely', () => {
    for (const id of ['aaa001', 'bbb002', 'ccc003']) {
      const { seat } = restSeatFor(id)
      expect(inRect(seat, MEETING)).toBe(true)
      expect(violatesMemberZone(seat)).toBe(false)
      expect(restSeatFor(id).seat).toEqual(seat) // stable per member
    }
    // the pool seats a full 50-member snapshot without sharing a chair
    const taken = new Set()
    const seen = new Set()
    for (let i = 0; i < 50; i++) {
      const assigned = restSeatFor(`m${i}`, taken)
      taken.add(assigned.index)
      seen.add(`${assigned.seat.x},${assigned.seat.y}`)
    }
    expect(seen.size).toBe(50)
  })

  it('work seats land in the main office; extras use overflow seats', () => {
    // CR-2: the manager's work seat is the GATE (entrance zone, manager-only)
    expect(workSeatFor('manager', 0)).toEqual(MANAGER_GATE)
    for (const role of ['decision-maker', 'executor', 'reviewer']) {
      const base = workSeatFor(role, 0)
      expect(inRect(base, MAIN)).toBe(true)
    }
    for (let n = 1; n <= 5; n++) {
      const extra = workSeatFor('executor', n)
      expect(inRect(extra, MAIN)).toBe(true)
    }
  })

  it('the extra-seat pool seats a whole 50-member role uniquely and zone-safe', () => {
    const seats = []
    for (let n = 1; n <= 49; n++) seats.push(workSeatFor('executor', n)) // 49 extras = worst valid snapshot
    const keys = seats.map((s) => `${s.x},${s.y}`)
    expect(new Set(keys).size).toBe(seats.length) // no wrap-around collisions
    for (const seat of seats) {
      expect(violatesMemberZone(seat)).toBe(false) // never in the entrance area
      expect(inRect(seat, MAIN)).toBe(true)
    }
  })

  it('member targets never violate the entrance zone (gate room)', () => {
    for (let i = 0; i < 40; i++) {
      expect(violatesMemberZone(restSeatFor(`m${i}`).seat)).toBe(false)
    }
    for (const role of ['decision-maker', 'executor', 'reviewer']) {
      expect(violatesMemberZone(workSeatFor(role, 0))).toBe(false)
    }
    // the manager's own working seat is inside the entrance area — allowed for manager only
    expect(violatesMemberZone(MANAGER_GATE)).toBe(true)
  })

  it('wander points stay inside the rest areas (meeting room, lounge, research)', () => {
    for (let i = 0; i < 40; i++) {
      const p = wanderPoint(() => (i % 7) / 7)
      const inRest = inRect(p, MEETING) || inRect(p, LOUNGE) || inRect(p, RESEARCH)
      expect(inRest).toBe(true)
      expect(violatesMemberZone(p)).toBe(false)
      // CR-9 visibility: the sprite body (~32px above the feet) must not clip
      expect(p.y).toBeGreaterThanOrEqual(48)
      expect(p.x).toBeGreaterThanOrEqual(24)
      expect(p.x).toBeLessThanOrEqual(778)
    }
  })

  it('CR-9: every rest seat renders fully inside the visible map (no clipped bodies)', () => {
    for (const seat of REST_SEATS) {
      expect(seat.y).toBeGreaterThanOrEqual(56) // head (≈32px above feet) clears the top wall
      expect(seat.y).toBeLessThanOrEqual(500)
      expect(seat.x).toBeGreaterThanOrEqual(24)
      expect(seat.x).toBeLessThanOrEqual(778)
    }
  })

  it('CR-8 free-roam: after all work completes every role — manager included — wanders without the 90s threshold', () => {
    const now = Date.now()
    const members = [
      { id: 'mgr01~manager', atw: { role: 'manager' }, status: 'done' },
      { id: 'exe01~executor', atw: { role: 'executor' }, status: 'idle' }, // fresh rest — no stretch recorded
    ]
    const free = wanderCandidates({ members, workingSince: new Map(), restingSince: new Map(), now, freeRoam: true })
    expect(free.map((a) => a.id)).toEqual(['mgr01~manager', 'exe01~executor'])
    // strict mode keeps both out: the manager by role, the executor by threshold
    const strict = wanderCandidates({ members, workingSince: new Map(), restingSince: new Map(), now })
    expect(strict).toEqual([])
  })

  it('the working manager is never a wander candidate — gate duty holds (CR-6)', () => {
    const now = Date.now()
    const longAgo = now - 120_000 // well past LONG_WORK_MS
    const candidates = wanderCandidates({
      members: [
        { id: 'mgr01~manager', atw: { role: 'manager' }, status: 'working' },
        { id: 'exe01~executor', atw: { role: 'executor' }, status: 'working' },
      ],
      workingSince: new Map([['mgr01~manager', longAgo], ['exe01~executor', longAgo]]),
      restingSince: new Map(),
      now,
    })
    expect(candidates.map((a) => a.id)).toEqual(['exe01~executor']) // the manager stays at the gate
  })

  it('phase mapping: idle/done rest, everything else is task work', () => {
    expect(phaseOf('idle')).toBe('rest')
    expect(phaseOf('done')).toBe('rest')
    for (const status of ['planning', 'working', 'blocked', 'awaiting-approval']) {
      expect(phaseOf(status)).toBe('task')
    }
  })

  it('transit behavior is neutral; status behavior is honest', () => {
    expect(behaviorFor(member('m', 'executor', 'working'))).toBe('typing')
    expect(behaviorFor(member('m', 'reviewer', 'working'))).toBe('magnifier')
    expect(behaviorFor(member('m', 'manager', 'working'))).toBe('gantt-chart')
    expect(behaviorFor(member('m', 'decision-maker', 'working'))).toBe('whiteboard')
    expect(behaviorFor(member('m', 'executor', 'awaiting-approval'))).toBe('await-approval')
    expect(behaviorFor(member('m', 'executor', 'idle'))).toBe('idle')
  })

  it('delivering members return immediately; launch slots come from a shuffled deck (CR-14 R13)', () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // identity shuffle — slots follow member order
    const prevPhase = {}
    const members = [member('e1xxxx', 'executor', 'awaiting-approval'), member('r1xxxx', 'reviewer', 'working')]
    const actions = planChoreography({ prevPhase, members })
    randomSpy.mockRestore()
    const deliver = actions.find((a) => a.id === 'e1xxxx')
    expect(deliver.staggerMs).toBe(0) // delivering members never wait for a slot
    expect(deliver.kind).toBe('deliver')
    expect(inRect(deliver.target, MAIN)).toBe(true)
    expect(actions.find((a) => a.id === 'r1xxxx').staggerMs).toBe(0) // first shuffled slot
  })

  it('plans shuffled-order enter walks from rest to task, then rest walks back', () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // identity shuffle
    const prevPhase = {}
    const members = [member('e1xxxx', 'executor', 'working'), member('r1xxxx', 'reviewer', 'working'), member('m1xxxx', 'manager', 'working')]
    const actions = planChoreography({ prevPhase, members })
    randomSpy.mockRestore()
    expect(actions).toHaveLength(3)
    expect(actions.map((a) => a.staggerMs)).toEqual([0, STAGGER_MS, STAGGER_MS * 2]) // shuffled deck (identity under the spy)
    expect(actions.every((a) => inRect(a.target, MAIN) || a.id === 'm1xxxx')).toBe(true)
    // phases are now recorded — a second plan produces no actions
    expect(planChoreography({ prevPhase, members })).toHaveLength(0)
    // back to rest
    const resting = members.map((m) => ({ ...m, status: 'idle' }))
    const restActions = planChoreography({ prevPhase, members: resting })
    expect(restActions).toHaveLength(3)
    for (const action of restActions) {
      // all rest seats are meeting-room seats per the plan; nobody rests at the gate
      expect(inRect(action.target, MEETING)).toBe(true)
      expect(violatesMemberZone(action.target)).toBe(false)
    }
  })

  it('clampToMemberZone folds entrance points back into the main office band', () => {
    for (const bad of [{ x: 120, y: 110 }, { x: 300, y: 50 }, { x: 540, y: 60 }]) {
      const fixed = clampToMemberZone(bad)
      expect(violatesMemberZone(fixed)).toBe(false)
      expect(fixed.y).toBeGreaterThanOrEqual(175)
    }
    expect(clampToMemberZone({ x: 340, y: 364 })).toEqual({ x: 340, y: 364 })
  })

  it('manager gate seat is the documented position', () => {
    expect(MANAGER_GATE).toEqual({ x: 100, y: 80 })
  })
})

// Controller-level regressions (codex reviews 2026-10-22/23): the earlier review
// batches failed the implementation because every P1 lived in the RUNNING
// controller — the pure-function tests above could not catch them. The walker
// below stands in for the React journey engine (groupTarget → position), which
// headless tests must simulate for "physical arrival" to mean anything.

function envelope(members, seq = 1, workflow = 'ATW 执行与审核流程 · develop') {
  return {
    server_epoch: 1,
    seq,
    snapshot: {
      workflow,
      quality: 'ok',
      quality_detail: null,
      terminal: null,
      sampled_at: 1000,
      members,
    },
  }
}

function atwMember(id, role, status = 'working') {
  return { id, role, status, label: `${id} · label`, detail: null, round: 1, task_kind: 'dev', verdict: null, terminate: null, stalled: false }
}

const walkerUnsubs = []
function installWalker(store) {
  // Emulates the journey engine: a published groupTarget is walked — position
  // converges to it after ~500ms. Without this, the controller's arrival polls
  // would (correctly) never declare arrival in a headless store.
  // Subscriptions are tracked and revoked in beforeEach — a leaked walker from a
  // previous test would converge the NEXT test's walker-less walks instantly
  // (arrived-at-first-poll), silently voiding its assertions.
  const unsub = store.subscribe(() => {
    for (const a of Object.values(store.getState().agents)) {
      if (!a?.inGroupEvent || !a.groupTarget) continue
      if (a.position?.x === a.groupTarget.x && a.position?.y === a.groupTarget.y) continue
      setTimeout(() => {
        const cur = store.getState().agents[a.id]
        if (!cur?.inGroupEvent || !cur.groupTarget) return
        if (cur.position?.x === cur.groupTarget.x && cur.position?.y === cur.groupTarget.y) return
        store.setState({ agents: { ...store.getState().agents, [a.id]: { ...cur, position: { x: cur.groupTarget.x, y: cur.groupTarget.y } } } })
      }, 500)
    }
  })
  walkerUnsubs.push(unsub)
  return unsub
}

const near = (gt, seat, eps = 60) => Boolean(gt) && Math.hypot(gt.x - seat.x, gt.y - seat.y) < eps

describe('startAtwChoreography (controller)', () => {
  beforeEach(() => {
    while (walkerUnsubs.length) walkerUnsubs.shift()()
    vi.useFakeTimers()
    useOfficeStore.getState().setAtwWorkSeatCache(null)
    useOfficeStore.setState({ mode: 'atw', agents: {}, atwMeta: null })
  })
  afterEach(() => {
    useOfficeStore.getState().setAtwWorkSeatCache(null)
    vi.useRealTimers()
  })

  it('the store publishes member walk targets OUTSIDE the entrance after avoidOverlap; the manager keeps the gate', () => {
    useOfficeStore.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor')]))
    const s = useOfficeStore.getState()
    s.setAgentGroupEvent('exe01~executor', { behavior: 'idle', expression: 'normal', bubble: null, groupTarget: { x: 300, y: 100 } })
    const memberGt = useOfficeStore.getState().agents['exe01~executor'].groupTarget
    expect(violatesMemberZone(memberGt)).toBe(false) // final result, post avoidOverlap
    expect(memberGt.y).toBeGreaterThanOrEqual(175)

    s.setAgentGroupEvent('mgr01~manager', { behavior: 'gantt-chart', expression: 'normal', bubble: null, groupTarget: { ...MANAGER_GATE } })
    expect(useOfficeStore.getState().agents['mgr01~manager'].groupTarget).toEqual(MANAGER_GATE)
  })

  it('a long-working member takes a zone-safe wander and returns to the stable work seat', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1) // deterministic pick + 8.8s dwell
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working')]))
      vi.advanceTimersByTime(94_999)
      randomSpy.mockReturnValueOnce(0.01) // the next team-wide 10% decision succeeds
      vi.advanceTimersByTime(1)
      const walking = store.getState().agents['exe01~executor']
      expect(walking.inGroupEvent).toBe(true) // wander walk started (no ReferenceError)
      expect(violatesMemberZone(walking.groupTarget)).toBe(false)
      // CR-7: a working member's wander ONLY samples the rest areas — never the
      // middle office
      const inRest = inRect(walking.groupTarget, MEETING) || inRect(walking.groupTarget, LOUNGE) || inRect(walking.groupTarget, RESEARCH)
      expect(inRest).toBe(true)
      vi.advanceTimersByTime(120_000) // arrival dwell (8–16s) + walk home + restore
      const back = store.getState().agents['exe01~executor']
      expect(back.inGroupEvent).toBe(false)
      expect(back.groupTarget).toBeNull()
      expect(back.behavior).toBe('typing') // status animation restored after the walk
      // CR-3: a working member's home is its DESK — the return walk lands there,
      // not in the meeting room (review P2: zoneBound 'meeting' regression)
      const desk = workSeatFor('executor', 0)
      expect(Math.hypot(back.position.x - desk.x, back.position.y - desk.y)).toBeLessThan(60)
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-6 misses consume the whole 15-second decision and the 10% boundary is exclusive', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.10)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor')]))
      vi.advanceTimersByTime(94_999)
      randomSpy.mockClear()
      vi.advanceTimersByTime(1)
      expect(randomSpy).toHaveBeenCalledTimes(1)
      expect(store.getState().agents['exe01~executor'].inGroupEvent).toBe(false)
      vi.advanceTimersByTime(10_000)
      expect(randomSpy).toHaveBeenCalledTimes(1) // no 5s/10s retry after a miss
      vi.advanceTimersByTime(5_000)
      expect(randomSpy).toHaveBeenCalledTimes(2)
      expect(store.getState().agents['exe01~executor'].inGroupEvent).toBe(false)
      randomSpy.mockReturnValue(0.099)
      vi.advanceTimersByTime(15_000)
      expect(store.getState().agents['exe01~executor'].inGroupEvent).toBe(true)
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-6 preserves the 90-second threshold and chooses at most one member per successful team decision', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.099)
    try {
      store.getState().applyAtwSnapshot(envelope([
        atwMember('exe01', 'executor'), atwMember('exe02', 'executor'),
        atwMember('rev01', 'reviewer'), atwMember('mgr01', 'manager'),
      ]))
      vi.advanceTimersByTime(89_999)
      expect(Object.values(store.getState().agents).filter((a) => a.inGroupEvent)).toHaveLength(0)
      vi.advanceTimersByTime(5_001)
      const walking = Object.values(store.getState().agents).filter((a) => a.inGroupEvent)
      expect(walking).toHaveLength(1)
      expect(walking[0].atw.role).not.toBe('manager')
      vi.advanceTimersByTime(10_000)
      expect(Object.values(store.getState().agents).filter((a) => a.inGroupEvent).length).toBeLessThanOrEqual(1)
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-6 empty candidate rounds consume their decision slot too', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      store.getState().applyAtwSnapshot(envelope([]))
      vi.advanceTimersByTime(5_000)
      expect(randomSpy).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(10_000)
      expect(randomSpy).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(5_000)
      expect(randomSpy).toHaveBeenCalledTimes(2)
      expect(store.getState().agents).toEqual({})
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('entering awaiting-approval hands over at the member\'s stable seat; the lock releases after every leg', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor')]))
      vi.advanceTimersByTime(2_000) // settle the enter walks
      const stableSeat = useOfficeStore.getState().agents['exe01~executor'].position

      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 2))
      vi.advanceTimersByTime(1_000)
      const manager = useOfficeStore.getState().agents['mgr01~manager']
      expect(near(manager.groupTarget, stableSeat)).toBe(true) // handover walks to THAT member's desk
      expect(manager.bubble).toContain('任务交接')
      expect(useOfficeStore.getState().agents['exe01~executor'].behavior).toBe('await-approval')

      vi.advanceTimersByTime(30_000) // dwell 3s + walk back to the gate — and NO re-trigger
      const done = useOfficeStore.getState().agents['mgr01~manager']
      expect(done.groupTarget).toBeNull() // the return leg completed and released
      expect(done.inGroupEvent).toBe(false) // every leg releases the lock
      expect(done.behavior).toBe('gantt-chart')
      expect(done.bubble).toBeNull() // the handover fired exactly once, not in a loop
    } finally {
      cleanup()
    }
  })

  it('queued handovers are serialized: the manager visits members one at a time in order', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor'), atwMember('exe02', 'executor')]))
      vi.advanceTimersByTime(2_000)
      const seat1 = useOfficeStore.getState().agents['exe01~executor'].position
      const seat2 = useOfficeStore.getState().agents['exe02~executor'].position
      expect(`${seat1.x},${seat1.y}`).not.toBe(`${seat2.x},${seat2.y}`) // unique stable seats

      const handoverBubbles = []
      const visits = []
      let lastBubble = null
      let lastTarget = null
      const unsubscribe = store.subscribe(() => {
        const m = store.getState().agents['mgr01~manager']
        // The chat bubble names the member being visited — order is read from it
        // (groupTarget alone is ambiguous: avoidOverlap pushes the manager off the
        // occupied desk, sometimes closer to the OTHER member's seat).
        const b = m?.behavior === 'chat' && m.inGroupEvent ? m.bubble : null
        if (b && b !== lastBubble) {
          lastBubble = b
          handoverBubbles.push(b)
        }
        const t = m?.groupTarget ? `${m.groupTarget.x},${m.groupTarget.y}` : null
        if (t !== lastTarget) {
          lastTarget = t
          if (t) visits.push(t)
        }
      })

      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager'),
        atwMember('exe01', 'executor', 'awaiting-approval'),
        atwMember('exe02', 'executor', 'awaiting-approval'),
      ], 2))
      vi.advanceTimersByTime(60_000)
      unsubscribe()

      expect(handoverBubbles).toHaveLength(2) // each handover dwelled exactly once
      expect(handoverBubbles[0]).toContain('exe01')
      expect(handoverBubbles[1]).toContain('exe02') // strict order — no interleaved handovers
      expect(visits[visits.length - 1]).toBe(`${MANAGER_GATE.x},${MANAGER_GATE.y}`) // ends at the gate
      expect(useOfficeStore.getState().agents['mgr01~manager'].inGroupEvent).toBe(false)
      for (const id of ['exe01~executor', 'exe02~executor']) {
        const a = useOfficeStore.getState().agents[id]
        expect(a.behavior).toBe('await-approval')
        expect(a.inGroupEvent).toBe(false)
      }
    } finally {
      cleanup()
    }
  })

  it('a second deliverer returns to the seat immediately while the manager is busy on the first handover', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor'), atwMember('exe02', 'executor')]))
      vi.advanceTimersByTime(2_000)
      const seat1 = useOfficeStore.getState().agents['exe01~executor'].position

      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager'),
        atwMember('exe01', 'executor', 'awaiting-approval'),
        atwMember('exe02', 'executor'),
      ], 2))
      vi.advanceTimersByTime(600) // the manager is now on the FIRST handover leg
      expect(near(useOfficeStore.getState().agents['mgr01~manager'].groupTarget, seat1)).toBe(true)

      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager'),
        atwMember('exe01', 'executor', 'awaiting-approval'),
        atwMember('exe02', 'executor', 'awaiting-approval'),
      ], 3))
      vi.advanceTimersByTime(50)
      // exe02's return walk starts WITHOUT waiting behind the manager's queue
      expect(useOfficeStore.getState().agents['exe02~executor'].inGroupEvent).toBe(true)

      vi.advanceTimersByTime(60_000) // everything settles; nothing loops
      const manager = useOfficeStore.getState().agents['mgr01~manager']
      expect(manager.inGroupEvent).toBe(false)
      expect(manager.bubble).toBeNull()
      for (const id of ['exe01~executor', 'exe02~executor']) {
        const a = useOfficeStore.getState().agents[id]
        expect(a.behavior).toBe('await-approval')
        expect(a.inGroupEvent).toBe(false)
      }
    } finally {
      cleanup()
    }
  })

  it('a manager whose first status is awaiting-approval still releases the walk lock at the gate', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager', 'awaiting-approval')]))
      vi.advanceTimersByTime(30_000)
      const m = useOfficeStore.getState().agents['mgr01~manager']
      expect(m.inGroupEvent).toBe(false) // the lock is NOT held forever
      expect(m.groupTarget).toBeNull()
      expect(m.behavior).toBe('await-approval') // the honest status animation, restored
    } finally {
      cleanup()
    }
  })

  it('a stale transition invalidates every pending delayed callback', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // identity shuffle — slots follow member order
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'idle'), atwMember('rev01', 'reviewer', 'idle')]))
      vi.advanceTimersByTime(100)
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working'), atwMember('rev01', 'reviewer', 'working')], 2))
      vi.advanceTimersByTime(100) // CR-14 R13: exe01 (slot 0) is mid-flight; rev01 (slot 600ms) is still pending
      expect(store.getState().agents['exe01~executor'].inGroupEvent).toBe(true)
      const frozenExe = store.getState().agents['exe01~executor']
      const frozenRev = store.getState().agents['rev01~reviewer']
      expect(frozenRev.inGroupEvent).toBe(false)

      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'stale' } })
      vi.advanceTimersByTime(5_000)
      // the generation boundary stops the mid-flight walk where it stands and
      // swallows the pending slot — both figures hold their positions
      const afterExe = store.getState().agents['exe01~executor']
      expect(afterExe.inGroupEvent).toBe(false)
      expect(afterExe.groupTarget).toBeNull()
      expect(afterExe.position).toEqual(frozenExe.position)
      const afterRev = store.getState().agents['rev01~reviewer']
      expect(afterRev.position).toEqual(frozenRev.position)

      // recovery: both enters RE-dispatch (mid-flight rolls the recorded phase
      // back; the swallowed slot re-draws) — nobody stays stranded
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'ok' } })
      vi.advanceTimersByTime(100) // mid-flight: exe01's re-dispatched walk owns the lock again
      expect(store.getState().agents['exe01~executor'].inGroupEvent).toBe(true)
      vi.advanceTimersByTime(600) // rev01's re-dispatched walk follows (its shuffled slot)
      expect(store.getState().agents['rev01~reviewer'].inGroupEvent).toBe(true)
      vi.advanceTimersByTime(30_000)
      const settledExe = store.getState().agents['exe01~executor']
      const settledRev = store.getState().agents['rev01~reviewer']
      expect(settledExe.inGroupEvent).toBe(false)
      expect(settledExe.behavior).toBe('typing') // honest working animation restored
      expect(settledRev.inGroupEvent).toBe(false)
      expect(settledRev.behavior).toBe('magnifier')
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('a terminal snapshot invalidates pending delayed callbacks too', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'idle'), atwMember('rev01', 'reviewer', 'idle')]))
      vi.advanceTimersByTime(100)
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working'), atwMember('rev01', 'reviewer', 'working')], 2))
      vi.advanceTimersByTime(100)
      const frozen = store.getState().agents['rev01~reviewer']

      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, terminal: { status: 'completed' } } })
      vi.advanceTimersByTime(5_000)
      const after = store.getState().agents['rev01~reviewer']
      expect(after.inGroupEvent).toBe(false)
      expect(after.position).toEqual(frozen.position)
    } finally {
      cleanup()
    }
  })

  it('launch slots reset per migration batch in shuffled-draw order (CR-14 R13)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // identity shuffle — slots follow member order
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'idle'),
        atwMember('m2x', 'reviewer', 'idle'),
        atwMember('m3x', 'decision-maker', 'idle'),
        atwMember('m4x', 'reviewer', 'idle'),
      ]))
      vi.advanceTimersByTime(100)
      // batch 1: slots follow the identity-shuffled deck — m1x launches at 0ms,
      // m2x at STAGGER_MS
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'working'),
        atwMember('m2x', 'reviewer', 'working'),
        atwMember('m3x', 'decision-maker', 'idle'),
        atwMember('m4x', 'reviewer', 'idle'),
      ], 2))
      vi.advanceTimersByTime(100)
      expect(store.getState().agents['m1x~executor'].inGroupEvent).toBe(true)
      expect(store.getState().agents['m2x~reviewer'].inGroupEvent).toBe(false) // still waiting on its slot
      vi.advanceTimersByTime(600)
      expect(store.getState().agents['m2x~reviewer'].inGroupEvent).toBe(true)

      // batch 2: the deck RESETS — m3x owes nothing from batch 1 and launches
      // at once, m4x follows one slot later.
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'working'),
        atwMember('m2x', 'reviewer', 'working'),
        atwMember('m3x', 'decision-maker', 'working'),
        atwMember('m4x', 'reviewer', 'working'),
      ], 3))
      vi.advanceTimersByTime(50)
      expect(store.getState().agents['m3x~decision-maker'].inGroupEvent).toBe(true) // slot 0 of the fresh deck
      expect(store.getState().agents['m4x~reviewer'].inGroupEvent).toBe(false) // its own slot is STAGGER_MS
      vi.advanceTimersByTime(600)
      expect(store.getState().agents['m4x~reviewer'].inGroupEvent).toBe(true)
      randomSpy.mockRestore()

      // with the walker simulated the launchers have already ARRIVED and released
      vi.advanceTimersByTime(1_600)
      for (const id of ['m1x~executor', 'm2x~reviewer', 'm3x~decision-maker', 'm4x~reviewer']) {
        const a = store.getState().agents[id]
        expect(a.inGroupEvent).toBe(false) // walked in AND released
        expect(behaviorFor({ role: a.atw?.role, status: a.status })).not.toBe('idle')
      }
    } finally {
      cleanup()
    }
  })

  it('a cancellation snapshot reaps an in-flight walk: the lock drops and the animation is status-honest', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'idle')]))
      vi.advanceTimersByTime(100)
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working')], 2))
      vi.advanceTimersByTime(100)
      expect(store.getState().agents['exe01~executor'].inGroupEvent).toBe(true) // enter walk in flight

      // cancellation: terminal + blocked in the SAME task phase — no new walk is
      // scheduled, so the old generation's walk must be reaped right here
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'blocked')], 3))
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, terminal: { status: 'cancelled' } } })
      vi.advanceTimersByTime(25_000)
      const a = store.getState().agents['exe01~executor']
      expect(a.inGroupEvent).toBe(false) // the walk lock did NOT outlive the cancellation
      expect(a.groupTarget).toBeNull()
      expect(a.behavior).toBe('scratch-head') // blocked is honest, not the walk's transit/typing
      expect(a.expression).toBe('confused')
    } finally {
      cleanup()
    }
  })

  it('a stale-died enter re-dispatches even when older delayed callbacks interleave', () => {
    // Rapid rest/task toggles stack several pendingEnter records for ONE member.
    // An older callback firing late used to delete the NEWER record (unconditional
    // delete), so the stale reap could not roll that walk back and recovery
    // stranded the member at the work seat (review P2 regression).
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'working'),
        atwMember('m2x', 'executor', 'working'),
        atwMember('m3x', 'executor', 'working'),
        atwMember('rev01', 'reviewer', 'working'),
      ]))
      vi.advanceTimersByTime(2_000) // rev01's old enter is pending at +4500ms
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'working'),
        atwMember('m2x', 'executor', 'idle'),
        atwMember('m3x', 'executor', 'idle'),
        atwMember('rev01', 'reviewer', 'idle'),
      ], 2)) // newer pending walk (back to rest) at +3000ms — created BEFORE the old fires
      vi.advanceTimersByTime(2_700) // t≈4700: the OLD callback (4500ms) fired ACROSS the newer record (callback at 5000ms)
      expect(store.getState().agents['rev01~reviewer'].inGroupEvent).toBe(false)

      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'stale' } })
      vi.advanceTimersByTime(100) // stale cancels the pending rest walk
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'ok' } })
      vi.advanceTimersByTime(30_000)

      const settled = store.getState().agents['rev01~reviewer']
      const desk = workSeatFor('reviewer', 0)
      expect(settled.inGroupEvent).toBe(false)
      // recovery re-dispatched the swallowed enter — the workflow is active, so
      // the IDLE reviewer stands by at its WORK seat (avoidOverlap may side-step
      // in a crowded room)
      expect(Math.hypot(settled.position.x - desk.x, settled.position.y - desk.y)).toBeLessThan(60)
      expect(settled.behavior).toBe('idle') // honest 待命 animation
    } finally {
      cleanup()
    }
  })

  it('CR-8 free-roam: after completion the team wanders the rest areas without waiting 90s', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // CR-8 bypasses the 10% gate
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'done')]))
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, terminal: { status: 'completed' } } })
      vi.advanceTimersByTime(6_000) // first free-roam tick (5s interval) — no 90s wait
      const walking = store.getState().agents['exe01~executor']
      expect(walking.inGroupEvent).toBe(true) // stretching already
      const inRestArea = [ZONE_FLOOR_RECTS.meetingRoom, ZONE_FLOOR_RECTS.lounge, ZONE_FLOOR_RECTS.research]
        .some((r) => walking.groupTarget.x >= r.x1 && walking.groupTarget.x <= r.x2 &&
          walking.groupTarget.y >= r.y1 && walking.groupTarget.y <= r.y2)
      expect(inRestArea).toBe(true) // CR-7: rest areas only
      vi.advanceTimersByTime(30_000)
      const back = store.getState().agents['exe01~executor']
      const inRestArea2 = [ZONE_FLOOR_RECTS.meetingRoom, ZONE_FLOOR_RECTS.lounge, ZONE_FLOOR_RECTS.research]
        .some((r) => back.position.x >= r.x1 && back.position.x <= r.x2 &&
          back.position.y >= r.y1 && back.position.y <= r.y2)
      expect(inRestArea2).toBe(true) // always somewhere in the rest areas
      expect(back.behavior).toBe('idle')
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-8 completion sends every role to rest before the first random roam tick', () => {
    const store = useOfficeStore
    const previousIntegration = store.getState().integration
    store.setState({ integration: 'dashboard' })
    const cleanup = startAtwChoreography(store, { resumeCurrent: true })
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)
    try {
      const roles = ['manager', 'decision-maker', 'executor', 'reviewer']
      const members = roles.map((role, index) => atwMember(`complete-${index}`, role))
      store.getState().applyAtwSnapshot({ ...envelope(members), dashboard_hydration: 1 })

      const completed = envelope(members.map((member) => ({ ...member, status: 'done' })), 2)
      completed.snapshot.terminal = 'completed'
      store.getState().applyAtwSnapshot({ ...completed, dashboard_hydration: 1 })
      vi.advanceTimersByTime(2_500) // settle all staggered returns before the first 5s roam tick

      for (const agent of Object.values(store.getState().agents)) {
        const point = agent.groupTarget || agent.position
        expect(inRect(point, MEETING), `${agent.id}: ${JSON.stringify(point)}`).toBe(true)
        expect(agent.status).toBe('done')
        expect(agent.behavior).toBe('idle')
      }
    } finally {
      randomSpy.mockRestore()
      cleanup()
      store.setState({ integration: previousIntegration })
    }
  })

  it('opening launches in shuffled slots, manager included (CR-14 R13)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // identity shuffle — slots follow member order
    try {
      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager', 'idle'),
        atwMember('dm01', 'decision-maker', 'idle'),
        atwMember('exe01', 'executor', 'idle'),
        atwMember('exe02', 'executor', 'idle'),
        atwMember('rev01', 'reviewer', 'idle'),
      ]))
      vi.advanceTimersByTime(3_500) // every opening rest walk settles BEFORE the workday starts
      const order = []
      let launched = new Set()
      const unsubscribe = store.subscribe(() => {
        for (const a of Object.values(store.getState().agents)) {
          if (a?.inGroupEvent && !launched.has(a.id)) {
            launched.add(a.id)
            order.push(a.id)
          }
        }
      })

      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager', 'working'),
        atwMember('dm01', 'decision-maker', 'working'),
        atwMember('exe01', 'executor', 'working'),
        atwMember('exe02', 'executor', 'working'),
        atwMember('rev01', 'reviewer', 'working'),
      ], 2))
      // CR-14 R13: shuffled launch slots (identity under the spy) — the manager
      // is IN the random sequence (first as often as last), and the door claims
      // decide who crosses first.
      vi.advanceTimersByTime(50)
      expect(order).toEqual(['mgr01~manager']) // slot 0
      vi.advanceTimersByTime(STAGGER_MS - 50)
      expect(order).toEqual(['mgr01~manager', 'dm01~decision-maker'])
      vi.advanceTimersByTime(STAGGER_MS)
      expect(order).toEqual(['mgr01~manager', 'dm01~decision-maker', 'exe01~executor'])
      vi.advanceTimersByTime(STAGGER_MS)
      expect(order).toEqual(['mgr01~manager', 'dm01~decision-maker', 'exe01~executor', 'exe02~executor'])
      vi.advanceTimersByTime(STAGGER_MS)
      expect(order).toEqual(['mgr01~manager', 'dm01~decision-maker', 'exe01~executor', 'exe02~executor', 'rev01~reviewer'])
      unsubscribe()
      randomSpy.mockRestore()
    } finally {
      cleanup()
    }
  })

  it('CR-15: cached work-seat bindings seed the opening allocation (reloads keep desks)', () => {
    const store = useOfficeStore
    const bound = []
    const cleanup = startAtwChoreography(store, { workSeatCache: new Map([
      ['dm01', { x: 260, y: 264 }], ['exe01', { x: 460, y: 364 }],
    ]), onWorkSeatBound: (key, seat) => bound.push([key, seat]) })
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager', 'working'),
        atwMember('dm01', 'decision-maker', 'working'),
        atwMember('exe01', 'executor', 'working'),
        atwMember('exe02', 'executor', 'working'),
      ]))
      vi.advanceTimersByTime(100)
      expect(store.getState().agents['dm01~decision-maker'].atw.workSeat).toEqual({ x: 260, y: 264 })
      expect(store.getState().agents['exe01~executor'].atw.workSeat).toEqual({ x: 460, y: 364 })
      expect(store.getState().agents['mgr01~manager'].atw.workSeat).toEqual(MANAGER_GATE) // CR-2
      // uncached same-role member fills a free cluster seat, never a cached one
      const exe02Seat = store.getState().agents['exe02~executor'].atw.workSeat
      expect(JSON.stringify(exe02Seat)).not.toBe(JSON.stringify({ x: 460, y: 364 }))
      const signatures = bound.map(([, seat]) => `${seat.x},${seat.y}`)
      expect(new Set(signatures).size).toBe(signatures.length) // no collisions
      expect(bound.some(([key]) => key === 'exe01')).toBe(true)
    } finally { cleanup() }
  })

  it('a pruned member re-entering binds a NEW seat — the old delayed callback cannot drag it back', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // identity shuffle — deterministic slots
    try {
      // four executors: drag01 binds an extra-pool seat far from its later
      // re-entry binding
      store.getState().applyAtwSnapshot(envelope([
        atwMember('seed0', 'reviewer', 'working'),
        atwMember('e0x', 'executor', 'working'),
        atwMember('e1x', 'executor', 'working'),
        atwMember('e2x', 'executor', 'working'),
        atwMember('drag01', 'executor', 'working'),
      ]))
      vi.advanceTimersByTime(100)
      // member deleted — its pending enter timer survives but its binding is pruned
      store.getState().applyAtwSnapshot(envelope([
        atwMember('seed0', 'reviewer', 'working'),
        atwMember('e0x', 'executor', 'working'),
        atwMember('e1x', 'executor', 'working'),
        atwMember('e2x', 'executor', 'working'),
      ], 2))
      // re-entered at a position whose binding differs (count order shifted)
      store.getState().applyAtwSnapshot(envelope([
        atwMember('seed0', 'reviewer', 'working'),
        atwMember('drag01', 'executor', 'working'),
        atwMember('e0x', 'executor', 'working'),
        atwMember('e1x', 'executor', 'working'),
        atwMember('e2x', 'executor', 'working'),
      ], 3))
      vi.advanceTimersByTime(700) // the re-entry walk launches (its shuffled slot)
      const bound = store.getState().agents['drag01~executor'].atw.workSeat
      expect(bound).not.toBeNull() // the re-entry binds a NEW stable seat

      vi.advanceTimersByTime(2_500) // the re-entry completes AND the old pre-prune callback fires
      const after = store.getState().agents['drag01~executor']
      // NOT dragged to the pruned binding — settled at / still walking to the re-entry binding
      expect(Math.hypot(after.position.x - after.atw.workSeat.x, after.position.y - after.atw.workSeat.y)).toBeLessThan(60)
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-11 standby: a crowded workflow start relocates idle members to their work seats (never the entrance)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    try {
      // no walker — the walk targets are published but never physically reached
      store.getState().applyAtwSnapshot(envelope([
        atwMember('mgr01', 'manager', 'idle'),
        atwMember('dm01', 'decision-maker', 'idle'),
        atwMember('e0x', 'executor', 'idle'),
        atwMember('e1x', 'executor', 'idle'),
        atwMember('e2x', 'executor', 'idle'),
        atwMember('e3x', 'executor', 'idle'),
        atwMember('e4x', 'executor', 'idle'),
        atwMember('rev01', 'reviewer', 'idle'),
      ]))
      vi.advanceTimersByTime(6_000) // all standby walks published
      const main = ZONE_FLOOR_RECTS.mainOffice
      const entrance = { x1: 0, y1: 0, x2: 598, y2: 148 }
      const meeting = ZONE_FLOOR_RECTS.meetingRoom
      for (const a of Object.values(store.getState().agents)) {
        if (!a?.inGroupEvent || !a.groupTarget) continue
        const inMain = a.groupTarget.x >= main.x1 && a.groupTarget.x <= main.x2 && a.groupTarget.y >= main.y1 && a.groupTarget.y <= main.y2
        const inMeeting = a.groupTarget.x >= meeting.x1 && a.groupTarget.x <= meeting.x2 && a.groupTarget.y >= meeting.y1 && a.groupTarget.y <= meeting.y2
        // CR-11: idle members stand by at their WORK seats (main office);
        // CR-5: never the entrance
        expect(inMain || inMeeting).toBe(true)
        expect(violatesMemberZone(a.groupTarget)).toBe(false)
        void entrance
      }
    } finally {
      cleanup()
    }
  })

  it('a handover takeover cancels the manager pending launch — the queue cannot wedge (review P1)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      // snapshot2 makes FOUR members transition, so the manager's pending enter
      // lands at slot 3 = 1800ms — right after the first handover takes the
      // manager over (~800ms). This is exactly the wedge race: pre-fix, the
      // late enter re-walked the manager to the gate and superseded the chat
      // walk's token, killing the handover chain without finish().
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'idle'),
        atwMember('m2x', 'executor', 'idle'),
        atwMember('e9x', 'executor', 'idle'),
        atwMember('mgr01', 'manager', 'idle'),
      ]))
      vi.advanceTimersByTime(3_500) // every opening rest walk settles
      const order = []
      let launched = new Set()
      const bubbles = []
      let lastBubble = null
      const unsubscribe = store.subscribe(() => {
        for (const a of Object.values(store.getState().agents)) {
          if (a?.inGroupEvent && !launched.has(a.id)) {
            launched.add(a.id)
            order.push(a.id)
          }
        }
        const m = store.getState().agents['mgr01~manager']
        const b = m?.behavior === 'chat' && m.inGroupEvent ? m.bubble : null
        if (b && b !== lastBubble) {
          lastBubble = b
          bubbles.push(b)
        }
      })

      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'awaiting-approval'),
        atwMember('m2x', 'executor', 'working'),
        atwMember('e9x', 'executor', 'working'),
        atwMember('mgr01', 'manager', 'working'),
      ], 2))
      vi.advanceTimersByTime(950) // handover #1 in flight; mgr pending enter fires at t≈2400
      store.getState().applyAtwSnapshot(envelope([
        atwMember('m1x', 'executor', 'awaiting-approval'),
        atwMember('m2x', 'executor', 'awaiting-approval'),
        atwMember('e9x', 'executor', 'working'),
        atwMember('mgr01', 'manager', 'working'),
      ], 3))
      vi.advanceTimersByTime(15_000) // old callback fires at ~2400; BOTH handovers must complete

      unsubscribe()
      // both handovers REALly visited their members, in order
      expect(bubbles).toHaveLength(2)
      expect(bubbles[0]).toContain('m1x')
      expect(bubbles[1]).toContain('m2x')
      const mgr = store.getState().agents['mgr01~manager']
      expect(mgr.inGroupEvent).toBe(false) // the queue did NOT wedge
      expect(mgr.behavior).toBe('gantt-chart')
      expect(store.getState().agents['m1x~executor'].behavior).toBe('await-approval')
      expect(store.getState().agents['m2x~executor'].behavior).toBe('await-approval')
    } finally {
      cleanup()
    }
  })

  it('CR-8 free-roam targets in lounge/research are NOT folded back to the meeting room (review P2)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.6) // wander rect index 1 = lounge
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'done')]))
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, terminal: { status: 'completed' } } })
      vi.advanceTimersByTime(5_200) // first free-roam tick
      const walking = store.getState().agents['exe01~executor']
      expect(walking.inGroupEvent).toBe(true)
      const lounge = ZONE_FLOOR_RECTS.lounge
      expect(walking.groupTarget.x).toBeGreaterThanOrEqual(lounge.x1)
      expect(walking.groupTarget.x).toBeLessThanOrEqual(lounge.x2)
      expect(walking.groupTarget.y).toBeGreaterThanOrEqual(lounge.y1)
      expect(walking.groupTarget.y).toBeLessThanOrEqual(lounge.y2)
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-3 audit: a displaced WORKING member is walked back to its desk', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working')]))
      // no walker: the enter walk can never complete — it times out, re-issues
      // (keeping its 'member' bound — review P2-2) and finally bails, leaving
      // the figure stranded mid-route in the task phase
      vi.advanceTimersByTime(30_000)
      expect(store.getState().agents['exe01~executor'].groupTarget).toEqual(workSeatFor('executor', 0))
      vi.advanceTimersByTime(60_000) // final bail (~80s) → stranded in task phase at the spawn point
      // the NEXT wander tick's CR-3 audit walks the stranded member back toward its desk
      vi.advanceTimersByTime(10_000)
      const walking = store.getState().agents['exe01~executor']
      expect(walking.inGroupEvent).toBe(true) // the audit walked it back
      expect(walking.groupTarget).toEqual(workSeatFor('executor', 0))
    } finally {
      cleanup()
    }
  })

  it('CR-3 audit: the CR-6 wander dwell is exempt (no corrective walk mid-break)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // pick last rect, late dwell
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working')]))
      vi.advanceTimersByTime(94_999)
      randomSpy.mockReturnValueOnce(0.01) // allow a break, retaining the research target and long dwell
      vi.advanceTimersByTime(1)
      const walking = store.getState().agents['exe01~executor']
      expect(walking.inGroupEvent).toBe(true)
      vi.advanceTimersByTime(8_000) // mid-break: the whole break is choreography-owned (locked)
      const dwell = store.getState().agents['exe01~executor']
      expect(dwell.inGroupEvent).toBe(true)
      // NOT yanked back to the desk mid-break — the break is sanctioned (CR-6)
      const desk = workSeatFor('executor', 0)
      const stillOut = Math.hypot(dwell.position.x - desk.x, dwell.position.y - desk.y) > 60
      expect(stillOut).toBe(true)
      vi.advanceTimersByTime(30_000) // the break ends — back at the desk
      const back = store.getState().agents['exe01~executor']
      expect(back.inGroupEvent).toBe(false)
      expect(Math.hypot(back.position.x - desk.x, back.position.y - desk.y)).toBeLessThan(60)
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-9: timeout re-issues keep the meeting-room bound (20 idle members, no terminal)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    try {
      const members = [
        atwMember('mgr01', 'manager', 'idle'),
        atwMember('dm01', 'decision-maker', 'idle'),
        ...Array.from({ length: 16 }, (_, i) => atwMember(`e${String(i).padStart(2, '0')}`, 'executor', 'idle')),
        atwMember('rev01', 'reviewer', 'idle'),
      ]
      // calm office (no workflow): standby off — idle members rest in the
      // meeting room and the timeout re-issue must KEEP that meeting bound
      store.getState().applyAtwSnapshot(envelope(members, 1, null))
      // no walker: every rest walk times out and re-issues — the re-issued
      // target must KEEP its meeting bound (review P2: it degraded to the
      // main-office band and landed in the wall gap)
      vi.advanceTimersByTime(25_000) // first timeout re-issue wave — BEFORE any CR-6 wander
      const meeting = ZONE_FLOOR_RECTS.meetingRoom
      const inUnion = (p) => [meeting, ZONE_FLOOR_RECTS.lounge, ZONE_FLOOR_RECTS.research]
        .some((r) => p.x >= r.x1 - 1 && p.x <= r.x2 + 1 && p.y >= r.y1 - 1 && p.y <= r.y2 + 1)
      for (const a of Object.values(store.getState().agents)) {
        if (!a?.inGroupEvent || !a.groupTarget) continue
        // P2-2: the re-issued SEAT walk kept its meeting bound
        expect(a.groupTarget.x).toBeGreaterThanOrEqual(meeting.x1 - 1)
        expect(a.groupTarget.x).toBeLessThanOrEqual(meeting.x2 + 1)
        expect(a.groupTarget.y).toBeGreaterThanOrEqual(meeting.y1 - 1)
        expect(a.groupTarget.y).toBeLessThanOrEqual(meeting.y2 + 1)
      }
      vi.advanceTimersByTime(75_000) // past the 90s threshold — CR-6 rest-side wanders begin
      for (const a of Object.values(store.getState().agents)) {
        if (!a?.inGroupEvent || !a.groupTarget) continue
        // CR-7: wander walks stay inside the rest-area union
        expect(inUnion(a.groupTarget)).toBe(true)
      }
    } finally {
      cleanup()
    }
  })

  it('CR-3 audit: the manager parked at a member desk is walked back to the gate', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor')]))
      vi.advanceTimersByTime(2_000)
      // handover: manager walks to exe01's desk and dwells there
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 2))
      vi.advanceTimersByTime(4_000)
      const parked = store.getState().agents['mgr01~manager']
      const memberDesk = store.getState().agents['exe01~executor'].position
      expect(parked.behavior).toBe('chat')
      // deliverer resolves MID-DWELL (done) — the moot path releases the manager
      // at the member's desk WITHOUT a walk-back; the working manager must NOT
      // stay parked there (review P2: lastTarget == temp destination)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'done')], 3))
      vi.advanceTimersByTime(20_000)
      const mgr = store.getState().agents['mgr01~manager']
      // walked back toward the GATE (its own seat), not parked at the member desk
      expect(Math.hypot(mgr.position.x - MANAGER_GATE.x, mgr.position.y - MANAGER_GATE.y)).toBeLessThan(60)
      void memberDesk
    } finally {
      cleanup()
    }
  })

  it('CR-3 audit: an executor stranded in a rest area after going blocked is walked back to its desk', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99) // wander into the last rest rect (research)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working')]))
      vi.advanceTimersByTime(94_999)
      randomSpy.mockReturnValueOnce(0.01) // allow a break, retaining the research target
      vi.advanceTimersByTime(1)
      vi.advanceTimersByTime(8_000) // mid-dwell, standing in a rest area
      const research = ZONE_FLOOR_RECTS.research
      const stranded = store.getState().agents['exe01~executor']
      const inResearch = stranded.position.x >= research.x1 - 16 && stranded.position.x <= research.x2 + 16
      expect(inResearch).toBe(true)
      // goes BLOCKED mid-break: the rework order pulls it back to its DESK,
      // not left standing in research (review P2: lastTarget == wander point)
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'blocked')], 2))
      vi.advanceTimersByTime(30_000)
      const back = store.getState().agents['exe01~executor']
      const desk = workSeatFor('executor', 0)
      expect(Math.hypot(back.position.x - desk.x, back.position.y - desk.y)).toBeLessThan(60)
      expect(back.behavior).toBe('scratch-head')
    } finally {
      randomSpy.mockRestore()
      cleanup()
    }
  })

  it('CR-11 standby: with a workflow active, idle members relocate to their work seats', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([
        atwMember('rev01', 'reviewer', 'idle'),
        atwMember('exe01', 'executor', 'idle'),
      ]))
      vi.advanceTimersByTime(3_500) // the workflow is active from the first
      // snapshot — idle members stand by AT THEIR WORK SEATS (CR-11); the
      // meeting-room opening only applies to a calm (no-workflow) office
      const rev = store.getState().agents['rev01~reviewer']
      const qaSeat = workSeatFor('reviewer', 0)
      expect(Math.hypot(rev.position.x - qaSeat.x, rev.position.y - qaSeat.y)).toBeLessThan(60) // standby at the desk
      expect(rev.behavior).toBe('idle') // waiting, honest animation
    } finally {
      cleanup()
    }
  })

  it('CR-11: when the workflow ends, standby members return to the meeting room', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot((() => {
        const e = envelope([atwMember('rev01', 'reviewer', 'idle')], 1)
        e.snapshot.workflow = 'ATW 执行与审核流程 · team'
        return e
      })())
      vi.advanceTimersByTime(3_000)
      const qaSeat = workSeatFor('reviewer', 0)
      let rev = store.getState().agents['rev01~reviewer']
      expect(Math.hypot(rev.position.x - qaSeat.x, rev.position.y - qaSeat.y)).toBeLessThan(60) // standing by
      // workflow ends → back to the meeting-room rest seat
      const ended = envelope([atwMember('rev01', 'reviewer', 'idle')], 2, null)
      store.getState().applyAtwSnapshot(ended)
      vi.advanceTimersByTime(3_000)
      rev = store.getState().agents['rev01~reviewer']
      const meeting = ZONE_FLOOR_RECTS.meetingRoom
      expect(rev.position.x).toBeGreaterThanOrEqual(meeting.x1)
      expect(rev.position.x).toBeLessThanOrEqual(meeting.x2)
      expect(rev.position.y).toBeGreaterThanOrEqual(meeting.y1)
      expect(rev.position.y).toBeLessThanOrEqual(meeting.y2)
    } finally {
      cleanup()
    }
  })

  it('CR-11: a stale interruption cannot lose a staggered standby launch (review P1/P2)', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([
        atwMember('rev01', 'reviewer', 'idle'),
        atwMember('exe01', 'executor', 'idle'),
      ]))
      // flip: rev01 launches at readyAt 0, exe01 at +600ms
      vi.advanceTimersByTime(100)
      // stale BEFORE exe01's stagger slot — the queued launch must survive
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'stale' } })
      vi.advanceTimersByTime(1_500) // past exe01's slot, still stale — holds
      const held = store.getState().agents['exe01~executor']
      expect(held.inGroupEvent).toBe(false)
      // recovery: the pass completes the queued launch
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'ok' } })
      vi.advanceTimersByTime(5_000)
      const standby = store.getState().agents['exe01~executor']
      const ownSeat = workSeatFor('executor', 0) // exe01's own cluster seat
      expect(Math.hypot(standby.position.x - ownSeat.x, standby.position.y - ownSeat.y)).toBeLessThan(60)
      expect(standby.behavior).toBe('idle')
    } finally {
      cleanup()
    }
  })

  it('a member who finishes walks to their stable rest seat and the rest animation is honest', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'working')]))
      vi.advanceTimersByTime(2_000)

      store.getState().applyAtwSnapshot(envelope([atwMember('exe01', 'executor', 'done')], 2))
      vi.advanceTimersByTime(20_000)
      const resting = useOfficeStore.getState().agents['exe01~executor']
      expect(resting.inGroupEvent).toBe(false) // the rest walk released the lock
      expect(resting.behavior).toBe('idle')
      expect(resting.expression).toBe('happy') // done rests happy
    } finally {
      cleanup()
    }
  })

  it('a stale interruption leaves nothing behind: locks released, queue reset, handover resumes on recovery', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor')]))
      vi.advanceTimersByTime(2_000)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 2))
      vi.advanceTimersByTime(1_000)
      expect(useOfficeStore.getState().agents['mgr01~manager'].inGroupEvent).toBe(true) // mid-handover

      // stale hits MID-handover: the interrupted generation must not leave the
      // manager chat/locked/busy
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'stale' } })
      vi.advanceTimersByTime(100)
      const mgr = useOfficeStore.getState().agents['mgr01~manager']
      expect(mgr.inGroupEvent).toBe(false) // walk lock released
      expect(mgr.groupTarget).toBeNull()
      expect(mgr.behavior).toBe('idle') // honest rest, no chat animation residue

      // recovery: a fresh delivery re-dispatches (busy flag was reset, latch cleared)
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, quality: 'ok' } })
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'working')], 3))
      vi.advanceTimersByTime(100)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 4))
      vi.advanceTimersByTime(30_000)
      const done = useOfficeStore.getState().agents['mgr01~manager']
      expect(done.inGroupEvent).toBe(false) // the recovered handover completed
      expect(done.groupTarget).toBeNull()
      for (const id of ['mgr01~manager']) {
        expect(useOfficeStore.getState().agents[id].behavior).toBe('gantt-chart')
      }
    } finally {
      cleanup()
    }
  })

  it('the manager walking away mid-dwell cannot have the new journey clobbered by the old dwell callback', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor')]))
      vi.advanceTimersByTime(2_000)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 2))
      vi.advanceTimersByTime(4_000) // arrival + INTO the 3s dwell
      expect(useOfficeStore.getState().agents['mgr01~manager'].behavior).toBe('chat')

      // terminal + manager done: the manager starts its own walk home — a NEW
      // journey superseding the dwell
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, terminal: { status: 'completed' } } })
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager', 'done'), atwMember('exe01', 'executor', 'done')], 3))
      vi.advanceTimersByTime(30_000)
      const mgr = useOfficeStore.getState().agents['mgr01~manager']
      // CR-8: after completion the manager may be mid free-roam stretch at any
      // instant — the invariants are the rest-area position and honest animation
      const inRestArea = [ZONE_FLOOR_RECTS.meetingRoom, ZONE_FLOOR_RECTS.lounge, ZONE_FLOOR_RECTS.research]
        .some((r) => mgr.position.x >= r.x1 - 16 && mgr.position.x <= r.x2 + 16 &&
          mgr.position.y >= r.y1 - 16 && mgr.position.y <= r.y2 + 16)
      expect(inRestArea).toBe(true)
      expect(mgr.behavior).toBe('idle')
      expect(['normal', 'happy']).toContain(mgr.expression)

      // and the queue did not wedge: a later cycle still dispatches handovers
      useOfficeStore.setState({ atwMeta: { ...useOfficeStore.getState().atwMeta, terminal: null } })
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'working')], 4))
      vi.advanceTimersByTime(2_000)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 5))
      vi.advanceTimersByTime(30_000)
      expect(useOfficeStore.getState().agents['mgr01~manager'].inGroupEvent).toBe(false)
      expect(useOfficeStore.getState().agents['mgr01~manager'].behavior).toBe('gantt-chart')
    } finally {
      cleanup()
    }
  })

  it('the final walk timeout releases the queue instead of wedging managerBusy', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    // NO walker: the manager's handover walk can never physically complete
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor')]))
      vi.advanceTimersByTime(2_000)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 2))
      vi.advanceTimersByTime(90_000) // timeout + 3 re-issues, all fruitless
      const bailed = useOfficeStore.getState().agents['mgr01~manager']
      // the bail released the lock; the CR-3 audit then re-walks the WORKING
      // manager toward its gate (transit 'idle' behavior) — expected
      expect(bailed.groupTarget).toEqual(MANAGER_GATE)

      // the queue must NOT be wedged: a later delivery still dispatches the manager
      installWalker(store) // now walks complete
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'working')], 3))
      vi.advanceTimersByTime(100)
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval')], 4))
      vi.advanceTimersByTime(30_000)
      const done = useOfficeStore.getState().agents['mgr01~manager']
      expect(done.inGroupEvent).toBe(false) // the recovered handover ran to completion
      expect(done.behavior).toBe('gantt-chart')
    } finally {
      cleanup()
    }
  })

  it('AVO-202 keeps a paused idle opening on its original route and resumes physical arrival', () => {
    const store = useOfficeStore
    store.setState({ integration: 'dashboard', isPaused: false })
    const cleanup = startAtwChoreography(store, { resumeCurrent: true })
    try {
      const first = envelope([atwMember('opening-idle', 'executor', 'idle')])
      store.getState().applyAtwSnapshot({ ...first, dashboard_opening: 1,
        snapshot: { ...first.snapshot, execution_state: 'not-started' } })
      vi.advanceTimersByTime(0)
      const id = 'opening-idle~executor'
      const entered = store.getState().agents[id]
      const route = entered.groupTarget
      expect(entered.inGroupEvent).toBe(true)
      expect(route).toEqual(entered.atw.workSeat)
      vi.advanceTimersByTime(10_000)
      store.setState({ isPaused: true })
      vi.advanceTimersByTime(85_000)
      const paused = store.getState().agents[id]
      expect(paused.inGroupEvent).toBe(true)
      expect(paused.groupTarget).toBe(route)
      expect(paused.position).toEqual(entered.position)

      store.setState({ isPaused: false })
      vi.advanceTimersByTime(5_000)
      const resumed = store.getState().agents[id]
      expect(resumed.inGroupEvent).toBe(true)
      expect(resumed.groupTarget).toBe(route)
      store.setState({ agents: { ...store.getState().agents,
        [id]: { ...resumed, position: { ...route }, isMoving: false, journeyTarget: null } } })
      vi.advanceTimersByTime(500) // 400ms physical-arrival poll plus its zero-delay completion
      expect(store.getState().agents[id]).toMatchObject({ position: route,
        status: 'idle', inGroupEvent: false, groupTarget: null })
    } finally { cleanup() }
  })

  it('AVO-202 charges arrival retries only for active movement time', () => {
    const store = useOfficeStore
    store.setState({ integration: 'dashboard', isPaused: false })
    const cleanup = startAtwChoreography(store, { resumeCurrent: true })
    try {
      const first = envelope([atwMember('opening-budget', 'executor', 'idle')])
      store.getState().applyAtwSnapshot({ ...first, dashboard_opening: 1,
        snapshot: { ...first.snapshot, execution_state: 'not-started' } })
      vi.advanceTimersByTime(0)
      const id = 'opening-budget~executor'
      const route = store.getState().agents[id].groupTarget
      vi.advanceTimersByTime(19_000)
      store.setState({ isPaused: true })
      vi.advanceTimersByTime(85_000)
      store.setState({ isPaused: false })
      vi.advanceTimersByTime(900)
      expect(store.getState().agents[id].groupTarget).toBe(route)
      vi.advanceTimersByTime(500) // the next 400ms poll observes the exhausted active budget
      expect(store.getState().agents[id].groupTarget).toEqual(route)
      expect(store.getState().agents[id].groupTarget).not.toBe(route)
      expect(store.getState().agents[id].inGroupEvent).toBe(true)
    } finally { cleanup() }
  })

  it('AVO-202 freezes every in-flight entry walk during pause and resumes its original route', () => {
    const store = useOfficeStore
    store.setState({ integration: 'dashboard', isPaused: false })
    const cleanup = startAtwChoreography(store, { resumeCurrent: true })
    try {
      const members = Array.from({ length: 9 }, (_, i) => atwMember(`opening-${i}`, 'executor', 'idle'))
      const first = envelope(members)
      store.getState().applyAtwSnapshot({ ...first, dashboard_opening: 1,
        snapshot: { ...first.snapshot, execution_state: 'not-started' } })
      vi.advanceTimersByTime(0)
      const entering = () => Object.values(store.getState().agents).filter((agent) => agent.inGroupEvent)
      // CR-14 R13: shuffled launch slots (0..8×STAGGER_MS) — the whole opening
      // is in flight once the last slot has fired.
      vi.advanceTimersByTime(4_900)
      expect(entering()).toHaveLength(9)
      const routes = new Map(entering().map((agent) => [agent.id, agent.groupTarget]))

      vi.advanceTimersByTime(100)
      store.setState({ isPaused: true })
      vi.advanceTimersByTime(2_000)
      // the pause freezes every walk on its original route — nobody teleports
      expect(entering()).toHaveLength(9)
      for (const agent of entering()) expect(agent.groupTarget).toEqual(routes.get(agent.id))

      store.setState({ isPaused: false })
      vi.advanceTimersByTime(500)
      // resumed: everyone is still walking their ORIGINAL route (no relaunch)
      expect(entering()).toHaveLength(9)
      for (const agent of entering()) expect(agent.groupTarget).toEqual(routes.get(agent.id))
    } finally { cleanup() }
  })

  it('the settle check follows the PUBLISHED walk target when avoidOverlap moves it', () => {
    const store = useOfficeStore
    const cleanup = startAtwChoreography(store)
    installWalker(store)
    try {
      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor'), atwMember('exe02', 'executor')]))
      vi.advanceTimersByTime(2_000)
      const seat1 = useOfficeStore.getState().agents['exe01~executor'].position
      // exe02 parks right next to exe01's seat: the deliverer's walk target gets
      // side-stepped by avoidOverlap — the OLD check (8px around the nominal seat)
      // would never see the member settled and drop the handover after 20s.
      useOfficeStore.setState({ agents: { ...useOfficeStore.getState().agents, 'exe02~executor': { ...useOfficeStore.getState().agents['exe02~executor'], position: { x: seat1.x + 34, y: seat1.y } } } })

      store.getState().applyAtwSnapshot(envelope([atwMember('mgr01', 'manager'), atwMember('exe01', 'executor', 'awaiting-approval'), atwMember('exe02', 'executor')], 2))
      vi.advanceTimersByTime(25_000) // member walk + settle + manager visit + dwell + return
      const mgr = useOfficeStore.getState().agents['mgr01~manager']
      expect(mgr.inGroupEvent).toBe(false) // the handover was NOT dropped — it completed
      expect(useOfficeStore.getState().agents['exe01~executor'].behavior).toBe('await-approval')
      expect(useOfficeStore.getState().agents['exe02~executor'].behavior).toBe('typing') // untouched, honest
    } finally {
      cleanup()
    }
  })
})

function inRect(point, rect) {
  return point.x >= rect.x1 && point.x <= rect.x2 && point.y >= rect.y1 && point.y <= rect.y2
}
