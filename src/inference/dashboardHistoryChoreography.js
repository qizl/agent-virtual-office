// Recorded facts and illustrative motion stay separate. This module has no clock,
// store writes, live queues or inferred activity; its caller owns elapsed display time.
import { calculateJourney, calcFacing } from '../systems/movementSystem.js'
import { clampToVisible, atwLaunchDelays, ATW_ROLE_WORK_BEHAVIOR } from '../systems/atwChoreography.js'
import { handoffApproachPoint, roleHandoffMeetingPoints } from '../systems/atwHandoff.js'
import { DOOR_RETRY_MS, WALK_FRAME_INTERVAL, WALK_SPEED } from '../systems/constants.js'
import { makeMulberry32 } from '../systems/rng.js'
import { normalizeDashboardSnapshot, recordedTimeMicros, validateAtwHandoff, validateRoleHandoff } from './dashboardSnapshot.js'

export const HISTORY_ACTIVITIES = ['ready', 'publication', 'work', 'delivery', 'result', 'rework', 'coordination', 'terminal']
const TASK_TYPES = ['dev', 'plan-review', 'review', 'aggregate-review']
const TASK_REF = /^(decision-maker|executor|reviewer)-[0-9]+\/task-([0-9]{3,})\.json$/
const LABELS = { ready: '就绪确认', publication: '任务派发', work: '执行记录', delivery: '交付记录',
  result: '结果记录', rework: '返修派发', coordination: '流程协调', terminal: '终局记录' }
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const integer = (v) => Number.isSafeInteger(v) && v >= 1
const point = (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)
const clamp = (n) => Math.max(0, Math.min(1, n))
const ease = (n) => { const t = clamp(n); return t * t * (3 - 2 * t) }
const fixedRouteRandom = () => 0.5
export const HISTORY_MAX_STEP_MS = 60_000
// All 50 supported roles may share the same meeting-room doorway.
export const HISTORY_MAX_OPENING_MS = 240_000
export const HISTORY_MAX_TOTAL_MS = 12_000_000
export const HISTORY_MAX_STEPS = 200
const HANDOFF_TALK_MS = 3000

/** Malformed or older cues are neutral, never guessed from prose or snapshot deltas. */
export function historyCue(step) {
  const cue = step?.cue
  if (!object(cue) || Object.keys(cue).some((key) => !['actor_member_id', 'activity', 'task', 'related_member_ids', 'handoff'].includes(key))
    || !HISTORY_ACTIVITIES.includes(cue.activity) || !Array.isArray(cue.related_member_ids)
    || cue.related_member_ids.length > 1) return null
  const ids = new Set(step.snapshot?.members?.map((m) => m.id) || [])
  if (cue.actor_member_id !== null && !ids.has(cue.actor_member_id)) return null
  if (cue.related_member_ids.some((id) => !ids.has(id) || id === cue.actor_member_id)) return null
  const task = cue.task
  if (task !== null && (!object(task)
    || Object.keys(task).some((key) => !['seq', 'round', 'type', 'source_ref', 'ref_task'].includes(key))
    || !integer(task.seq) || !integer(task.round) || !TASK_TYPES.includes(task.type)
    || typeof task.source_ref !== 'string' || task.source_ref.length > 128 || !TASK_REF.test(task.source_ref)
    || Number(task.source_ref.match(TASK_REF)[2]) !== task.seq
    || (task.ref_task !== null && (typeof task.ref_task !== 'string' || task.ref_task.length > 128 || !TASK_REF.test(task.ref_task))))) return null
  const actor = step.snapshot?.members?.find((member) => member.id === cue.actor_member_id)
  if (task && (!actor || task.source_ref.match(TASK_REF)[1] !== actor.role)) return null
  if (['publication', 'work', 'delivery', 'result', 'rework'].includes(cue.activity)) {
    if (!actor || !task || actor.task_kind !== task.type || actor.round !== task.round) return null
    if (cue.activity === 'work' && actor.status !== 'working') return null
    if (cue.activity === 'delivery' && actor.status !== 'awaiting-approval') return null
    if (['publication', 'rework'].includes(cue.activity) && actor.status !== 'planning') return null
    if (cue.activity === 'result' && (!['pass', 'fail'].includes(actor.verdict)
      || actor.status !== (task.type === 'dev' && actor.verdict === 'fail' ? 'blocked' : 'done'))) return null
    if (cue.activity === 'rework' && (task.type !== 'dev' || task.round < 2 || !task.ref_task)) return null
  }
  if (cue.related_member_ids.length) {
    const related = step.snapshot?.members?.find((member) => member.id === cue.related_member_ids[0])
    if (!cue.handoff && (!task?.ref_task || task.ref_task.match(TASK_REF)[1] !== related?.role)) return null
  }
  if (cue.activity === 'ready' && (!actor || actor.status !== 'idle')) return null
  if (cue.activity === 'terminal' && !step.snapshot?.terminal) return null
  if (cue.handoff !== undefined) {
    const handoff = cue.handoff
    if (!validateAtwHandoff(handoff, step.snapshot?.members || [])) return null
    if ((handoff.kind === 'submission'
      && !((actor?.id === handoff.sender_member_id && cue.activity === 'delivery' && task?.source_ref === handoff.source_task)
        || (actor?.id === handoff.recipient_member_id && cue.activity === 'publication' && task?.source_ref === handoff.target_task)))
      || (handoff.kind === 'review-result' && (actor?.id !== handoff.sender_member_id || cue.activity !== 'result'
        || task?.source_ref !== handoff.source_task))
      || cue.related_member_ids.some((id) => id !== (actor.id === handoff.sender_member_id ? handoff.recipient_member_id : handoff.sender_member_id))) return null
    if (step.snapshot?.handoff_state === 'unavailable') return null
  }
  return cue
}

export function historyStage(step) {
  const cue = historyCue(step)
  if (!cue) return '记录回顾 · 未提供可校验动作'
  if (cue.activity === 'work' && cue.task?.type !== 'dev') return '评审记录'
  if (cue.activity === 'result' && cue.task?.type !== 'dev') return '评审结果'
  return LABELS[cue.activity]
}

function historyRoleHandoff(step, cue, seen) {
  const event = step.role_handoff
  if (!validateRoleHandoff(event, step.snapshot?.members || [])) return null
  const consumed = event.consumed_at !== undefined
  const actor = consumed ? event.recipient_member_id : event.sender_member_id
  if (step.kind !== (consumed ? 'result-consumed' : 'task-result')
    || cue?.actor_member_id !== actor || cue.activity !== 'coordination'
    || !Array.isArray(step.source_refs)
    || !step.source_refs.includes(`duties/${event.duty_id}.json`)
    || !step.source_refs.includes(`results/${event.result_id}.json`)
    || recordedTimeMicros(step.recorded_at) !== recordedTimeMicros(event.consumed_at ?? event.submitted_at)) return null
  const previous = seen.get(event.result_id)
  if (previous && (!consumed || previous.consumed_at !== undefined
    || previous.duty_id !== event.duty_id || recordedTimeMicros(previous.submitted_at) !== recordedTimeMicros(event.submitted_at)
    || previous.sender_member_id !== event.sender_member_id
    || previous.recipient_member_id !== event.recipient_member_id)) return null
  // A clipped history can retain the receipt even when its submit milestone is absent.
  seen.set(event.result_id, event)
  return event
}

function gesture(cue, agent) {
  if (!cue) return { behavior: 'idle', expression: 'normal' }
  const verdict = agent.atw?.verdict
  switch (cue.activity) {
    case 'ready': return { behavior: 'thumbs-up', expression: 'happy' }
    case 'publication': return { behavior: 'reading-screen', expression: 'normal' }
    case 'work': return { behavior: ATW_ROLE_WORK_BEHAVIOR[agent.atw?.role] || 'typing', expression: 'focused' }
    case 'delivery': return { behavior: 'pass-document', expression: 'normal' }
    case 'result': return { behavior: verdict === 'fail' ? 'scratch-head' : 'thumbs-up', expression: verdict === 'fail' ? 'confused' : 'happy' }
    case 'rework': return { behavior: 'writing-notes', expression: 'normal' }
    case 'coordination': return { behavior: 'gantt-chart', expression: 'normal' }
    default: return { behavior: 'idle', expression: 'normal' }
  }
}

function route(from, target) {
  if (Math.hypot(from.x - target.x, from.y - target.y) < 0.01) return [from, target]
  return [from, ...calculateJourney(from, target, { random: fixedRouteRandom }).waypoints, target]
}

export function sampleHistoryRoute(points, ratio) {
  return sampleRoutePose(points, ratio).position
}

function sampleRoutePose(points, ratio, sideFacing = 'right') {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i].x, p.y - points[i].y))
  const total = lengths.reduce((a, b) => a + b, 0)
  let distance = clamp(ratio) * total
  for (let i = 0; i < lengths.length; i += 1) {
    const length = lengths[i]
    const a = points[i], b = points[i + 1]
    const facing = calcFacing(a.x, a.y, b.x, b.y)
    if (facing === 'left' || facing === 'right') sideFacing = facing
    if (i === lengths.length - 1 || (ratio < 1 && distance <= length)) {
      if (ratio >= 1) return { position: { ...b, facing }, sideFacing }
      const t = length ? distance / length : 1
      return { position: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, facing }, sideFacing }
    }
    distance -= length
  }
  return { position: { ...points.at(-1), facing: 'down' }, sideFacing }
}

function actionPosition(base, cue, elapsed, active) {
  if (!active || !cue || !['delivery', 'publication', 'rework'].includes(cue.activity)) return base
  // A short illustrative approach-and-return beat; it is not a physical event fact.
  const beat = Math.sin(clamp((elapsed - 1200) / 2400) * Math.PI)
  return clampToVisible({ x: base.x + beat * (cue.activity === 'delivery' ? 18 : -10), y: base.y + beat * 8 })
}

function routeLength(path) {
  return path.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - path[i].x, p.y - path[i].y), 0)
}

const travelMs = (distance) => Math.ceil(distance / WALK_SPEED * 1000)

function segment(from, to, start_ms = 0, duration_ms = null, path = route(from, to)) {
  const distance = routeLength(path)
  return { path, distance, start_ms, end_ms: start_ms + (duration_ms ?? travelMs(distance)),
    ease: duration_ms !== null }
}

// Compile the same departure slots and whole-route door claims as live entry.
// Replay owns display time, so a restart or seek samples these fixed journeys.
function scheduleOpening(entries, stepId) {
  const roster = Object.keys(entries).sort()
  const seed = [...[stepId, ...roster].join('|')].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0)
  const random = makeMulberry32(seed)
  const departures = atwLaunchDelays(roster.length, random)
  const order = roster.map((id, index) => [id, departures[index]]).sort((a, b) => a[1] - b[1])
  const doorAvailable = new Map()
  for (const [id, departure] of order) {
    const entry = entries[id]
    const journey = calculateJourney(entry.from, entry.base, { random })
    const path = [entry.from, ...journey.waypoints, entry.base]
    const available = Math.max(departure, ...journey.doorIds.map((door) => doorAvailable.get(door) ?? 0))
    const start = departure + Math.ceil((available - departure) / DOOR_RETRY_MS) * DOOR_RETRY_MS
    const walk = segment(entry.from, entry.base, start, null, path)
    entry.segments = [walk]
    entry.openingUntilMs = walk.end_ms
    for (const { doorId, at } of journey.doorClear ?? []) {
      doorAvailable.set(doorId, start + travelMs(routeLength(path.slice(0, at + 2))))
    }
  }
}

function plannedEntryPosition(entry, elapsed) {
  let position = { ...entry.from, facing: 'down' }
  let sideFacing = entry.sideFacing || 'right'
  let moving = false
  for (const leg of entry.segments) {
    if (elapsed < leg.start_ms) break
    const ratio = leg.end_ms === leg.start_ms ? 1 : clamp((elapsed - leg.start_ms) / (leg.end_ms - leg.start_ms))
    const sample = sampleRoutePose(leg.path, leg.ease ? ease(ratio) : ratio, sideFacing)
    position = sample.position
    sideFacing = sample.sideFacing
    moving = elapsed < leg.end_ms && leg.distance > 1
    if (elapsed < leg.end_ms) break
  }
  return { position, moving, sideFacing }
}

function degradeHistoryPlan(plan, warnings) {
  warnings.add('history-animation-incomplete')
  plan.duration_ms = 4000
  plan.cue = null
  plan.handoff = null
  delete plan.terminal_start_ms
  delete plan.finalSnapshot
  plan.stage = '记录回顾 · 动画时轴不完整'
  for (const entry of Object.values(plan.entries)) {
    entry.active = false
    entry.related = false
    entry.gesture = { behavior: 'idle', expression: 'normal' }
    entry.base = { ...entry.from }
    delete entry.terminalBase
    delete entry.openingUntilMs
    delete entry.withoutHandoff
    entry.segments = [segment(entry.from, entry.from, 0, 4000)]
  }
}

/** Compile once from the default roster; playback and seeking sample this same plan. */
export function prepareHistoryTimeline(steps, agents, finalSnapshot = null, page = null) {
  if (!Array.isArray(steps) || steps.length > HISTORY_MAX_STEPS) throw new Error('history-timeline-invalid')
  const positions = {}
  const sideFacings = {}
  const plans = [], starts = [], warnings = new Set()
  const seenRoleHandoffs = new Map(page?.handoffs.map((event) => [event.result_id, event]))
  const hasRecordedDuties = Boolean(page) || steps.some((step) => Array.isArray(step.snapshot?.members)
    && normalizeDashboardSnapshot(step.snapshot).members.some((member) => member.role === 'manager' && member.duty_facts))
  const arrived = new Set(page?.arrived)
  for (const [id, agent] of Object.entries(agents)) {
    if (arrived.has(agent.atw?.key) && point(agent.atw?.workSeat)) positions[id] = { ...agent.atw.workSeat }
  }
  let duration_ms = 0
  let workflowStarted = false
  for (const [index, step] of steps.entries()) {
    const cue = historyCue(step)
    const roleHandoff = historyRoleHandoff(step, cue, seenRoleHandoffs)
    if (step.role_handoff !== undefined && !roleHandoff) warnings.add('history-animation-incomplete')
    const approachEvent = roleHandoff
      ? (roleHandoff.consumed_at === undefined ? roleHandoff : null)
      : cue?.handoff
    const entries = {}
    const frame = Array.isArray(step.snapshot?.members) ? normalizeDashboardSnapshot(step.snapshot) : null
    const members = new Map((frame?.members || []).map((member) => [member.id, member]))
    const activeMembers = [...members.values()].filter((member) =>
      ['planning', 'working', 'awaiting-approval', 'blocked', 'done'].includes(member.status)).map((member) => member.id)
    if (roleHandoff) activeMembers.push(roleHandoff.sender_member_id, roleHandoff.recipient_member_id)
    const firstArrivals = new Set(!step.snapshot?.terminal ? activeMembers.filter((id) => !arrived.has(id)) : [])
    for (const id of firstArrivals) arrived.add(id)
    const hasTaskActivity = ['publication', 'work', 'delivery', 'result', 'rework'].includes(cue?.activity)
    const opensWorkflow = hasRecordedDuties ? firstArrivals.size > 0
      : !workflowStarted && !step.snapshot?.terminal && (hasTaskActivity || activeMembers.length > 0)
    workflowStarted ||= opensWorkflow
    const actor = roleHandoff
      ? (roleHandoff.consumed_at === undefined ? roleHandoff.sender_member_id : roleHandoff.recipient_member_id)
      : cue?.actor_member_id
    for (const [id, agent] of Object.entries(agents)) {
      const member = members.get(agent.atw?.key)
      if (!agent.atwMember || !member) continue
      const from = point(positions[id]) ? positions[id] : agent.position
      const hasArrived = hasRecordedDuties ? arrived.has(member.id) : workflowStarted
      const base = hasArrived && !step.snapshot?.terminal
        ? (agent.atw?.workSeat || agent.position) : (agent.atw?.restSeat || agent.position)
      const active = actor === member.id
      const working = member.duty_facts?.items.some((fact) => fact.phase === 'entered')
      const motionCue = working && (!active || cue?.activity === 'coordination') ? { activity: 'work' }
        : active ? cue : null
      entries[id] = { from: { ...from }, base: { ...base }, active, sideFacing: sideFacings[id] || 'right',
        related: roleHandoff ? !active && [roleHandoff.sender_member_id, roleHandoff.recipient_member_id].includes(member.id)
          : cue?.related_member_ids.includes(member.id) || false,
        gesture: gesture(motionCue, { ...agent, atw: { ...agent.atw, verdict: member.verdict } }),
        segments: [segment(from, base)] }
    }
    if (opensWorkflow) {
      const openingEntries = hasRecordedDuties
        ? Object.fromEntries(Object.entries(entries).filter(([id]) => firstArrivals.has(agents[id].atw.key)))
        : entries
      scheduleOpening(openingEntries, step.id)
    }
    const remaining = page ? Infinity : HISTORY_MAX_TOTAL_MS - duration_ms - (steps.length - index - 1) * 4000
    const maxStepMs = Math.min(remaining, opensWorkflow ? HISTORY_MAX_OPENING_MS : HISTORY_MAX_STEP_MS)
    const stage = roleHandoff
      ? (roleHandoff.consumed_at === undefined ? '结果已递交 · 待消费' : '管理员已接收')
      : historyStage(step)
    const plan = { step_id: step.id, stage, cue, entries, compiled: true, opening: opensWorkflow,
      ...(roleHandoff && { role_handoff: roleHandoff }),
      duration_ms: Math.max(4000, ...Object.values(entries).map((entry) => entry.segments[0].end_ms)), handoff: null }
    if (step.cue?.handoff && !cue) warnings.add('history-animation-incomplete')
    if (approachEvent) {
      const sender = Object.keys(entries).find((id) => agents[id].atw.key === approachEvent.sender_member_id)
      const recipient = Object.keys(entries).find((id) => agents[id].atw.key === approachEvent.recipient_member_id)
      const receiverSeat = agents[recipient]?.atw?.workSeat
      const points = roleHandoff ? roleHandoffMeetingPoints(receiverSeat)
        : { sender: handoffApproachPoint(receiverSeat), recipient: receiverSeat }
      const approach = points?.sender
      if (sender && recipient && point(approach)) {
        const openingEnd = opensWorkflow ? plan.duration_ms : 0
        const senderOut = segment(opensWorkflow ? entries[sender].base : entries[sender].from, approach, openingEnd)
        const recipientOut = segment(opensWorkflow ? entries[recipient].base : entries[recipient].from, points.recipient, openingEnd)
        const talk_start_ms = Math.max(senderOut.end_ms, recipientOut.end_ms)
        const talk_end_ms = talk_start_ms + HANDOFF_TALK_MS
        const senderBack = segment(approach, entries[sender].base, talk_end_ms)
        const recipientBack = segment(points.recipient, entries[recipient].base, talk_end_ms)
        const plannedDuration = Math.max(4000, senderBack.end_ms, recipientBack.end_ms,
          ...Object.entries(entries).filter(([id]) => id !== sender && id !== recipient).map(([, entry]) => entry.segments[0].end_ms))
        if (Number.isSafeInteger(plannedDuration) && plannedDuration <= maxStepMs
          && plannedDuration - openingEnd <= HISTORY_MAX_STEP_MS) {
          if (roleHandoff) {
            entries[sender].withoutHandoff = entries[sender].segments
            entries[recipient].withoutHandoff = entries[recipient].segments
          }
          entries[sender].segments = [...(opensWorkflow ? entries[sender].segments : []), senderOut, senderBack]
          entries[recipient].segments = [...(opensWorkflow ? entries[recipient].segments : []), recipientOut, recipientBack]
          plan.duration_ms = plannedDuration
          plan.handoff = { sender, recipient, talk_start_ms, talk_end_ms }
        } else warnings.add('history-animation-incomplete')
      } else warnings.add('history-animation-incomplete')
      if (!plan.handoff && !roleHandoff) {
        // A route that cannot be represented within the budget stays neutral.
        // No truncated path or accelerated conversation implies a false handoff.
        plan.stage = '记录回顾 · 交接动画不可用'
        plan.cue = null
        if (!opensWorkflow) plan.duration_ms = 4000
        for (const entry of Object.values(entries)) {
          entry.active = false; entry.related = false
          entry.gesture = { behavior: 'idle', expression: 'normal' }
          if (!opensWorkflow) {
            entry.base = { ...entry.from }
            entry.segments = [segment(entry.from, entry.from, 0, 4000)]
          }
        }
      }
    }
    if (plan.duration_ms > maxStepMs) {
      degradeHistoryPlan(plan, warnings)
    }
    if (step === steps.at(-1) && finalSnapshot?.terminal) {
      const terminal_start_ms = plan.duration_ms
      let terminal_end_ms = terminal_start_ms
      const finalMembers = new Map((finalSnapshot.members || []).map((member) => [member.id, member]))
      for (const [id, entry] of Object.entries(entries)) {
        if (!finalMembers.has(agents[id].atw.key)) continue
        const target = agents[id].atw?.restSeat || agents[id].position
        const lastTarget = entry.segments.at(-1)?.path.at(-1) || entry.base
        const returnHome = segment(lastTarget, target, terminal_start_ms)
        entry.segments.push(returnHome)
        if (entry.withoutHandoff) {
          entry.withoutHandoff = [...entry.withoutHandoff, segment(entry.base, target, terminal_start_ms)]
        }
        terminal_end_ms = Math.max(terminal_end_ms, returnHome.end_ms)
        entry.terminalBase = { ...target }
      }
      plan.terminal_start_ms = terminal_start_ms
      plan.duration_ms = terminal_end_ms
      plan.finalSnapshot = finalSnapshot
    }
    if (plan.duration_ms > maxStepMs
      || (plan.terminal_start_ms !== undefined && plan.duration_ms - plan.terminal_start_ms > HISTORY_MAX_STEP_MS)) {
      degradeHistoryPlan(plan, warnings)
    }
    starts.push(duration_ms)
    duration_ms += plan.duration_ms
    plans.push(plan)
    for (const [id, entry] of Object.entries(entries)) {
      positions[id] = { ...(entry.terminalBase || entry.base) }
      sideFacings[id] = plannedEntryPosition(entry, plan.duration_ms).sideFacing
    }
  }
  return { plans, starts, duration_ms, warnings: [...warnings] }
}

function sampleCompiledPresentation(plan, progress, reducedMotion) {
  const elapsed = Math.max(0, Math.min(plan.duration_ms, progress.step_elapsed_ms || 0))
  const agents = {}
  const returningToTerminal = Number.isFinite(plan.terminal_start_ms) && elapsed >= plan.terminal_start_ms
  const talking = !plan.terminal && !returningToTerminal && plan.handoff && !(reducedMotion && plan.role_handoff)
    && elapsed >= plan.handoff.talk_start_ms && elapsed < plan.handoff.talk_end_ms
  for (const [id, entry] of Object.entries(plan.entries)) {
    const skipHandoff = reducedMotion && entry.withoutHandoff
    const sample = plannedEntryPosition(skipHandoff ? { ...entry, segments: entry.withoutHandoff } : entry, elapsed)
    const locating = plan.seek && progress.locating && !skipHandoff
    const { position, sideFacing } = locating
      ? sampleRoutePose(entry.seekPath, ease(progress.transition_elapsed_ms / 500), sample.sideFacing)
      : sample
    const participant = plan.handoff && [plan.handoff.sender, plan.handoff.recipient].includes(id)
    let facing = position.facing || 'down'
    if (talking && participant && !locating) {
      const partner = plan.handoff.sender === id ? plan.handoff.recipient : plan.handoff.sender
      const other = plannedEntryPosition(plan.entries[partner], elapsed).position
      facing = calcFacing(position.x, position.y, other.x, other.y)
    }
    const isMoving = locating
      ? progress.transition_elapsed_ms < 500 && routeLength(entry.seekPath) > 1
      : !plan.terminal && sample.moving
    const opening = elapsed < entry.openingUntilMs
    const gesture = plan.terminal || returningToTerminal || opening ? { behavior: 'idle', expression: 'normal' }
      : talking && participant && !locating ? { behavior: 'chat', expression: entry.gesture.expression } : entry.gesture
    agents[id] = { ...gesture, position, active: !plan.terminal && entry.active, related: !plan.terminal && entry.related,
      isMoving, facing, sideFacing, frame: Math.floor(elapsed / 150) % 4,
      walkFrame: opening && !locating
        ? Math.floor(Math.max(0, elapsed - entry.segments[0].start_ms) / WALK_FRAME_INTERVAL) % 4
        : Math.floor((locating ? progress.transition_elapsed_ms : elapsed) / 150) % 4 }
  }
  const links = talking && !progress.locating ? [{ from: agents[plan.handoff.sender].position, to: agents[plan.handoff.recipient].position }] : []
  return { step_id: plan.step_id, stage: plan.stage, agents, links,
    ...(!plan.terminal && !returningToTerminal && plan.role_handoff && { role_handoff: plan.role_handoff }) }
}

export function buildHistoryPresentation(step, agents, previous = {}, context = {}) {
  if (context.plan?.compiled) {
    const terminalRecord = step.cue?.activity === 'terminal'
    const plan = { ...context.plan, terminal: context.reason === 'end',
      stage: terminalRecord || context.reason === 'end' ? '终局记录' : context.plan.stage,
      entries: Object.fromEntries(Object.entries(context.plan.entries).map(([id, entry]) => [id, { ...entry }])), seek: context.reason === 'seek' }
    if (terminalRecord) delete plan.role_handoff
    if (plan.seek) {
      const elapsed = context.position_ms - context.step_start_ms
      for (const [id, entry] of Object.entries(plan.entries)) {
        const target = plannedEntryPosition(entry, elapsed).position
        entry.from = point(previous[id]) ? previous[id] : target
        entry.seekPath = route(entry.from, target)
      }
    }
    return plan
  }
  const cue = historyCue(step)
  const entries = {}
  const elapsed = Math.min(4000, Math.max(0, context.position_ms - context.index * 4000)) || 0
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.atwMember) continue
    const active = cue?.actor_member_id === agent.atw?.key
    const related = cue?.related_member_ids.includes(agent.atw?.key) || false
    const from = point(previous[id]) ? previous[id] : agent.position
    // Natural end holds the exact last visible coordinates, including legacy histories
    // without an explicit final milestone. It must never snap into a newly built seat.
    const base = context.reason === 'end' ? from
      : cue && cue.activity !== 'terminal' && point(agent.atw?.workSeat) ? agent.atw.workSeat : agent.position
    const seekTarget = actionPosition(base, cue, elapsed, active)
    entries[id] = { from, base, active, related, gesture: gesture(active ? cue : null, agent),
      path: route(from, base), seekPath: context.reason === 'seek' ? route(from, seekTarget) : null }
  }
  return { step_id: step?.id || 'final', stage: historyStage(step), cue, entries, seek: context.reason === 'seek' }
}

export function sampleHistoryPresentation(plan, progress, reducedMotion = false) {
  if (plan.compiled) return sampleCompiledPresentation(plan, progress, reducedMotion)
  const elapsed = Math.max(0, Math.min(4000, progress.step_elapsed_ms || 0))
  const agents = {}
  for (const [id, entry] of Object.entries(plan.entries)) {
    const action = actionPosition(entry.base, plan.cue, elapsed, entry.active)
    let sample
    if (plan.seek && progress.locating) sample = sampleRoutePose(entry.seekPath, ease(progress.transition_elapsed_ms / 500))
    else if (!plan.seek && elapsed < 1200) sample = sampleRoutePose(entry.path, ease(elapsed / 1200))
    else sample = { position: { ...action, facing: 'down' }, sideFacing: 'right' }
    const { position, sideFacing } = sample
    const moving = (plan.seek && progress.locating && progress.transition_elapsed_ms < 500
      && Math.hypot(entry.from.x - action.x, entry.from.y - action.y) > 1)
      || (!plan.seek && elapsed < 1200 && Math.hypot(entry.from.x - entry.base.x, entry.from.y - entry.base.y) > 1)
      || (entry.active && ['delivery', 'publication', 'rework'].includes(plan.cue?.activity) && elapsed > 1200 && elapsed < 3600)
    agents[id] = { ...entry.gesture, position, active: entry.active, related: entry.related,
      isMoving: moving, facing: position.facing || 'down', sideFacing, frame: Math.floor(elapsed / 150) % 4,
      walkFrame: Math.floor((progress.locating ? progress.transition_elapsed_ms : elapsed) / 150) % 4 }
  }
  const active = Object.entries(agents).find(([, agent]) => agent.active)
  const related = Object.entries(agents).find(([, agent]) => agent.related)
  const links = active && related ? [{ from: active[1].position, to: related[1].position }] : []
  return { step_id: plan.step_id, stage: plan.stage, agents, links }
}
