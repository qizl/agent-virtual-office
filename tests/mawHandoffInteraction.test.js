import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useOfficeStore } from '../src/systems/store.js'
import { startMawChoreography } from '../src/systems/mawChoreography.js'
import { mawHandoffId } from '../src/inference/dashboardSnapshot.js'

const devTask = { seq: 1, round: 1, type: 'dev', source_ref: 'executor-1/task-001.json', ref_task: null }
const reviewTask = { seq: 2, round: 1, type: 'review', source_ref: 'reviewer-1/task-002.json', ref_task: devTask.source_ref }
const edge = {
  id: mawHandoffId('submission', 'executor-one', 'reviewer-one', devTask.source_ref, reviewTask.source_ref),
  kind: 'submission', sender_member_id: 'executor-one', recipient_member_id: 'reviewer-one',
  source_task: devTask.source_ref, target_task: reviewTask.source_ref,
}

function snapshot({ seq, sourceStatus = 'working', handoffs = [], handoffState = 'complete', reviewerStatus = 'planning', members, roleHandoffs, terminal = null }) {
  return {
    schema: 'avo.maw-snapshot/1', sampled_at: seq * 1000, workflow: 'develop', quality: 'ok', quality_detail: null,
    terminal, role_handoffs: roleHandoffs, assignment_state: 'assigned', handoff_state: handoffState, handoffs,
    members: members ?? [
      { id: 'executor-one', role: 'executor', status: sourceStatus, label: 'Executor One', detail: null, round: 1,
        task_kind: 'dev', verdict: null, terminate: null, stalled: false, current_task: devTask, handoff_pending: null },
      { id: 'reviewer-one', role: 'reviewer', status: reviewerStatus, label: 'Reviewer One', detail: null, round: 1,
        task_kind: 'review', verdict: null, terminate: null, stalled: false, current_task: reviewTask, handoff_pending: null },
      { id: 'manager-one', role: 'manager', status: 'working', label: 'Manager', detail: null, round: 1,
        task_kind: null, verdict: null, terminate: null, stalled: false, current_task: null, handoff_pending: null },
    ],
  }
}

function extraMember(id, role, task, status = 'planning') {
  return { id, role, status, label: id, detail: null, round: task.round,
    task_kind: task.type, verdict: null, terminate: null, stalled: false, current_task: task, handoff_pending: null }
}

function submission(sender, recipient, source, target) {
  return { id: mawHandoffId('submission', sender, recipient, source.source_ref, target.source_ref),
    kind: 'submission', sender_member_id: sender, recipient_member_id: recipient,
    source_task: source.source_ref, target_task: target.source_ref }
}

function apply(seq, options = {}) {
  useOfficeStore.getState().applyMawSnapshot({ server_epoch: 1, seq, dashboard_hydration: 1, dashboard_recovery: 0,
    dashboard_opening: 0, snapshot: snapshot({ seq, ...options }) })
}

const walkerUnsubs = []
function installWalker() {
  const store = useOfficeStore
  const unsubscribe = store.subscribe(() => {
    for (const agent of Object.values(store.getState().agents)) {
      if (!agent?.inGroupEvent || !agent.groupTarget) continue
      if (agent.position?.x === agent.groupTarget.x && agent.position?.y === agent.groupTarget.y) continue
      const id = agent.id
      setTimeout(() => {
        const current = store.getState().agents[id]
        if (store.getState().isPaused || !current?.inGroupEvent || !current.groupTarget) return
        if (current.position?.x === current.groupTarget.x && current.position?.y === current.groupTarget.y) return
        store.setState({ agents: { ...store.getState().agents,
          [id]: { ...current, position: { ...current.groupTarget }, isMoving: false, journeyTarget: null } } })
      }, 500)
    }
  })
  walkerUnsubs.push(unsubscribe)
}

async function travelThroughConversation() {
  await vi.advanceTimersByTimeAsync(1000)
  return useOfficeStore.getState()
}

describe('live factual handoff choreography', () => {
  beforeEach(() => {
    // CR-14 R13: launch slots come from a shuffled deck — pin the shuffle to
    // the identity permutation so the timed windows below stay deterministic.
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })
  beforeEach(() => {
    while (walkerUnsubs.length) walkerUnsubs.shift()()
    vi.useFakeTimers()
    useOfficeStore.setState({ mode: 'maw', integration: 'dashboard', agents: {}, mawMeta: null, mawHandoffMarker: null, mawHandoffFallbacks: [], isPaused: false, reducedMotion: false })
  })
  afterEach(() => {
    while (walkerUnsubs.length) walkerUnsubs.shift()()
    vi.useRealTimers()
  })

  it('uses the exact submitted developer and reviewer, faces them during a three-second conversation, then returns them', async () => {
    apply(1)
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    const before = useOfficeStore.getState().agents['executor-one~executor'].position
    apply(2)
    apply(3, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    const moving = useOfficeStore.getState().agents
    expect(moving['executor-one~executor'].inGroupEvent).toBe(true)
    expect(moving['reviewer-one~reviewer'].inGroupEvent).toBe(true)
    expect(moving['manager-one~manager'].inGroupEvent).toBe(false)
    expect(moving['executor-one~executor'].groupTarget).not.toEqual(before)

    const chatting = await travelThroughConversation()
    const sender = chatting.agents['executor-one~executor']
    const recipient = chatting.agents['reviewer-one~reviewer']
    expect(sender.behavior).toBe('chat')
    expect(recipient.behavior).toBe('chat')
    expect(sender.facing).not.toBe(recipient.facing)
    expect(sender.position).toEqual(sender.groupTarget)
    expect(recipient.position).toEqual(recipient.groupTarget)

    await vi.advanceTimersByTimeAsync(2200)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).toBe('chat')
    await vi.advanceTimersByTimeAsync(900)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).not.toBe('chat')
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].behavior).not.toBe('chat')
    cleanup()
  })

  it('sends review results back from the reviewer to the referenced developer', async () => {
    apply(1)
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2)
    const result = { id: mawHandoffId('review-result', 'reviewer-one', 'executor-one', reviewTask.source_ref, devTask.source_ref),
      kind: 'review-result', sender_member_id: 'reviewer-one',
      recipient_member_id: 'executor-one', source_task: reviewTask.source_ref, target_task: devTask.source_ref }
    apply(3, { handoffs: [result], reviewerStatus: 'done' })
    const agents = useOfficeStore.getState().agents
    expect(agents['reviewer-one~reviewer'].inGroupEvent).toBe(true)
    expect(agents['executor-one~executor'].inGroupEvent).toBe(true)
    expect(agents['manager-one~manager'].inGroupEvent).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].behavior).toBe('chat')
    cleanup()
  })

  it('deduplicates repeated facts and cancels a stale pair without losing a blocked status', async () => {
    apply(1)
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2)
    apply(3, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    await vi.advanceTimersByTimeAsync(1000)
    apply(4, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).toBe('chat')

    apply(5, { sourceStatus: 'awaiting-approval', handoffs: [], handoffState: 'unavailable', reviewerStatus: 'blocked' })
    const stopped = useOfficeStore.getState().agents
    expect(stopped['executor-one~executor'].inGroupEvent).toBe(false)
    expect(stopped['reviewer-one~reviewer'].inGroupEvent).toBe(false)
    expect(stopped['reviewer-one~reviewer'].status).toBe('blocked')
    expect(stopped['reviewer-one~reviewer'].behavior).toBe('scratch-head')
    cleanup()
  })

  it('freezes the conversation clock while the office is paused', async () => {
    apply(1)
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2)
    apply(3, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).toBe('chat')

    useOfficeStore.setState({ isPaused: true })
    await vi.advanceTimersByTimeAsync(5000)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).toBe('chat')
    useOfficeStore.setState({ isPaused: false })
    await vi.advanceTimersByTimeAsync(2000)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).toBe('chat')
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).not.toBe('chat')
    cleanup()
  })

  it('does not time out a handoff while physical walks are paused', async () => {
    apply(1)
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2)
    useOfficeStore.setState({ isPaused: true })
    apply(3, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    const initial = useOfficeStore.getState().agents['executor-one~executor'].position
    await vi.advanceTimersByTimeAsync(50_000)
    const held = useOfficeStore.getState().agents['executor-one~executor']
    expect(held.inGroupEvent).toBe(true)
    expect(held.position).toEqual(initial)

    useOfficeStore.setState({ isPaused: false })
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['executor-one~executor'].behavior).toBe('chat')
    cleanup()
  })

  it('does not replay existing interactions on Dashboard hydration', () => {
    apply(1, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2, { sourceStatus: 'awaiting-approval', handoffs: [edge] })
    expect(useOfficeStore.getState().agents['executor-one~executor'].inGroupEvent).toBe(false)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].inGroupEvent).toBe(false)
    cleanup()
  })

  it('queues two handoffs sharing a sender until the first pair has returned', async () => {
    const laterReview = { ...reviewTask, seq: 3, source_ref: 'reviewer-2/task-003.json' }
    const nextEdge = submission('executor-one', 'reviewer-two', devTask, laterReview)
    const members = [...snapshot({ seq: 1 }).members, extraMember('reviewer-two', 'reviewer', laterReview)]
    apply(1, { members })
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2, { members })
    apply(3, { members, handoffs: [edge, nextEdge] })

    let agents = useOfficeStore.getState().agents
    expect(agents['executor-one~executor'].inGroupEvent).toBe(true)
    expect(agents['reviewer-one~reviewer'].inGroupEvent).toBe(true)
    expect(agents['reviewer-two~reviewer'].inGroupEvent).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].behavior).toBe('chat')
    await vi.advanceTimersByTimeAsync(2200)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].behavior).toBe('chat')
    expect(useOfficeStore.getState().agents['reviewer-two~reviewer'].inGroupEvent).toBe(false)

    await vi.advanceTimersByTimeAsync(1600)
    agents = useOfficeStore.getState().agents
    expect(agents['reviewer-one~reviewer'].inGroupEvent).toBe(false)
    expect(agents['executor-one~executor'].inGroupEvent).toBe(true)
    expect(agents['reviewer-two~reviewer'].inGroupEvent).toBe(true)
    expect(agents['executor-one~executor'].behavior).toBe('chat')
    expect(agents['reviewer-two~reviewer'].behavior).toBe('chat')

    await vi.advanceTimersByTimeAsync(5000)
    apply(4, { members, handoffs: [edge, nextEdge] })
    expect(Object.values(useOfficeStore.getState().agents).every((agent) => !agent.inGroupEvent)).toBe(true)
    cleanup()
  })

  it('runs disjoint sender-recipient pairs in parallel instead of globally serializing them', async () => {
    const secondDev = { ...devTask, seq: 3, source_ref: 'executor-2/task-003.json' }
    const secondReview = { ...reviewTask, seq: 4, source_ref: 'reviewer-2/task-004.json', ref_task: secondDev.source_ref }
    const secondEdge = submission('executor-two', 'reviewer-two', secondDev, secondReview)
    const members = [...snapshot({ seq: 1 }).members,
      extraMember('executor-two', 'executor', secondDev, 'working'), extraMember('reviewer-two', 'reviewer', secondReview)]
    apply(1, { members })
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2, { members })
    apply(3, { members, handoffs: [edge, secondEdge] })
    const pairIds = ['executor-one~executor', 'reviewer-one~reviewer', 'executor-two~executor', 'reviewer-two~reviewer']
    for (const id of pairIds) expect(useOfficeStore.getState().agents[id].inGroupEvent).toBe(true)
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)

    await vi.advanceTimersByTimeAsync(1000)
    for (const id of pairIds) expect(useOfficeStore.getState().agents[id].behavior).toBe('chat')
    await vi.advanceTimersByTimeAsync(4000)
    for (const id of pairIds) expect(useOfficeStore.getState().agents[id].inGroupEvent).toBe(false)
    cleanup()
  })

  it('waits for a late recipient and does not consume the event while that member is unavailable', async () => {
    const base = snapshot({ seq: 1, sourceStatus: 'awaiting-approval' }).members
    apply(1, { members: base.filter((member) => member.id !== 'reviewer-one') })
    installWalker()
    const cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
    apply(2, { members: base.filter((member) => member.id !== 'reviewer-one') })
    const unavailable = base.map((member) => member.id === 'reviewer-one' ? { ...member, terminate: 'initialized' } : member)
    apply(3, { members: unavailable, handoffs: [edge] })
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['executor-one~executor'].inGroupEvent).toBe(false)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].inGroupEvent).toBe(false)

    apply(4, { members: base, handoffs: [edge] })
    expect(useOfficeStore.getState().agents['executor-one~executor'].inGroupEvent).toBe(true)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].inGroupEvent).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].behavior).toBe('chat')
    cleanup()
  })
})


const roleResult = {
  result_id: 'submitted-executor', duty_id: 'duty-executor',
  sender_member_id: 'executor-one', recipient_member_id: 'manager-one',
  submitted_at: new Date(2500).toISOString(),
}

function windowFor(events, activeDuties = [roleResult.duty_id], coverage = 'complete') {
  return { version: 1, coverage, events, active_duty_ids: activeDuties }
}

describe('role-file result handoffs', () => {
  let cleanup
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    useOfficeStore.setState({ mode: 'maw', integration: 'dashboard', agents: {}, mawMeta: null,
      mawHandoffMarker: null, mawHandoffFallbacks: [], isPaused: false, reducedMotion: false })
    installWalker()
    cleanup = startMawChoreography(useOfficeStore, { resumeCurrent: true })
  })
  afterEach(() => {
    cleanup()
    while (walkerUnsubs.length) walkerUnsubs.shift()()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('displays an observed submit through travel, updates the same result on receipt and completes through terminal', async () => {
    apply(2, { roleHandoffs: windowFor([]) })
    apply(3, { roleHandoffs: windowFor([roleResult]) })
    let state = useOfficeStore.getState()
    expect(state.mawHandoffMarker).toMatchObject({ result_id: roleResult.result_id, phase: 'submitted' })
    expect(state.agents['manager-one~manager'].inGroupEvent).toBe(true)
    expect(state.agents['executor-one~executor'].inGroupEvent).toBe(true)
    const consumed = { ...roleResult, consumed_at: '1970-01-01T00:00:02.500500Z' }
    apply(4, { roleHandoffs: windowFor([consumed]), terminal: 'completed' })
    state = await travelThroughConversation()
    expect(state.mawHandoffMarker).toMatchObject({ result_id: roleResult.result_id, phase: 'consumed' })
    expect(state.agents['manager-one~manager'].behavior).toBe('chat')
    await vi.advanceTimersByTimeAsync(4000)
    apply(5, { roleHandoffs: windowFor([consumed]), terminal: 'completed' })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
  })

  it('does not replay baseline, truncated or reopened results', async () => {
    apply(3, { roleHandoffs: windowFor([roleResult]) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
    apply(4, { roleHandoffs: windowFor([], [roleResult.duty_id], 'partial') })
    apply(5, { roleHandoffs: windowFor([roleResult]) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
    const next = { ...roleResult, result_id: 'next-result', submitted_at: new Date(5500).toISOString() }
    apply(6, { roleHandoffs: windowFor([next]) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(true)
    apply(7, { roleHandoffs: windowFor([], ['new-duty']) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
    expect(useOfficeStore.getState().mawHandoffMarker).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['manager-one~manager'].behavior).not.toBe('chat')
  })

  it('uses a complete predecessor to detect a submit and keeps a conflicting ID from replaying', async () => {
    apply(3, { roleHandoffs: windowFor([]) })
    // The producer timestamps its sample after reading, so the next result can predate it.
    apply(4, { roleHandoffs: windowFor([roleResult]) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(true)
    const conflict = { ...roleResult, submitted_at: new Date(4500).toISOString() }
    apply(5, { roleHandoffs: windowFor([conflict]) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
    expect(useOfficeStore.getState().mawHandoffMarker).toBeNull()
    apply(6, { roleHandoffs: windowFor([roleResult]) })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(useOfficeStore.getState().agents['manager-one~manager'].behavior).not.toBe('chat')
  })

  it('matches the leading marker to the moving pair and preserves a waiting result', async () => {
    apply(2, { roleHandoffs: windowFor([]) })
    const second = {
      ...roleResult, result_id: 'review-received', duty_id: 'duty-review', sender_member_id: 'reviewer-one',
      submitted_at: new Date(2800).toISOString(), consumed_at: new Date(2900).toISOString(),
    }
    apply(3, { roleHandoffs: windowFor([second, roleResult], [roleResult.duty_id, second.duty_id]) })
    expect(useOfficeStore.getState().mawHandoffMarker?.result_id).toBe(roleResult.result_id)
    expect(useOfficeStore.getState().mawHandoffFallbacks).toEqual([expect.objectContaining({ result_id: second.result_id, phase: 'consumed' })])
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].inGroupEvent).toBe(false)
    await vi.advanceTimersByTimeAsync(4300)
    expect(useOfficeStore.getState().mawHandoffMarker?.result_id).toBe(second.result_id)
    expect(useOfficeStore.getState().agents['reviewer-one~reviewer'].inGroupEvent).toBe(true)
  })

  it('keeps the received marker when reduced motion bypasses travel and clears it when stale', () => {
    useOfficeStore.setState({ reducedMotion: true })
    apply(2, { roleHandoffs: windowFor([]) })
    const consumed = { ...roleResult, consumed_at: new Date(2700).toISOString() }
    apply(3, { roleHandoffs: windowFor([consumed]) })
    expect(useOfficeStore.getState().mawHandoffMarker).toMatchObject({ phase: 'consumed' })
    expect(useOfficeStore.getState().agents['manager-one~manager'].inGroupEvent).toBe(false)
    useOfficeStore.getState().freezeMawSnapshot()
    expect(useOfficeStore.getState().mawHandoffMarker).toBeNull()
  })
})
