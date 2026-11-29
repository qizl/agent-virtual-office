import { describe, expect, it } from 'vitest'
import { buildHistoryPresentation, HISTORY_MAX_OPENING_MS, HISTORY_MAX_STEP_MS, historyCue, historyStage, prepareHistoryTimeline, sampleHistoryPresentation } from '../src/inference/dashboardHistoryChoreography.js'
import { historyRosterFor } from '../src/inference/dashboardIntegration.js'
import { calculateJourney, doorPassageRect, isOnFloor, isOnObstacle } from '../src/systems/movementSystem.js'
import { WALK_FRAME_INTERVAL } from '../src/systems/constants.js'
import { MANAGER_GATE, STAGGER_MS } from '../src/systems/mawChoreography.js'
import { mawHandoffId } from '../src/inference/dashboardSnapshot.js'

const members = [{ id: 'dev', role: 'executor' }, { id: 'rev', role: 'reviewer' }]
const agents = Object.fromEntries(members.map((member, i) => [`${member.id}~${member.role}`, {
  id: `${member.id}~${member.role}`, mawMember: true, status: 'idle', position: { x: 650 + i * 45, y: 300 },
  maw: { key: member.id, role: member.role, workSeat: { x: 340 + i * 120, y: 364 },
    restSeat: { x: 650 + i * 45, y: 300 }, verdict: null },
}]))
function step(activity = 'work', actor = 'dev', overrides = {}) {
  const task = { seq: activity === 'rework' ? 2 : 1, round: activity === 'rework' ? 2 : 1,
    type: actor === 'rev' ? 'review' : 'dev',
    source_ref: `${actor === 'rev' ? 'reviewer' : 'executor'}-1/task-${activity === 'rework' ? '002' : '001'}.json`,
    ref_task: activity === 'rework' ? 'executor-1/task-001.json' : null }
  return { id: 'event', snapshot: { members: members.map((member) => member.id === actor ? { ...member,
    status: ({ ready: 'idle', publication: 'planning', work: 'working', delivery: 'awaiting-approval', result: 'done', rework: 'planning', coordination: 'working' })[activity],
    task_kind: task.type, round: task.round, verdict: activity === 'result' ? 'pass' : null } : { ...member, status: 'idle' }) }, cue: { actor_member_id: actor, activity,
    task,
    related_member_ids: [], ...overrides } }
}
const context = (reason = 'step', position_ms = 0) => ({ reason, position_ms, index: 0 })
const progress = (step_elapsed_ms, extras = {}) => ({ step_elapsed_ms, locating: false, ...extras })

describe('Evidence-bound history presentation', () => {
  it('binds only the declared actor and changes role gestures without changing facts', () => {
    const original = JSON.stringify(agents)
    const plan = buildHistoryPresentation(step(), agents, {}, context())
    const scene = sampleHistoryPresentation(plan, progress(2000))
    expect(scene.agents['dev~executor']).toMatchObject({ active: true, behavior: 'typing' })
    expect(scene.agents['rev~reviewer']).toMatchObject({ active: false, behavior: 'idle', expression: 'normal' })
    expect(JSON.stringify(agents)).toBe(original)
    const review = sampleHistoryPresentation(buildHistoryPresentation(step('work', 'rev'), agents, {}, context()), progress(2000))
    expect(review.stage).toBe('评审记录')
    expect(review.agents['rev~reviewer'].behavior).toBe('magnifier')
  })

  it.each([['ready', 'thumbs-up'], ['publication', 'reading-screen'], ['delivery', 'pass-document'],
    ['result', 'thumbs-up'], ['rework', 'writing-notes'], ['coordination', 'gantt-chart']])('%s has a distinct recorded gesture', (activity, behavior) => {
    const scene = sampleHistoryPresentation(buildHistoryPresentation(step(activity), agents, {}, context()), progress(3800))
    expect(scene.agents['dev~executor'].behavior).toBe(behavior)
  })

  it('retains a failed reviewer result as a completed review, not invented developer work', () => {
    const reviewer = { ...agents['rev~reviewer'], status: 'done', maw: { ...agents['rev~reviewer'].maw, verdict: 'fail' } }
    const scene = sampleHistoryPresentation(buildHistoryPresentation(step('result', 'rev'), { ...agents, 'rev~reviewer': reviewer }, {}, context()), progress(2000))
    expect(scene.agents['rev~reviewer']).toMatchObject({ behavior: 'scratch-head', expression: 'confused' })
    expect(reviewer.status).toBe('done')
    expect(scene.agents['dev~executor'].behavior).toBe('idle')
  })

  it('rejects malformed cues into neutral presentation instead of guessing from labels or stale facts', () => {
    for (const cue of [undefined, { ...step().cue, activity: 'invented' }, { ...step().cue, actor_member_id: 'missing' },
      { ...step().cue, related_member_ids: ['dev'] }, { ...step().cue, related_member_ids: ['rev', 'rev'] },
      { ...step().cue, task: { ...step().cue.task, source_ref: '../private.json' } },
      { ...step().cue, task: { ...step().cue.task, ref_task: `executor-1/task-${'1'.repeat(130)}.json` } },
      { ...step().cue, task: { ...step().cue.task, ref_task: undefined } }]) {
      const record = { ...step(), label: 'working pass complete', cue }
      expect(historyCue(record)).toBeNull()
      const scene = sampleHistoryPresentation(buildHistoryPresentation(record, agents, {}, context()), progress(2000))
      expect(Object.values(scene.agents).every((agent) => agent.behavior === 'idle' && !agent.active)).toBe(true)
    }
  })

  it('validates explicit related task identity and keeps terminal a neutral global conclusion', () => {
    const record = step('publication', 'rev', { related_member_ids: ['dev'],
      task: { seq: 2, round: 1, type: 'review', source_ref: 'reviewer-1/task-002.json', ref_task: 'executor-1/task-001.json' } })
    expect(historyCue(record)).not.toBeNull()
    const scene = sampleHistoryPresentation(buildHistoryPresentation(record, agents, {}, context()), progress(2000))
    expect(scene.agents['dev~executor'].related).toBe(true)
    expect(scene.agents['dev~executor'].active).toBe(false)
    expect(historyStage({ ...record, snapshot: { ...record.snapshot, terminal: 'completed' }, cue: { actor_member_id: null, activity: 'terminal', task: null, related_member_ids: [] } })).toBe('终局记录')
  })

  it('does not turn an inconsistent work or result cue into an unrecorded action or positive conclusion', () => {
    const work = step('work')
    work.snapshot.members[0].status = 'idle'
    expect(historyCue(work)).toBeNull()
    const result = step('result')
    result.snapshot.members[0].verdict = null
    expect(historyCue(result)).toBeNull()
  })

  it('rejects reference-role mismatches without decoding opaque member identities or labels', () => {
    const valid = step('rework', 'dev', { related_member_ids: ['rev'] })
    expect(valid.cue.task.ref_task).toBe('executor-1/task-001.json')
    expect(historyCue(valid)).toBeNull()
    const malformedActor = step('coordination', 'dev')
    malformedActor.cue.task.source_ref = 'reviewer-1/task-001.json'
    expect(historyCue(malformedActor)).toBeNull()
    const permitted = step('publication', 'rev', { related_member_ids: ['dev'],
      task: { seq: 2, round: 1, type: 'review', source_ref: 'reviewer-1/task-002.json', ref_task: 'executor-1/task-001.json' } })
    expect(historyCue(permitted)).not.toBeNull()
  })
})

function handoffStep(kind = 'submission') {
  const devTask = { seq: 1, round: 1, type: 'dev', source_ref: 'executor-1/task-001.json', ref_task: null }
  const reviewTask = { seq: 2, round: 1, type: 'review', source_ref: 'reviewer-1/task-002.json', ref_task: devTask.source_ref }
  const result = kind === 'review-result'
  return { id: 'verified-handoff', snapshot: { handoff_state: 'complete', members: [
    { id: 'dev', role: 'executor', status: 'awaiting-approval', task_kind: 'dev', round: 1, current_task: devTask },
    { id: 'rev', role: 'reviewer', status: result ? 'done' : 'planning', task_kind: 'review', round: 1,
      verdict: result ? 'fail' : null, current_task: reviewTask },
  ] }, cue: { actor_member_id: 'rev', activity: result ? 'result' : 'publication', task: reviewTask,
    related_member_ids: ['dev'], handoff: { id: mawHandoffId(kind, result ? 'rev' : 'dev', result ? 'dev' : 'rev',
      result ? reviewTask.source_ref : devTask.source_ref, result ? devTask.source_ref : reviewTask.source_ref), kind, sender_member_id: result ? 'rev' : 'dev',
      recipient_member_id: result ? 'dev' : 'rev', source_task: result ? reviewTask.source_ref : devTask.source_ref,
      target_task: result ? devTask.source_ref : reviewTask.source_ref } } }
}

describe('Compiled handoff timeline', () => {
  it('holds ready records at default seats and stays at work posts through later idle/done records', () => {
    const ready = step('ready', 'dev')
    ready.id = 'ready-dev'
    const secondReady = step('ready', 'rev')
    secondReady.id = 'ready-reviewer'
    const readyTimeline = prepareHistoryTimeline([ready, secondReady], agents)
    for (const plan of readyTimeline.plans) {
      for (const [id, entry] of Object.entries(plan.entries)) {
        expect(entry.base).toEqual(agents[id].maw.restSeat)
        expect(entry.segments[0].distance).toBe(0)
      }
    }

    const work = step('work')
    const idleAndDone = { id: 'idle-done', snapshot: { members: [
      { id: 'dev', role: 'executor', status: 'done' },
      { id: 'rev', role: 'reviewer', status: 'idle' },
    ] }, cue: null }
    const timeline = prepareHistoryTimeline([work, idleAndDone], agents)
    const first = timeline.plans[0], next = timeline.plans[1]
    expect(first.entries['dev~executor'].segments[0].distance).toBeGreaterThan(0)
    expect(first.entries['rev~reviewer'].segments[0].distance).toBeGreaterThan(0)
    for (const [id, entry] of Object.entries(next.entries)) {
      expect(entry.base).toEqual(agents[id].maw.workSeat)
      expect(entry.segments[0].distance).toBe(0)
      expect(sampleHistoryPresentation(next, progress(next.duration_ms)).agents[id].position)
        .toMatchObject(agents[id].maw.workSeat)
    }
  })

  it('keeps queued walkers at their seats and releases the shared door before the previous walker reaches its work post', () => {
    const office = structuredClone(agents)
    office['dev~executor'].maw.workSeat = { x: 140, y: 275 }
    office['rev~reviewer'].maw.workSeat = { x: 140, y: 385 }
    office['manager~manager'] = {
      id: 'manager~manager', mawMember: true, status: 'idle', position: { x: 735, y: 285 },
      maw: { key: 'manager', role: 'manager', restSeat: { x: 735, y: 285 }, workSeat: MANAGER_GATE },
    }
    const publication = {
      id: 'dispatch-first',
      snapshot: { members: [
        { id: 'dev', role: 'executor', status: 'planning' },
        { id: 'rev', role: 'reviewer', status: 'idle' },
        { id: 'manager', role: 'manager', status: 'working' },
      ] },
      cue: { actor_member_id: 'manager', activity: 'coordination', task: null, related_member_ids: [] },
    }
    const next = { ...publication, id: 'later', cue: null }
    const { plans: [opening, steady] } = prepareHistoryTimeline([publication, next], office)
    const sample = (elapsed) => sampleHistoryPresentation(opening, progress(elapsed)).agents
    const ordered = Object.entries(opening.entries)
      .sort(([, a], [, b]) => a.segments[0].start_ms - b.segments[0].start_ms)
    const [[first, firstEntry], [second, secondEntry]] = ordered
    const departure = secondEntry.segments[0].start_ms
    expect(firstEntry.segments[0].start_ms).toBe(0)
    expect(departure).toBeGreaterThanOrEqual(STAGGER_MS)
    expect(sample(departure - 1)[second]).toMatchObject({ isMoving: false, position: office[second].maw.restSeat })
    expect(sample(departure + 25)[first].isMoving).toBe(true)
    expect(sample(departure + 25)[second].isMoving).toBe(true)
    const door = doorPassageRect('mainToMeeting')
    const crosses = new Set()
    for (let elapsed = 0; elapsed <= opening.duration_ms; elapsed += 25) {
      const inside = Object.entries(sample(elapsed)).filter(([, { position: { x, y } }]) =>
        x >= door.x1 && x <= door.x2 && y >= door.y1 && y <= door.y2)
      expect(inside.length).toBeLessThanOrEqual(1)
      for (const [id] of inside) crosses.add(id)
    }
    expect(crosses).toEqual(new Set(Object.keys(office)))
    const atWork = sampleHistoryPresentation(steady, progress(1)).agents
    for (const [id, agent] of Object.entries(office)) {
      expect(sample(opening.duration_ms)[id]).toMatchObject({ isMoving: false, position: agent.maw.workSeat })
      expect(atWork[id]).toMatchObject({ isMoving: false, position: agent.maw.workSeat })
    }
  })

  it('uses the live departure interval when routes do not share doors', () => {
    const office = structuredClone(agents)
    office['rev~reviewer'].position = { x: 510, y: 365 }
    office['rev~reviewer'].maw.restSeat = office['rev~reviewer'].position
    office['manager~manager'] = {
      id: 'manager~manager', mawMember: true, status: 'idle', position: { x: 175, y: 183 },
      maw: { key: 'manager', role: 'manager', restSeat: { x: 175, y: 183 }, workSeat: MANAGER_GATE },
    }
    const record = step('work')
    record.snapshot.members.push({ id: 'manager', role: 'manager', status: 'idle' })
    const [opening] = prepareHistoryTimeline([record], office).plans
    const departures = Object.values(opening.entries).map((entry) => entry.segments[0].start_ms).sort((a, b) => a - b)
    expect(departures).toEqual([0, STAGGER_MS, 2 * STAGGER_MS])
  })

  it('keeps terminal return animated on the terminal record before holding the final rest scene', () => {
    const office = structuredClone(agents)
    office['dev~executor'].position = { ...office['dev~executor'].maw.workSeat }
    office['rev~reviewer'].position = { ...office['rev~reviewer'].maw.workSeat }
    office['dev~executor'].maw.restSeat = { x: 650, y: 300 }
    office['rev~reviewer'].maw.restSeat = { x: 695, y: 300 }
    const record = step('work')
    const finalSnapshot = { terminal: 'completed', members: [
      { id: 'dev', status: 'done' }, { id: 'rev', status: 'done' },
    ] }
    const timeline = prepareHistoryTimeline([record], office, finalSnapshot)
    const plan = timeline.plans[0]
    const terminalStep = { ...record, snapshot: finalSnapshot,
      cue: { actor_member_id: null, activity: 'terminal', task: null, related_member_ids: [] } }
    const frame = buildHistoryPresentation(terminalStep, office, {}, { reason: 'step', index: 0,
      position_ms: timeline.duration_ms - 1000, step_start_ms: 0, plan })
    const animated = sampleHistoryPresentation(frame, progress(plan.duration_ms - 1000))
    expect(animated.agents['dev~executor'].isMoving).toBe(true)
    expect(animated.agents['dev~executor'].behavior).toBe('idle')
    expect(animated.agents['dev~executor'].position).not.toEqual(office['dev~executor'].maw.workSeat)
    const ended = buildHistoryPresentation(terminalStep, office, {}, { reason: 'end', index: 0,
      position_ms: timeline.duration_ms, step_start_ms: 0, plan })
    expect(sampleHistoryPresentation(ended, progress(plan.duration_ms)).agents['dev~executor'])
      .toMatchObject({ isMoving: false, position: office['dev~executor'].maw.restSeat })
  })

  it('keeps the opening walk usable for the maximum validated roster', () => {
    const publication = { id: 'large-opening', snapshot: { members: [
      { id: 'manager', role: 'manager', status: 'working' },
      ...Array.from({ length: 49 }, (_, i) => ({ id: `executor-${i + 1}`, role: 'executor', status: 'idle' })),
    ] }, cue: { actor_member_id: 'manager', activity: 'coordination', task: null, related_member_ids: [] } }
    const roster = historyRosterFor([publication])
    const timeline = prepareHistoryTimeline([publication], roster)
    const [opening] = timeline.plans
    expect(timeline.warnings).toEqual([])
    expect(opening.duration_ms).toBeGreaterThan(HISTORY_MAX_STEP_MS)
    expect(opening.duration_ms).toBeLessThanOrEqual(HISTORY_MAX_OPENING_MS)
    expect(Object.keys(opening.entries)).toHaveLength(50)
    const start = sampleHistoryPresentation(opening, progress(0)).agents
    const end = sampleHistoryPresentation(opening, progress(opening.duration_ms)).agents
    for (const [id, agent] of Object.entries(roster)) {
      expect(start[id].position).toMatchObject(agent.maw.restSeat)
      expect(end[id]).toMatchObject({ isMoving: false, position: agent.maw.workSeat })
    }
  })

  it('reveals a late member only at its causal record without moving existing members back to rest', () => {
    const first = step('work')
    first.snapshot.members = first.snapshot.members.filter((member) => member.id === 'dev')
    const late = step('ready', 'rev')
    const timeline = prepareHistoryTimeline([first, late], agents)
    expect(Object.keys(timeline.plans[0].entries)).toEqual(['dev~executor'])
    const second = timeline.plans[1]
    expect(second.entries['dev~executor'].segments[0].distance).toBe(0)
    expect(second.entries['rev~reviewer'].from).toEqual(agents['rev~reviewer'].maw.restSeat)
    expect(second.entries['rev~reviewer'].base).toEqual(agents['rev~reviewer'].maw.workSeat)
  })

  it('returns a failed review handoff to both work posts and holds them through neutral rework records', () => {
    const review = handoffStep('review-result')
    const neutral = { id: 'pending-rework', snapshot: { members: [
      { id: 'dev', role: 'executor', status: 'idle' },
      { id: 'rev', role: 'reviewer', status: 'done', verdict: 'fail' },
    ] } }
    const timeline = prepareHistoryTimeline([step('work'), review, neutral], agents)
    const handoff = timeline.plans[1]
    expect(handoff.handoff).toMatchObject({ sender: 'rev~reviewer', recipient: 'dev~executor' })
    expect(handoff.handoff.talk_end_ms - handoff.handoff.talk_start_ms).toBe(3000)
    expect(handoff.entries['rev~reviewer'].gesture).toEqual({ behavior: 'scratch-head', expression: 'confused' })
    for (const [id, agent] of Object.entries(agents)) {
      expect(sampleHistoryPresentation(handoff, progress(handoff.duration_ms)).agents[id].position)
        .toMatchObject(agent.maw.workSeat)
      expect(timeline.plans[2].entries[id].segments[0].distance).toBe(0)
    }
    expect(review.snapshot.members[1]).toMatchObject({ status: 'done', verdict: 'fail' })
  })

  it('returns on an explicit terminal snapshot even without a separate final snapshot, and never opens terminal-only history', () => {
    const terminal = { id: 'global-terminal', snapshot: { terminal: 'completed', members: members.map((member) => ({ ...member, status: 'done' })) },
      cue: { activity: 'terminal', actor_member_id: null, task: null, related_member_ids: [] } }
    const timeline = prepareHistoryTimeline([step('work'), terminal], agents)
    for (const [id, agent] of Object.entries(agents)) {
      expect(timeline.plans[1].entries[id].base).toEqual(agent.maw.restSeat)
      expect(timeline.plans[1].entries[id].segments[0].distance).toBeGreaterThan(0)
      expect(prepareHistoryTimeline([terminal], agents).plans[0].entries[id].segments[0].distance).toBe(0)
    }
  })

  it('uses exact task owners, walks to the recipient, converses for three seconds and returns without teleporting', () => {
    const record = handoffStep()
    expect(historyCue(record)).not.toBeNull()
    const timeline = prepareHistoryTimeline([record], agents)
    const plan = timeline.plans[0]
    expect(timeline.starts).toEqual([0])
    expect(timeline.duration_ms).toBeGreaterThan(4000)
    expect(timeline.duration_ms).toBeLessThanOrEqual(60000)
    expect(plan.handoff).toMatchObject({ sender: 'dev~executor', recipient: 'rev~reviewer' })
    expect(plan.handoff.talk_end_ms - plan.handoff.talk_start_ms).toBe(3000)
    const sample = (t) => sampleHistoryPresentation(plan, progress(t))
    const approach = sample(plan.handoff.talk_start_ms)
    expect(approach.agents['dev~executor']).toMatchObject({ behavior: 'chat', isMoving: false })
    expect(approach.agents['rev~reviewer']).toMatchObject({ behavior: 'chat', isMoving: false })
    expect(approach.agents['rev~reviewer'].position).toMatchObject(agents['rev~reviewer'].maw.workSeat)
    expect(Math.hypot(approach.agents['dev~executor'].position.x - approach.agents['rev~reviewer'].position.x,
      approach.agents['dev~executor'].position.y - approach.agents['rev~reviewer'].position.y)).toBeGreaterThanOrEqual(32)
    expect(approach.agents['dev~executor'].facing).not.toBe(approach.agents['rev~reviewer'].facing)
    for (const t of [1, plan.handoff.talk_start_ms, plan.handoff.talk_end_ms, plan.duration_ms]) {
      for (const id of Object.keys(agents)) {
        const before = sample(Math.max(0, t - 1)).agents[id].position, after = sample(t).agents[id].position
        expect(Math.hypot(before.x - after.x, before.y - after.y)).toBeLessThan(1)
      }
    }
    expect(sample(plan.duration_ms).agents['dev~executor'].position).toMatchObject(agents['dev~executor'].maw.workSeat)
    const entry = plan.entries['dev~executor']
    const [arrival, approachWalk] = entry.segments
    expect(arrival.path.at(-1)).toEqual(agents['dev~executor'].maw.workSeat)
    expect(approachWalk.start_ms).toBeGreaterThanOrEqual(Math.max(
      ...Object.values(plan.entries).map((walk) => walk.segments[0].end_ms),
    ))
    expect(arrival.end_ms - arrival.start_ms).toBeCloseTo(arrival.distance / 60 * 1000, -1)
  })

  it('samples one causal plan for normal playback, reverse seeks and repeat compilation', () => {
    const early = step('work')
    early.snapshot.members = [early.snapshot.members[0]]
    const records = [early, handoffStep(), handoffStep('review-result')]
    records[2].id = 'review-failed'
    const timeline = prepareHistoryTimeline(records, agents)
    expect(prepareHistoryTimeline(records, agents)).toEqual(timeline)
    expect(timeline.plans[0].entries['rev~reviewer']).toBeUndefined()
    const plan = timeline.plans[1], t = plan.handoff.talk_start_ms + 1500
    const target = sampleHistoryPresentation(plan, progress(t))
    const prior = Object.fromEntries(Object.entries(agents).map(([id, a]) => [id, a.position]))
    const seek = buildHistoryPresentation(records[1], agents, prior, { reason: 'seek', index: 1,
      position_ms: timeline.starts[1] + t, step_start_ms: timeline.starts[1], step_duration_ms: plan.duration_ms, plan })
    expect(sampleHistoryPresentation(seek, progress(t, { locating: true, transition_elapsed_ms: 0 })).agents['dev~executor'].position).toMatchObject(prior['dev~executor'])
    const located = sampleHistoryPresentation(seek, progress(t, { locating: true, transition_elapsed_ms: 500 }))
    expect(located.agents['dev~executor'].position.x).toBeCloseTo(target.agents['dev~executor'].position.x)
    expect(located.agents['dev~executor'].position.y).toBeCloseTo(target.agents['dev~executor'].position.y)
    expect(sampleHistoryPresentation(seek, progress(t))).toEqual(target)
    const restart = buildHistoryPresentation(early, agents, prior, { reason: 'restart', index: 0, position_ms: 0,
      step_start_ms: 0, plan: timeline.plans[0] })
    expect(sampleHistoryPresentation(restart, progress(0))).toEqual(sampleHistoryPresentation(timeline.plans[0], progress(0)))
    const failed = sampleHistoryPresentation(timeline.plans[2], progress(timeline.plans[2].duration_ms))
    expect(failed.agents['rev~reviewer']).toMatchObject({ behavior: 'scratch-head', expression: 'confused' })
  })

  it('includes terminal return home in the last recorded step and seeks along that same route', () => {
    const office = structuredClone(agents)
    office['dev~executor'].maw.restSeat = { x: 650, y: 300 }
    office['rev~reviewer'].maw.restSeat = { x: 695, y: 300 }
    const record = step('work')
    const finalSnapshot = { terminal: 'completed', members: [
      { id: 'dev', status: 'done' }, { id: 'rev', status: 'idle' },
    ] }
    const timeline = prepareHistoryTimeline([record], office, finalSnapshot)
    const plan = timeline.plans[0]
    expect(plan.terminal_start_ms).toBeGreaterThan(0)
    expect(plan.duration_ms).toBeGreaterThan(plan.terminal_start_ms)
    expect(plan.duration_ms).toBeLessThanOrEqual(60_000)

    const terminalStep = { ...record, snapshot: finalSnapshot,
      cue: { actor_member_id: null, activity: 'terminal', task: null, related_member_ids: [] } }
    const visible = { 'dev~executor': { x: 490, y: 300 }, 'rev~reviewer': { x: 520, y: 300 } }
    const seek = buildHistoryPresentation(terminalStep, office, visible, { reason: 'seek', index: 0,
      position_ms: timeline.duration_ms, step_start_ms: 0, step_duration_ms: plan.duration_ms, plan })
    const sample = (transition_elapsed_ms, locating = true) => sampleHistoryPresentation(seek,
      progress(plan.duration_ms, { locating, transition_elapsed_ms }))
    expect(sample(0).agents['dev~executor']).toMatchObject({ position: visible['dev~executor'], isMoving: true })
    const arrived = sample(500)
    expect(arrived.agents['dev~executor'].position).toMatchObject(office['dev~executor'].maw.restSeat)
    expect(arrived.agents['dev~executor'].behavior).toBe('idle')
    expect(arrived.agents['dev~executor'].isMoving).toBe(false)
    expect(sample(500, false).agents['dev~executor'].position).toEqual(arrived.agents['dev~executor'].position)
  })

  it('degrades terminal return routes that exceed the per-step budget', () => {
    const office = structuredClone(agents)
    office['dev~executor'].position = { x: 340, y: 364 }
    office['dev~executor'].maw.workSeat = { x: 340, y: 364 }
    office['dev~executor'].maw.restSeat = { x: 10_000, y: 10_000 }
    const finalSnapshot = { terminal: 'completed', members: [{ id: 'dev', status: 'done' }] }

    const timeline = prepareHistoryTimeline([step('work')], office, finalSnapshot)
    const plan = timeline.plans[0]

    expect(timeline.warnings).toContain('history-animation-incomplete')
    expect(timeline.duration_ms).toBe(4000)
    expect(plan.duration_ms).toBe(4000)
    expect(plan.terminal_start_ms).toBeUndefined()
    expect(plan.finalSnapshot).toBeUndefined()
    expect(plan.stage).toBe('记录回顾 · 动画时轴不完整')
    expect(plan.entries['dev~executor'].segments).toHaveLength(1)
  })

  it('rejects a timeline that exceeds the validated input limit', () => {
    const records = Array.from({ length: 201 }, (_, index) => {
      const record = step(index % 2 === 0 ? 'result' : 'work')
      record.id = `event-${index}`
      return record
    })

    expect(() => prepareHistoryTimeline(records, agents)).toThrowError('history-timeline-invalid')
  })

  it('accepts the validated maximum of 200 timeline steps within the duration bound', () => {
    const records = Array.from({ length: 200 }, (_, index) => {
      const record = step(index % 2 === 0 ? 'result' : 'work')
      record.id = `near-limit-${index}`
      return record
    })

    const timeline = prepareHistoryTimeline(records, agents)

    expect(timeline.plans).toHaveLength(200)
    expect(timeline.duration_ms).toBeLessThanOrEqual(12_000_000)
    expect(timeline.starts.at(-1) + timeline.plans.at(-1).duration_ms).toBe(timeline.duration_ms)
    expect(timeline.plans.every((plan) => plan.duration_ms >= 4000 && plan.duration_ms <= 60_000)).toBe(true)
    for (let index = 1; index < timeline.plans.length; index += 1) {
      const previous = timeline.plans[index - 1], next = timeline.plans[index]
      for (const id of Object.keys(previous.entries)) {
        const end = sampleHistoryPresentation(previous, progress(previous.duration_ms)).agents[id].position
        const start = sampleHistoryPresentation(next, progress(0)).agents[id].position
        expect(start.x).toBeCloseTo(end.x, 10)
        expect(start.y).toBeCloseTo(end.y, 10)
      }
    }
  })

  it('keeps a 200-step timeline continuous when its final terminal return must degrade', () => {
    const office = structuredClone(agents)
    office['dev~executor'].position = { ...office['dev~executor'].maw.workSeat }
    office['dev~executor'].maw.restSeat = { x: 10_000, y: 10_000 }
    const records = Array.from({ length: 200 }, (_, index) => ({ ...step('work'), id: `terminal-limit-${index}` }))
    const finalSnapshot = { terminal: 'completed', members: [{ id: 'dev', status: 'done' }] }

    const timeline = prepareHistoryTimeline(records, office, finalSnapshot)
    const previous = timeline.plans.at(-2), last = timeline.plans.at(-1)

    expect(timeline.warnings).toContain('history-animation-incomplete')
    expect(timeline.duration_ms).toBe(timeline.plans[0].duration_ms + 199 * 4000)
    expect(timeline.plans[0].duration_ms).toBeGreaterThan(4000)
    expect(timeline.plans.slice(0, -1).every((plan) => plan.stage === '执行记录')).toBe(true)
    expect(last).toMatchObject({ duration_ms: 4000, stage: '记录回顾 · 动画时轴不完整', cue: null, handoff: null })
    expect(last.terminal_start_ms).toBeUndefined()
    expect(last.finalSnapshot).toBeUndefined()
    const end = sampleHistoryPresentation(previous, progress(previous.duration_ms)).agents['dev~executor'].position
    expect(sampleHistoryPresentation(last, progress(0)).agents['dev~executor'].position).toEqual(end)
    expect(sampleHistoryPresentation(last, progress(4000)).agents['dev~executor'].position).toEqual(end)
  })

  it('rejects corrupt, cross-task, future or unavailable handoffs and degrades over-budget paths honestly', () => {
    for (const mutate of [
      (r) => { r.cue.handoff.recipient_member_id = 'missing' },
      (r) => { r.cue.handoff.source_task = '../task.json' },
      (r) => { r.cue.handoff.id = 'unsafe/id' },
      (r) => { r.cue.handoff.target_task = 'reviewer-2/task-002.json' },
      (r) => { r.snapshot.members[1].current_task.ref_task = 'executor-2/task-001.json' },
      (r) => { r.snapshot.members.pop() },
      (r) => { r.snapshot.handoff_state = 'unavailable' },
    ]) {
      const record = handoffStep(); mutate(record)
      const timeline = prepareHistoryTimeline([record], agents)
      expect(timeline.plans[0].handoff).toBeNull()
    }
    const longHandoff = structuredClone(agents)
    longHandoff['dev~executor'].maw.workSeat = { x: 10_000, y: 10_000 }
    const limited = prepareHistoryTimeline([handoffStep()], longHandoff)
    expect(limited.warnings).toContain('history-animation-incomplete')
    expect(limited.plans[0].handoff).toBeNull()
    expect(limited.plans[0].duration_ms).toBeGreaterThan(HISTORY_MAX_STEP_MS)
    expect(limited.plans[0].duration_ms).toBeLessThanOrEqual(HISTORY_MAX_OPENING_MS)
    expect(limited.plans[0].entries['dev~executor'].segments[0].path.at(-1)).toEqual(longHandoff['dev~executor'].maw.workSeat)
    const distant = structuredClone(agents)
    distant['dev~executor'].position = { x: 30_000, y: 30_000 }
    const openingLimit = prepareHistoryTimeline([handoffStep()], distant)
    expect(openingLimit.warnings).toContain('history-animation-incomplete')
    expect(openingLimit.plans[0].handoff).toBeNull()
    expect(openingLimit.plans[0].duration_ms).toBe(4000)
    const stationary = structuredClone(agents)
    for (const agent of Object.values(stationary)) agent.position = { ...agent.maw.workSeat }
    expect(prepareHistoryTimeline([step(), step()], stationary).duration_ms).toBe(8000)
  })
})

describe('Continuous display positions', () => {
  it('samples all four gait phases from each recorded opening departure', () => {
    const { plans: [opening] } = prepareHistoryTimeline([step()], agents)
    const id = 'dev~executor'
    const start = opening.entries[id].segments[0].start_ms
    const frames = Array.from({ length: 5 }, (_, index) => {
      const sample = sampleHistoryPresentation(opening, progress(start + index * WALK_FRAME_INTERVAL)).agents[id]
      expect(sample.isMoving).toBe(true)
      return sample.walkFrame
    })
    expect(frames).toEqual([0, 1, 2, 3, 0])
  })

  it('resolves vertical gait facing from the preceding horizontal route without render history', () => {
    const from = { x: 300, y: 300 }
    const plan = { compiled: true, duration_ms: 4000, entries: {
      'dev~executor': { from, gesture: { behavior: 'idle' }, segments: [
        { path: [from, { x: 240, y: 300 }], start_ms: 0, end_ms: 1000, distance: 60 },
        { path: [{ x: 240, y: 300 }, { x: 240, y: 240 }], start_ms: 1000, end_ms: 2000, distance: 60 },
      ] },
    } }
    const sample = (time) => sampleHistoryPresentation(plan, progress(time)).agents['dev~executor']
    const sought = sample(1500)
    expect(sought).toMatchObject({ position: { x: 240, y: 270 }, isMoving: true, facing: 'up', sideFacing: 'left' })
    expect(sample(500)).toMatchObject({ facing: 'left', sideFacing: 'left' })
    expect(sample(1500)).toEqual(sought)
  })

  it('rebuilds identical cross-room plans without borrowing live random jitter', () => {
    const from = { 'dev~executor': { x: 700, y: 300 }, 'rev~reviewer': { x: 710, y: 350 } }
    const record = step('publication')
    expect(buildHistoryPresentation(record, agents, from, context())).toEqual(buildHistoryPresentation(record, agents, from, context()))
    expect(buildHistoryPresentation(record, agents, from, context('seek', 2000)))
      .toEqual(buildHistoryPresentation(record, agents, from, context('seek', 2000)))
  })

  it('keeps the two-argument live journey API and its door/floor geometry compatible', () => {
    const from = { x: 700, y: 300 }, to = { x: 340, y: 364 }
    const live = calculateJourney(from, to)
    let calls = 0
    const stable = calculateJourney(from, to, { random: () => { calls += 1; return 0.5 } })
    expect(calls).toBeGreaterThan(0)
    expect(live.doorIds).toEqual(stable.doorIds)
    expect(live.doorClear).toEqual(stable.doorClear)
    expect(live.waypoints.at(-1)).toEqual(to)
    expect(stable.waypoints.at(-1)).toEqual(to)
    for (const p of [...live.waypoints, ...stable.waypoints]) {
      expect(isOnFloor(p.x, p.y)).toBe(true)
      expect(isOnObstacle(p.x, p.y)).toBe(false)
    }
  })

  it('starts exactly at the prior visible point, moves continuously and reaches its seat', () => {
    const from = { 'dev~executor': { x: 700, y: 300 }, 'rev~reviewer': { x: 710, y: 350 } }
    const plan = buildHistoryPresentation(step(), agents, from, context())
    const sample = (t) => sampleHistoryPresentation(plan, progress(t)).agents['dev~executor'].position
    expect(sample(0)).toMatchObject(from['dev~executor'])
    expect(sample(600)).not.toMatchObject(from['dev~executor'])
    expect(sample(1200)).toMatchObject(agents['dev~executor'].maw.workSeat)
    expect(Math.hypot(sample(601).x - sample(600).x, sample(601).y - sample(600).y)).toBeLessThan(2)
    expect(sampleHistoryPresentation(plan, progress(600))).toEqual(sampleHistoryPresentation(plan, progress(600)))
  })

  it('seeks from the current visible position and converges without a boundary jump', () => {
    const from = { 'dev~executor': { x: 650, y: 300 } }
    const plan = buildHistoryPresentation(step('delivery'), agents, from, context('seek', 2000))
    const sample = (t, locating = true) => sampleHistoryPresentation(plan, progress(2000, { locating, transition_elapsed_ms: t })).agents['dev~executor'].position
    expect(sample(0)).toMatchObject(from['dev~executor'])
    expect(sample(250)).not.toMatchObject(from['dev~executor'])
    expect(sample(500).x).toBeCloseTo(sample(500, false).x, 8)
    expect(sample(500).y).toBeCloseTo(sample(500, false).y, 8)
    const before = sample(499), after = sample(500, false)
    expect(Math.hypot(before.x - after.x, before.y - after.y)).toBeLessThan(1)
  })

  it('holds last visible coordinates at natural end instead of snapping into rebuilt final seats', () => {
    const final = step('work')
    final.snapshot.terminal = 'completed'
    final.cue = { actor_member_id: null, activity: 'terminal', task: null, related_member_ids: [] }
    const from = { 'dev~executor': { x: 333.3, y: 322.2 } }
    const plan = buildHistoryPresentation(final, agents, from, context('end', 4000))
    const scene = sampleHistoryPresentation(plan, progress(4000))
    expect(scene.agents['dev~executor'].position).toMatchObject(from['dev~executor'])
    expect(scene.agents['dev~executor'].behavior).toBe('idle')
  })
})
