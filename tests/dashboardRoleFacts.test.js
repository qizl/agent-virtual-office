import { afterEach, describe, expect, it, vi } from 'vitest'
import { historyRosterFor, startDashboardIntegration } from '../src/inference/dashboardIntegration.js'
import { normalizeDashboardSnapshot, validateDashboardEnvelope } from '../src/inference/dashboardSnapshot.js'
import { buildHistoryPresentation, prepareHistoryTimeline, sampleHistoryPresentation } from '../src/inference/dashboardHistoryChoreography.js'
import { useOfficeStore } from '../src/systems/store.js'

const submittedAt = '2026-11-30T12:00:00.999999+00:00'
const consumedAt = '2026-11-30T12:00:05.000001+00:00'
const members = [
  { id: 'executor-1', role: 'executor', status: 'working' },
  { id: 'manager-1', role: 'manager', status: 'working' },
]
const event = { result_id: 'result-1', duty_id: 'duty-1', sender_member_id: 'executor-1',
  recipient_member_id: 'manager-1', submitted_at: submittedAt }
const fact = { title: '验证状态 🧭', phase: 'submitted', at: submittedAt, verdict: 'fail' }

function snapshot(overrides = {}) {
  return { schema: 'avo.maw-snapshot/1', sampled_at: Date.parse(consumedAt), workflow: 'MAW',
    quality: 'ok', terminal: null, execution_state: 'started', members, ...overrides }
}

function windowOf(events = [event], overrides = {}) {
  return { version: 1, coverage: 'complete', events, active_duty_ids: [event.duty_id], ...overrides }
}

function step(kind, handoff, overrides = {}) {
  return { id: kind, kind, snapshot: snapshot(), recorded_at: handoff?.consumed_at ?? handoff?.submitted_at ?? null,
    ...(handoff && { role_handoff: handoff,
      source_refs: [`duties/${handoff.duty_id}.json`, `results/${handoff.result_id}.json`],
      cue: { actor_member_id: handoff.consumed_at ? handoff.recipient_member_id : handoff.sender_member_id,
        activity: 'coordination', task: null, related_member_ids: [] } }), ...overrides }
}

describe('Optional /7 dashboard facts', () => {
  it('keeps old frames and only accepts structured fields from new frames', () => {
    const old = snapshot()
    expect(validateDashboardEnvelope({ server_epoch: 1, seq: 1, snapshot: old })).toBe(true)
    expect(normalizeDashboardSnapshot(old)).toBe(old)

    const received = { ...fact, consumed_at: consumedAt, phase: 'consumed' }
    const newFrame = snapshot({
      members: [{ ...members[0], duty_facts: { total: 2, items: [fact, { ...fact, body: 'private text' }], recent: received } },
        { ...members[1], duty_facts: { total: 0, items: [fact] } }],
      role_handoffs: windowOf([event, { ...event, result_id: 'bad-attribution', recipient_member_id: 'unknown' }]),
    })
    expect(validateDashboardEnvelope({ server_epoch: 1, seq: 2, snapshot: newFrame })).toBe(true)
    const clean = normalizeDashboardSnapshot(newFrame)
    expect(clean.members[0].duty_facts).toEqual({ total: 2, items: [fact], recent: received })
    expect(clean.members[1]).toEqual(members[1])
    expect(clean.role_handoffs).toMatchObject({ coverage: 'partial', events: [event], active_duty_ids: ['duty-1'] })
  })

  it('adds canonical duty references by position and keeps facts with missing or invalid references', () => {
    const source = (items, refs) => snapshot({
      members: [{ ...members[0], duty_facts: { total: items.length, items }, duty_refs: refs }, members[1]],
    })
    const identity = { id: 'duty-9', seq: 9 }
    const clean = normalizeDashboardSnapshot(source([{ ...fact, at: 'invalid' }, fact], { items: [null, identity] }))
    expect(clean.members[0].duty_facts.items).toEqual([{ ...fact, ...identity }])
    expect(clean.members[0]).not.toHaveProperty('duty_refs')
    expect(normalizeDashboardSnapshot(source([fact], { items: [{ ...identity, seq: 0 }] })).members[0].duty_facts.items)
      .toEqual([fact])
    expect(normalizeDashboardSnapshot(source([fact], { items: [null, identity] })).members[0].duty_facts.items)
      .toEqual([fact])
  })

  it('keeps valid status-only duty facts when the title is absent or empty', () => {
    const { title, ...statusOnly } = fact
    const newFrame = snapshot({
      members: [{ ...members[0], duty_facts: { total: 3, items: [
        statusOnly, { ...statusOnly, title: '  ' }, { ...statusOnly, title: 42 },
      ] } }, members[1]],
    })
    expect(normalizeDashboardSnapshot(newFrame).members[0].duty_facts.items).toEqual([statusOnly, statusOnly])
  })

  it('discards duplicate, conflicting, future, and reopened handoff events without suppressing valid members', () => {
    const newFrame = snapshot({ role_handoffs: windowOf([
      event, { ...event, consumed_at: consumedAt },
      { ...event, result_id: 'reopened', duty_id: 'duty-0' },
      { ...event, result_id: 'future', consumed_at: '2026-11-30T12:01:00Z' },
    ]) })
    expect(normalizeDashboardSnapshot(newFrame)).toMatchObject({
      members, role_handoffs: { coverage: 'partial', events: [], active_duty_ids: ['duty-1'] },
    })
    expect(normalizeDashboardSnapshot(snapshot({ role_handoffs: { ...newFrame.role_handoffs, version: 2 } })))
      .toMatchObject({ members, role_handoffs: { coverage: 'partial', events: [] } })
  })

  it('compares recorded instants within a millisecond and rejects impossible calendar values', () => {
    const reversed = '2026-11-30T13:00:00.999998+01:00'
    const sameInstant = '2026-11-30T13:00:00.999999+01:00'
    const newFrame = snapshot({
      members: [{ ...members[0], duty_facts: { total: 1, items: [{ ...fact, consumed_at: reversed }] } }, members[1]],
      role_handoffs: windowOf([
        { ...event, consumed_at: reversed },
        { ...event, result_id: 'equal', consumed_at: sameInstant },
        { ...event, result_id: 'bad-day', submitted_at: '2026-11-31T12:00:00Z' },
      ]),
    })
    const frame = normalizeDashboardSnapshot(newFrame)
    expect(frame.members[0].duty_facts.items).toEqual([])
    expect(frame.role_handoffs).toMatchObject({ coverage: 'partial', events: [{ result_id: 'equal' }] })
  })

  it('checks the UTF-8 size of JSON.stringify with all 50 roles', () => {
    const encoded = (title) => snapshot({ members: Array.from({ length: 50 }, (_, i) => ({
      ...members[0], id: `executor-${i + 1}`, duty_facts: { total: 1, items: [{ ...fact, title }] },
    })) })
    const ascii = encoded('x'.repeat(90))
    const unicode = encoded('验证🚀'.repeat(30))
    const byteLength = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength
    expect(byteLength(ascii)).toBeLessThanOrEqual(16384)
    expect(byteLength(unicode)).toBeGreaterThan(16384)
    expect(validateDashboardEnvelope({ server_epoch: 1, seq: 1, snapshot: ascii })).toBe(true)
    expect(validateDashboardEnvelope({ server_epoch: 1, seq: 2, snapshot: unicode })).toBe(false)
  })
})

describe('Role result facts in replay', () => {
  it('keeps an entered duty working during its own coordination cue and an unrelated later step', () => {
    const recordedMembers = [
      { ...members[0], duty_facts: { total: 1, items: [{ ...fact, phase: 'entered' }] } },
      { ...members[1], duty_facts: { total: 0, items: [] } },
    ]
    const activity = (id) => ({ actor_member_id: id, activity: 'coordination', task: null, related_member_ids: [] })
    const entered = step('task-entered', null, { snapshot: snapshot({ members: recordedMembers }), cue: activity('executor-1') })
    const unrelated = step('task-publication', null, { snapshot: entered.snapshot, cue: activity('manager-1') })
    const steps = [entered, unrelated]
    const { plans } = prepareHistoryTimeline(steps, historyRosterFor(steps))
    expect(plans.map((plan) => sampleHistoryPresentation(plan, { step_elapsed_ms: plan.duration_ms })
      .agents['executor-1~executor'].behavior)).toEqual(['typing', 'typing'])
  })

  it('keeps declared idle roles at rest until their own history records show activity', () => {
    const recordedMembers = [
      { ...members[0], status: 'planning' },
      { ...members[1], duty_facts: { total: 0, items: [] } },
      { id: 'reviewer-1', role: 'reviewer', status: 'idle' },
    ]
    const assigned = step('task-publication', null, { snapshot: snapshot({ members: recordedMembers }) })
    const later = step('task-entered', null, {
      snapshot: snapshot({ members: [...recordedMembers.slice(0, 2), { ...recordedMembers[2], status: 'working' }] }),
    })
    const roster = historyRosterFor([assigned, later])
    const reviewer = 'reviewer-1~reviewer'
    const { plans } = prepareHistoryTimeline([assigned, later], roster)
    expect(plans[0].entries[reviewer].segments[0].distance).toBe(0)
    expect(sampleHistoryPresentation(plans[0], { step_elapsed_ms: plans[0].duration_ms }).agents[reviewer])
      .toMatchObject({ isMoving: false, active: false, position: roster[reviewer].maw.restSeat })
    expect(plans[1].entries[reviewer].segments[0].distance).toBeGreaterThan(0)
    expect(sampleHistoryPresentation(plans[1], { step_elapsed_ms: plans[1].duration_ms }).agents[reviewer])
      .toMatchObject({ isMoving: false, position: roster[reviewer].maw.workSeat })
  })

  it('has a single approach and return, reveals receipt on its step, and samples the same replay positions', () => {
    const before = step('task-entered')
    const submit = step('task-result', event)
    const receipt = step('result-consumed', { ...event, consumed_at: consumedAt }, {
      snapshot: snapshot({ members: members.map((member) =>
        member.role === 'executor' ? { ...member, status: 'done' } : member) }),
    })
    const steps = [before, submit, receipt, { ...submit, id: 'replayed-submit' }]
    const roster = historyRosterFor(steps)
    const { plans, starts, warnings } = prepareHistoryTimeline(steps, roster)
    expect(plans[0].role_handoff).toBeUndefined()
    const handoff = plans[1].handoff
    expect(handoff).toMatchObject({ sender: 'executor-1~executor', recipient: 'manager-1~manager' })
    const elapsed = handoff.talk_start_ms + 1
    const talking = sampleHistoryPresentation(plans[1], { step_elapsed_ms: elapsed })
    expect(talking.role_handoff).toEqual(event)
    expect(talking.links).toHaveLength(1)
    expect(talking.agents[handoff.sender].behavior).toBe('chat')
    const sought = buildHistoryPresentation(submit, roster, {}, {
      reason: 'seek', plan: plans[1], position_ms: starts[1] + elapsed, step_start_ms: starts[1],
    })
    expect(sampleHistoryPresentation(sought, { step_elapsed_ms: elapsed, locating: false })).toEqual(talking)
    expect(sampleHistoryPresentation(plans[1], { step_elapsed_ms: elapsed }, true)).toMatchObject({
      role_handoff: event, links: [],
      agents: { [handoff.sender]: { position: roster[handoff.sender].maw.workSeat, isMoving: false } },
    })
    expect(sampleHistoryPresentation(plans[2], { step_elapsed_ms: 0 })).toMatchObject({
      role_handoff: { ...event, consumed_at: consumedAt }, links: [],
    })
    expect(plans[2].handoff).toBeNull()
    expect(plans[3].handoff).toBeNull()
    expect(plans[3].role_handoff).toBeUndefined()
    expect(warnings).toContain('history-animation-incomplete')
  })

  it('keeps a verified marker when no route is available and declines a mismatched history operation', () => {
    const submit = step('task-result', event)
    const mismatch = step('wrong-kind', { ...event, consumed_at: consumedAt })
    const steps = [submit, mismatch]
    const roster = historyRosterFor(steps)
    roster['manager-1~manager'].maw.workSeat = { x: -100, y: -100 }
    const { plans } = prepareHistoryTimeline(steps, roster)
    expect(plans[0].handoff).toBeNull()
    expect(sampleHistoryPresentation(plans[0], { step_elapsed_ms: 0 }).role_handoff).toEqual(event)
    expect(plans[1].role_handoff).toBeUndefined()
  })

  it('requires the record actor and both source refs before displaying an extension', () => {
    const submit = step('task-result', event)
    const invalid = [
      { ...submit, id: 'wrong-actor', cue: { ...submit.cue, actor_member_id: 'manager-1' } },
      { ...submit, id: 'wrong-result', source_refs: ['duties/duty-1.json', 'results/unknown.json'] },
      { ...submit, id: 'wrong-duty', source_refs: ['duties/unknown.json', 'results/result-1.json'] },
      { ...submit, id: 'wrong-time', recorded_at: '2026-11-30T12:00:00.999998Z' },
    ]
    const steps = [...invalid, { ...submit, recorded_at: '2026-11-30T13:00:00.999999+01:00' }]
    const { plans } = prepareHistoryTimeline(steps, historyRosterFor(steps))
    expect(plans.slice(0, 4).every((plan) => plan.role_handoff === undefined)).toBe(true)
    expect(plans[4].role_handoff).toEqual(event)
  })
})

let cleanup
afterEach(() => {
  cleanup?.()
  cleanup = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('freezes previously accepted facts on a stale response and only admits the next fresh sequence', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(10000)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  useOfficeStore.setState({ mode: 'maw', integration: 'dashboard', agents: {}, mawMeta: null,
    dashboardSync: null, dashboardRetry: 0, showWorkflow: false, isPaused: false })
  const reply = (seq, title, quality = 'ok', epoch = 1) => ({ ok: true, status: 200, json: async () => ({
    ok: true, data: { server_epoch: epoch, seq, snapshot: snapshot({ quality, members: [
      { ...members[0], duty_facts: { total: 1, items: [{ ...fact, title }] } }, members[1],
    ] }) },
  }) })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(reply(1, 'first'))
    .mockResolvedValueOnce(reply(2, 'invalid stale facts', 'stale'))
    .mockResolvedValueOnce(reply(2, 'invalid stale facts', 'stale'))
    .mockResolvedValueOnce(reply(3, 'recovered'))
    .mockResolvedValue(reply(1, 'new epoch', 'ok', 2)))
  cleanup = startDashboardIntegration(useOfficeStore, { project: 'project', task: 'task' })
  const state = () => useOfficeStore.getState()
  const title = () => state().agents['executor-1~executor'].maw.duty_facts.items[0].title
  await vi.advanceTimersByTimeAsync(0)
  expect(title()).toBe('first')
  await vi.advanceTimersByTimeAsync(4000)
  expect(title()).toBe('first')
  expect(state().dashboardSync).toMatchObject({ state: 'stale', lastValidAt: 10000 })
  await vi.advanceTimersByTimeAsync(2000)
  expect(title()).toBe('recovered')
  expect(state().mawMeta.dashboard_recovery).toBe(1)
  await vi.advanceTimersByTimeAsync(4000)
  expect(title()).toBe('new epoch')
  expect(state().mawMeta.dashboard_recovery).toBe(2)
  expect(state().dashboardSync.lastValidAt).toBe(18000)
})
