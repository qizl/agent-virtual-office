import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HISTORY_STEP_MS, createDashboardHistoryController, validateDashboardHistory } from '../src/inference/dashboardHistory.js'
import { restoreHistoryPage, validateHistoryMetadata } from '../src/inference/dashboardHistoryPages.js'
import { startDashboardIntegration } from '../src/inference/dashboardIntegration.js'
import { useOfficeStore } from '../src/systems/store.js'
import { agentRenderKey } from '../src/components/PixelOffice.jsx'

const config = { integration: 'dashboard', project: 'project a', task: 'task&1', error: null }
function snapshot(status = 'blocked', terminal = null) {
  return { schema: 'avo.atw-snapshot/1', sampled_at: 1000, workflow: 'develop', quality: 'ok',
    quality_detail: null, terminal, members: [{ id: 'executor', role: 'executor', status, label: 'Recorded result',
      detail: null, round: 1, task_kind: 'dev', verdict: status === 'blocked' ? 'fail' : 'pass', terminate: null, stalled: false }] }
}
function fixture(overrides = {}) {
  return { schema: 'avo.atw-history/1', project: config.project, task: config.task,
    terminal: 'completed-with-findings', eligible: true, complete: false, warnings: ['Some transaction history is missing'],
    steps: [
      { id: 'result-1', kind: 'task-result', label: 'Recorded failed review', recorded_at: null,
        source_refs: ['tasks/reviewer.json'], snapshot: snapshot() },
      { id: 'result-2', kind: 'task-result', label: 'Recorded repair result', recorded_at: '2026-10-24T08:00:00Z',
        source_refs: ['tasks/executor.json'], snapshot: snapshot('done') },
    ], final_snapshot: snapshot('done', 'completed-with-findings'), ...overrides }
}
function reply(data, ok = true) { return { ok, text: async () => JSON.stringify({ ok, data }) } }
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
function fakeScope() {
  const listeners = new Map()
  const svg = { pauseAnimations: vi.fn(), unpauseAnimations: vi.fn() }
  const scope = { location: { origin: 'http://127.0.0.1:8765' }, parent: { postMessage: vi.fn() },
    document: { querySelectorAll: () => [svg] },
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name, handler) => { if (listeners.get(name) === handler) listeners.delete(name) } }
  return { scope, svg, send(data, overrides = {}) { listeners.get('message')?.({ source: scope.parent, origin: scope.location.origin, data, ...overrides }) } }
}
function command(command = 'toggle', binding = config) {
  return { schema: 'avo.dashboard.history-command/1', project: binding.project, task: binding.task, command }
}
const cleanups = []
function player(overrides = {}) {
  const host = fakeScope()
  const hooks = { onStart: vi.fn(), onFrame: vi.fn(), onState: vi.fn(), onPause: vi.fn() }
  const controller = createDashboardHistoryController({ config, ...hooks, scope: host.scope, ...overrides })
  cleanups.push(() => controller.destroy())
  return { ...host, ...hooks, controller, state: () => hooks.onState.mock.lastCall[0] }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10000)
  useOfficeStore.setState({ mode: 'atw', integration: 'dashboard', agents: {}, atwMeta: null,
    dashboardSync: null, dashboardRetry: 0, dashboardHistory: null, dashboardHistoryToggle: 0, isPaused: false })
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function pagedFixture(total = 241) {
  const metadata = { schema: 'avo.atw-history/2', project: config.project, task: config.task,
    revision: 'a'.repeat(64), total, page_size: 24, eligible: true, complete: true, warnings: [],
    terminal: 'completed-with-findings', roster: [{ id: 'executor', role: 'executor' }] }
  const frame = (i) => ({
    ...snapshot(i < 24 ? 'blocked' : 'done', i === total - 1 ? metadata.terminal : null),
    seq: i + 1,
  })
  function page(start) {
    return { schema: 'avo.atw-history-page/2', project: config.project, task: config.task,
      revision: metadata.revision, start, total, checkpoint: start === 0 ? null : frame(start - 1),
      checkpoint_arrived: start === 0 ? [] : ['executor'], checkpoint_handoffs: [],
      duty_feed: { version: 1, coverage: 'complete' },
      steps: Array.from({ length: Math.min(metadata.page_size, total - start) }, (_, offset) => {
        const i = start + offset
        const last = i === total - 1
        const full = frame(i)
        return { id: `step-${i}`, kind: last ? 'final-snapshot' : 'task-result', label: `Step ${i + 1}`,
          recorded_at: '2026-12-01T01:00:00Z', source_refs: ['workflow.json'],
          snapshot: { ...full, members: i === 0 || i === 24 ? full.members : [] } }
      }) }
  }
  return { metadata, page }
}

function queryOf(url) { return new URL(url, 'http://127.0.0.1:8765').searchParams }

describe('Revision-bound paged history', () => {
  it('reconstructs only the requested page and validates its revision, roster, sequence and terminal', () => {
    const { metadata, page } = pagedFixture()
    expect(validateHistoryMetadata(metadata, config)).toBe(true)
    const source = page(24)
    const history = restoreHistoryPage(source, metadata, 24)
    expect(history.steps[0].snapshot.members).toEqual([{ ...snapshot('done').members[0] }])
    expect(history.steps[1].snapshot.members).toEqual(history.steps[0].snapshot.members)
    expect(history.final_snapshot).toBeNull()
    expect(restoreHistoryPage({ ...source, revision: 'b'.repeat(64) }, metadata, 24)).toBeNull()
    expect(restoreHistoryPage({ ...source, checkpoint: { ...source.checkpoint, seq: 48 } }, metadata, 24)).toBeNull()
    const first = source.steps[0]
    const invalid = { ...first, snapshot: { ...first.snapshot, terminal: metadata.terminal } }
    expect(restoreHistoryPage({ ...source, steps: [invalid, ...source.steps.slice(1)] }, metadata, 24)).toBeNull()
    expect(restoreHistoryPage(page(240), metadata, 240).final_snapshot.terminal).toBe(metadata.terminal)
  })

  it('locates after step 200 without loading the whole trace and ignores a superseded page response', async () => {
    const { metadata, page } = pagedFixture()
    const stale = deferred()
    const requested = []
    let staleSignal
    const fetchMock = vi.fn((url, options) => {
      const query = queryOf(url)
      expect(query.get('version')).toBe('2')
      if (!query.has('start')) return Promise.resolve(reply(metadata))
      expect(query.get('revision')).toBe(metadata.revision)
      const start = Number(query.get('start'))
      requested.push(start)
      if (start === 24) {
        staleSignal = options.signal
        return stale.promise
      }
      return Promise.resolve(reply(page(start)))
    })
    vi.stubGlobal('fetch', fetchMock)
    const p = player()
    p.controller.onTerminal('completed-with-findings', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.state()).toMatchObject({ timebase: 'step', state: 'playing', step: 1, total: 241 })
    p.controller.toggle()
    p.send({ ...command('seek'), step_index: 25 })
    expect(p.state()).toMatchObject({ state: 'paused', step: 1 })
    p.send({ ...command('seek'), step_index: 219 })
    await vi.advanceTimersByTimeAsync(0)
    expect(requested).toEqual([0, 24, 216, 240])
    expect(staleSignal.aborted).toBe(true)
    expect(p.state()).toMatchObject({ state: 'paused', step: 220, total: 241 })
    expect(p.onFrame.mock.lastCall[1].dutyList).toEqual({ coverage: 'complete', rows: [],
      revision: metadata.revision, step: 219, recordedAt: '2026-12-01T01:00:00Z' })
    stale.resolve(reply(page(24)))
    await vi.advanceTimersByTimeAsync(500)
    expect(p.state()).toMatchObject({ state: 'paused', step: 220 })
    p.send({ ...command('seek'), step_index: 240 })
    expect(p.state()).toMatchObject({ state: 'ended', step: 241 })
    expect(p.onFrame.mock.lastCall[0].terminal).toBe(metadata.terminal)
    expect(p.onFrame.mock.lastCall[1].reason).toBe('end')
  })

  it('crosses a page boundary during playback and only ends at the true terminal', async () => {
    const { metadata, page } = pagedFixture(26)
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const start = queryOf(url).get('start')
      return reply(start === null ? metadata : page(Number(start)))
    }))
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    p.send({ ...command('seek'), step_index: 23 })
    await vi.advanceTimersByTimeAsync(500 + HISTORY_STEP_MS)
    expect(p.state()).toMatchObject({ state: 'playing', step: 25 })
    expect(p.onFrame.mock.lastCall[0].terminal).toBeNull()
    await vi.advanceTimersByTimeAsync(2 * HISTORY_STEP_MS)
    expect(p.state()).toMatchObject({ state: 'ended', step: 26 })
    expect(p.onFrame.mock.lastCall[1].reason).toBe('end')
  })
})

describe('Recorded history boundary', () => {
  it('rebuilds all duty rows and their recorded phases through the selected step', async () => {
    const record = fixture()
    const start = '2026-11-30T12:00:00.000001Z'
    const entered = '2026-11-30T12:00:00.000002Z'
    const oldDuty = { id: 'old', seq: 1, work_title: 'Earlier task', status: 'assigned',
      actor_member_id: 'executor-1', created_at: start }
    const steps = Array.from({ length: 22 }, (_, i) => ({
      ...record.steps[0], id: `step-${i}`, recorded_at: start,
      duty_updates: [i === 0 ? oldDuty : { ...oldDuty, id: `duty-${i}`, seq: i + 1 }],
    }))
    const bad = { ...record.steps[0], id: 'bad-record', recorded_at: start,
      duty_updates: [{ ...oldDuty, status: 'entered', updated_at: entered }] }
    const update = { ...record.steps[0], id: 'started', recorded_at: entered,
      duty_updates: [{ ...oldDuty, status: 'entered', updated_at: entered }] }
    const last = { ...record.steps[0], id: 'final', kind: 'final-snapshot', snapshot: record.final_snapshot }
    const data = fixture({ steps: [...steps, bad, update, last], duty_feed: { version: 1, coverage: 'complete' } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(data)))
    const p = player()
    const duties = () => p.onFrame.mock.lastCall[1].dutyList
    p.controller.onTerminal('completed-with-findings', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(duties()).toEqual({ coverage: 'complete', rows: [oldDuty] })
    p.controller.toggle()
    p.controller.seek(22 * HISTORY_STEP_MS)
    expect(duties().coverage).toBe('partial')
    expect(duties().rows.at(-1)).toEqual(oldDuty)
    p.controller.seek(p.state().duration_ms)
    expect(duties().rows).toHaveLength(22)
    expect(duties().rows[0].id).toBe('duty-21')
    expect(duties().rows.at(-1)).toMatchObject({ id: 'old', status: 'entered' })
    p.controller.seek(0)
    expect(duties().rows).toEqual([oldDuty])
    p.controller.restart()
    expect(duties().rows).toEqual([oldDuty])
  })

  it('accepts partial recorded history while rejecting swapped binding, invalid frames, duplicate milestones and terminal conflicts', () => {
    expect(validateDashboardHistory(fixture(), config)).toBe(true)
    expect(validateDashboardHistory(fixture({ steps: [] }), config)).toBe(true)
    expect(validateDashboardHistory(fixture({ project: 'other' }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ task: 'other' }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ final_snapshot: snapshot('done', 'completed') }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ terminal: 'cancelled' }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ steps: [...fixture().steps, fixture().steps[0]] }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ steps: [{ ...fixture().steps[0], recorded_at: 'not a time' }] }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ steps: [{ ...fixture().steps[0], snapshot: snapshot('invented') }] }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ steps: Array.from({ length: 201 }, (_, i) => ({ ...fixture().steps[0], id: `${i}` })) }), config)).toBe(false)
    expect(validateDashboardHistory(fixture({ padding: 'x'.repeat(1024 * 1024) }), config)).toBe(false)
  })

  it('does not require transaction history or timestamps and retains failed result facts without final conclusions on earlier frames', async () => {
    const data = fixture()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(data)))
    const p = player()
    p.controller.onTerminal('completed-with-findings', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.onFrame).toHaveBeenLastCalledWith(data.steps[0].snapshot, expect.objectContaining({ reason: 'restart' }))
    expect(p.onFrame.mock.lastCall[0]).toMatchObject({ terminal: null, members: [{ status: 'blocked', verdict: 'fail' }] })
    expect(p.state()).toMatchObject({ state: 'playing', step: 1, total: 2, complete: false, recorded_at: null })
    expect(p.state().message).toContain('任务记录回顾 · 非实时')
    expect(p.state().message).toContain('时间未记录')
    expect(p.state().message).toContain('历史不完整')
  })
})

describe('Iframe-owned playback lifecycle', () => {
  it('uses a validated cumulative plan for boundaries, pause, seek and restart instead of fixed step arithmetic', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    const prepareTimeline = vi.fn(() => ({ plans: [{ duration_ms: 9000 }, { duration_ms: 6500 }], starts: [0, 9000], duration_ms: 15500 }))
    const onProgress = vi.fn()
    const p = player({ prepareTimeline, onProgress })
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(4500)
    expect(prepareTimeline).toHaveBeenCalledOnce()
    expect(p.state()).toMatchObject({ step: 1, position_ms: 4500, duration_ms: 15500 })
    expect(onProgress.mock.lastCall[0]).toMatchObject({ step_elapsed_ms: 4500, step_duration_ms: 9000, step_start_ms: 0 })
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(10000)
    expect(p.state().position_ms).toBe(4500)
    p.controller.seek(10000)
    expect(p.onFrame.mock.lastCall[1]).toMatchObject({ index: 1, step_start_ms: 9000, step_duration_ms: 6500, plan: { duration_ms: 6500 } })
    await vi.advanceTimersByTimeAsync(500)
    expect(p.state()).toMatchObject({ state: 'paused', step: 2, position_ms: 10000, locating: false })
    expect(onProgress.mock.lastCall[0].step_elapsed_ms).toBe(1000)
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(5500)
    expect(p.state()).toMatchObject({ state: 'ended', position_ms: 15500 })
    p.controller.restart()
    expect(p.state()).toMatchObject({ state: 'playing', position_ms: 0, duration_ms: 15500 })
    expect(prepareTimeline).toHaveBeenCalledOnce()
  })

  it('rejects invalid or unbounded compiled timing before taking ownership of the scene', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    for (const timeline of [
      { plans: [{ duration_ms: 3999 }, { duration_ms: 4000 }], starts: [0, 3999], duration_ms: 7999 },
      { plans: [{ duration_ms: 60001 }, { duration_ms: 4000 }], starts: [0, 60001], duration_ms: 64001 },
      { plans: [{ duration_ms: 4000 }, { duration_ms: 4000 }], starts: [0, 3999], duration_ms: 8000 },
      { plans: [{ duration_ms: 4000 }, { duration_ms: 4000 }], starts: [0, 4000], duration_ms: 12000001 },
    ]) {
      const p = player({ prepareTimeline: () => timeline })
      p.controller.onTerminal('completed', true)
      await vi.advanceTimersByTimeAsync(0)
      expect(p.state()).toMatchObject({ state: 'error', code: 'history-timeline-invalid' })
      expect(p.onStart).not.toHaveBeenCalled()
    }
  })

  it('includes the final return home in the last recorded step and keeps the terminal seek continuous', async () => {
    const data = fixture()
    const onProgress = vi.fn()
    const prepareTimeline = vi.fn((steps, history) => ({ plans: [{ duration_ms: 4000 }, { duration_ms: 7000 }],
      starts: [0, 4000], duration_ms: 11000, finalSnapshot: history.final_snapshot }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(data)))
    const p = player({ prepareTimeline, onProgress })
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(prepareTimeline).toHaveBeenCalledWith(data.steps, data)
    expect(p.state().duration_ms).toBe(11000)
    p.controller.toggle()
    p.controller.seek(10500)
    await vi.advanceTimersByTimeAsync(500)
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 10500, step: 2, step_elapsed_ms: 6500 })
    p.controller.seek(11000)
    expect(p.onFrame.mock.lastCall[1]).toMatchObject({ reason: 'seek', step_duration_ms: 7000 })
    await vi.advanceTimersByTimeAsync(500)
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 11000, locating: false })
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(100)
    expect(p.state()).toMatchObject({ state: 'ended', position_ms: 11000 })
  })

  it('autoplays completed tasks once, preserves the remaining four-second step on pause and stops at the final frame without looping', async () => {
    const data = fixture()
    const fetchMock = vi.fn().mockResolvedValue(reply(data))
    vi.stubGlobal('fetch', fetchMock)
    const p = player()
    p.controller.onTerminal('cancelled')
    expect(fetchMock).not.toHaveBeenCalled()
    p.controller.onTerminal('completed-with-findings', true)
    p.controller.onTerminal('completed-with-findings', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/visualization/history?project=project+a&task=task%261&version=2')
    expect(p.onStart).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1250)
    p.controller.toggle()
    expect(p.state().state).toBe('paused')
    expect(p.svg.pauseAnimations).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(20000)
    expect(p.onFrame).toHaveBeenCalledOnce()
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(2749)
    expect(p.onFrame).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(p.state()).toMatchObject({ state: 'playing', step: 2 })
    await vi.advanceTimersByTimeAsync(4000)
    expect(p.state()).toMatchObject({ state: 'ended', step: 2 })
    expect(p.onFrame).toHaveBeenLastCalledWith(data.final_snapshot, expect.objectContaining({ reason: 'end' }))
    const count = p.onFrame.mock.calls.length
    await vi.advanceTimersByTimeAsync(20000)
    expect(p.onFrame).toHaveBeenCalledTimes(count)
  })

  it('restart cancels the old step timer and establishes a clean first frame from paused or ended playback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(3000)
    p.controller.toggle()
    p.controller.restart()
    expect(p.state()).toMatchObject({ state: 'playing', step: 1 })
    await vi.advanceTimersByTimeAsync(3999)
    expect(p.state().step).toBe(1)
    await vi.advanceTimersByTimeAsync(4001)
    expect(p.state().state).toBe('ended')
    p.controller.toggle()
    expect(p.state()).toMatchObject({ state: 'playing', step: 1 })
    expect(p.onFrame).toHaveBeenLastCalledWith(fixture().steps[0].snapshot, expect.objectContaining({ reason: 'restart' }))
  })

  it('disables unavailable history, reports bounded failures and permits an explicit retry', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(reply(fixture({ eligible: false, steps: [], warnings: ['terminal-conflict'] })))
      .mockResolvedValueOnce({ ok: true, text: async () => 'x'.repeat(1024 * 1024 + 1) })
      .mockResolvedValue(reply(fixture()))
    vi.stubGlobal('fetch', fetchMock)
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.state()).toMatchObject({ state: 'unavailable', code: 'history-unavailable', total: 0 })
    expect(p.state().message).toContain('终局记录冲突')
    expect(p.onStart).not.toHaveBeenCalled()
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.state()).toMatchObject({ state: 'error', code: 'history-too-large' })
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.state().state).toBe('playing')
  })

  it('seeks only to bounded integer presentation time and keeps paused positioning separate from playback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    const onProgress = vi.fn()
    const p = player({ onProgress })
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(1250)
    p.controller.toggle()
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 1250, duration_ms: 8000 })
    for (const invalid of [-1, 8001, 1.5, Infinity, NaN, '4000']) expect(p.controller.seek(invalid)).toBe(false)
    p.send({ ...command('seek'), position_ms: 4500 })
    expect(p.state()).toMatchObject({ state: 'paused', step: 2, position_ms: 4500, locating: true })
    await vi.advanceTimersByTimeAsync(250)
    expect(onProgress.mock.lastCall[0]).toMatchObject({ position_ms: 4500, transition_elapsed_ms: 250 })
    await vi.advanceTimersByTimeAsync(250)
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 4500, locating: false })
    const count = onProgress.mock.calls.length
    await vi.advanceTimersByTimeAsync(10000)
    expect(onProgress).toHaveBeenCalledTimes(count)
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(3500)
    expect(p.state()).toMatchObject({ state: 'ended', position_ms: 8000 })
    p.controller.seek(100)
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 100 })
    await vi.advanceTimersByTimeAsync(500)
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 100, locating: false })
  })

  it('keeps playing after a seek, cancels obsolete positioning and freezes immediately on an ordinary pause', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(100)
    p.controller.seek(5000)
    await vi.advanceTimersByTimeAsync(200)
    p.controller.seek(500)
    expect(p.state()).toMatchObject({ state: 'playing', step: 1, position_ms: 500, locating: true })
    await vi.advanceTimersByTimeAsync(100)
    p.controller.toggle()
    const frozen = p.state()
    await vi.advanceTimersByTimeAsync(5000)
    expect(p.state()).toEqual(frozen)
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(500)
    expect(p.state()).toMatchObject({ state: 'playing', position_ms: 600, locating: false })
    p.controller.seek(8000)
    expect(p.state()).toMatchObject({ state: 'ended', position_ms: 8000 })
  })

  it('samples presentation with requestAnimationFrame while throttling parent state from the same clock', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    const host = fakeScope()
    host.scope.requestAnimationFrame = vi.fn((callback) => setTimeout(callback, 16))
    host.scope.cancelAnimationFrame = vi.fn(clearTimeout)
    const onProgress = vi.fn()
    const p = player({ scope: host.scope, onProgress })
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(160)
    expect(host.scope.requestAnimationFrame).toHaveBeenCalled()
    expect(onProgress.mock.calls.length).toBeGreaterThan(p.onState.mock.calls.length)
    expect(onProgress.mock.lastCall[0].position_ms).toBe(160)
    p.controller.toggle()
    const count = onProgress.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(onProgress).toHaveBeenCalledTimes(count)
    p.controller.destroy()
    expect(host.scope.cancelAnimationFrame).toHaveBeenCalled()
  })

  it('publishes the last paused positioning status even when completion falls inside the throttle window', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture())))
    const host = fakeScope()
    host.scope.requestAnimationFrame = vi.fn((callback) => setTimeout(callback, 20))
    host.scope.cancelAnimationFrame = vi.fn(clearTimeout)
    const p = player({ scope: host.scope })
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    p.controller.toggle()
    p.controller.seek(4500)
    await vi.advanceTimersByTimeAsync(480)
    expect(p.state()).toMatchObject({ state: 'paused', locating: true })
    await vi.advanceTimersByTimeAsync(20)
    expect(p.state()).toMatchObject({ state: 'paused', position_ms: 4500, locating: false })
    expect(host.scope.parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'paused', position_ms: 4500, locating: false,
    }), host.scope.location.origin)
    const count = p.onState.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(p.onState).toHaveBeenCalledTimes(count)
  })

  it('accepts eligible completion with no recorded milestones and keeps playback unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(fixture({ steps: [], warnings: ['playable-history-unavailable'] }))))
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.state()).toMatchObject({ state: 'unavailable', total: 0 })
    expect(p.state().message).toContain('没有可播放的已记录里程碑')
    expect(() => p.send(command('restart'))).not.toThrow()
    expect(p.onStart).not.toHaveBeenCalled()
    expect(p.onFrame).not.toHaveBeenCalled()
  })

  it('cancels a streamed history body at the byte limit before parsing it', async () => {
    const reader = { read: vi.fn().mockResolvedValue({ done: false, value: new Uint8Array(600000) }), cancel: vi.fn() }
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } })
    vi.stubGlobal('fetch', fetchMock)
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(reader.read).toHaveBeenCalledTimes(2)
    expect(reader.cancel).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
    expect(p.state()).toMatchObject({ state: 'error', code: 'history-too-large' })
    expect(p.onStart).not.toHaveBeenCalled()
  })

  it('aborts requests on timeout or teardown and ignores late history responses after task replacement', async () => {
    const pending = deferred()
    const fetchMock = vi.fn().mockReturnValue(pending.promise)
    vi.stubGlobal('fetch', fetchMock)
    const p = player()
    p.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(10000)
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
    expect(p.state()).toMatchObject({ state: 'error', code: 'history-timeout' })
    p.controller.toggle()
    await vi.advanceTimersByTimeAsync(0)
    p.controller.destroy()
    expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(true)
    pending.resolve(reply(fixture()))
    await vi.advanceTimersByTimeAsync(10000)
    expect(p.onFrame).not.toHaveBeenCalled()
    expect(p.onStart).not.toHaveBeenCalled()
  })

  it('accepts commands only from the exact same-origin parent and fixed project/task, preserving independent iframe clocks', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => reply(fixture({ task: url.includes('task=second') ? 'second' : config.task }))))
    const p = player()
    const other = player({ config: { ...config, task: 'second' } })
    p.controller.onTerminal('completed', true)
    other.controller.onTerminal('completed', true)
    await vi.advanceTimersByTimeAsync(0)
    p.send(command(), { origin: 'https://other.example' })
    p.send(command(), { source: other.scope.parent })
    p.send(command('toggle', { ...config, task: 'other' }))
    p.send({ ...command(), schema: 'other' })
    expect(p.state().state).toBe('playing')
    p.send(command())
    expect(p.state().state).toBe('paused')
    expect(other.state().state).toBe('playing')
    await vi.advanceTimersByTimeAsync(4000)
    expect(p.state().step).toBe(1)
    expect(other.state().step).toBe(2)
    expect(p.scope.parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      schema: 'avo.dashboard.history-state/1', project: config.project, task: config.task, state: 'paused',
    }), p.scope.location.origin)
  })
})

describe('History owns the office scene', () => {
  it('replaces historical facts without remounting character identities', () => {
    const id = 'executor~executor'
    useOfficeStore.getState().applyAtwSnapshot({ server_epoch: 1, seq: 1, snapshot: snapshot('done', 'completed-with-findings') })
    const liveKey = agentRenderKey(id, useOfficeStore.getState().atwMeta)
    const neutral = snapshot('idle')
    neutral.members[0].label = 'Role record not yet reviewed'
    for (const seq of [1, 2, 3]) {
      useOfficeStore.getState().applyAtwSnapshot({ server_epoch: 0, seq, snapshot: neutral, dashboard_history: true })
      const state = useOfficeStore.getState()
      expect(state.atwMeta).toMatchObject({ terminal: null, dashboard_history: true, seq })
      expect(state.agents[id]).toMatchObject({ name: 'Role record not yet reviewed', bubble: 'Role record not yet reviewed', status: 'idle' })
      expect(agentRenderKey(id, state.atwMeta)).toBe(liveKey)
    }
    expect(agentRenderKey(id, { seq: 999 })).toBe(liveKey)
  })

  it('stops live polling and choreography, rebuilds stationary frames and routes Space/pause without changing the animation preference', async () => {
    const data = fixture()
    const live = { server_epoch: 1, seq: 1, snapshot: data.final_snapshot }
    const fetchMock = vi.fn().mockImplementation(async (url) => url.startsWith('/api/visualization/history')
      ? reply(data) : { ok: true, status: 200, json: async () => ({ ok: true, data: live }) })
    vi.stubGlobal('fetch', fetchMock)
    const cleanup = startDashboardIntegration(useOfficeStore, config)
    cleanups.push(cleanup)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = useOfficeStore.getState()
    const firstStepDuration = first.dashboardHistory.step_duration_ms
    expect(first.dashboardHistory).toMatchObject({ state: 'playing', step: 1 })
    expect(first.atwMeta.terminal).toBeNull()
    expect(first.isPaused).toBe(true)
    expect(first.agents['executor~executor']).toMatchObject({ status: 'blocked', isMoving: false, inGroupEvent: false })
    first.togglePause()
    expect(useOfficeStore.getState().dashboardHistory.state).toBe('paused')
    await vi.advanceTimersByTimeAsync(120000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(useOfficeStore.getState().dashboardHistory.step).toBe(1)
    expect(useOfficeStore.getState().atwMeta.quality).toBe('ok')
    useOfficeStore.getState().togglePause()
    await vi.advanceTimersByTimeAsync(firstStepDuration + 50)
    const second = useOfficeStore.getState()
    expect(second.dashboardHistory.step).toBe(2)
    expect(second.agents['executor~executor']).toMatchObject({ status: 'done', isMoving: false, inGroupEvent: false })
    expect(second.agents['executor~executor'].journeyTarget).toBeUndefined()
    cleanup()
    expect(useOfficeStore.getState()).toMatchObject({ isPaused: false, dashboardHistory: null })
  })

  it('compiles history from default seats and restarts there after the live office has moved', async () => {
    const data = fixture()
    const live = { server_epoch: 1, seq: 1, snapshot: data.final_snapshot }
    const fetchMock = vi.fn().mockImplementation(async (url) => url.startsWith('/api/visualization/history')
      ? reply(data) : { ok: true, status: 200, json: async () => ({ ok: true, data: live }) })
    const host = fakeScope()
    vi.stubGlobal('window', host.scope)
    vi.stubGlobal('fetch', fetchMock)
    const cleanup = startDashboardIntegration(useOfficeStore, config)
    cleanups.push(cleanup)
    await vi.advanceTimersByTimeAsync(0)

    const id = 'executor~executor'
    const initial = useOfficeStore.getState()
    const rest = initial.agents[id].atw.restSeat
    expect(initial.dashboardHistory).toMatchObject({ state: 'playing', step: 1 })
    expect(initial.dashboardHistoryPresentation.agents[id].position).toMatchObject(rest)

    await vi.advanceTimersByTimeAsync(1000)
    const moving = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    expect(Math.hypot(moving.x - rest.x, moving.y - rest.y)).toBeGreaterThan(0)

    host.send(command('restart'))
    const restarted = useOfficeStore.getState()
    expect(restarted.dashboardHistory).toMatchObject({ state: 'playing', step: 1, position_ms: 0 })
    expect(restarted.dashboardHistoryPresentation.agents[id].position).toMatchObject(rest)
  })

  it('keeps displayed positions continuous across actor changes and seeks while restoring only target-frame facts', async () => {
    const host = fakeScope()
    vi.stubGlobal('window', host.scope)
    const base = snapshot('idle')
    base.members.push({ ...base.members[0], id: 'reviewer', role: 'reviewer', label: 'No activity in this frame', task_kind: null, round: null, verdict: null })
    base.members[0].verdict = null
    const publication = structuredClone(base)
    publication.members[0].status = 'planning'
    const delivery = structuredClone(base)
    delivery.members[0].status = 'awaiting-approval'
    const result = structuredClone(base)
    result.members[1] = { ...result.members[1], status: 'done', verdict: 'fail', task_kind: 'review', round: 1 }
    const cue = (actor, activity, type, seq, ref = null) => ({ actor_member_id: actor, activity,
      task: { seq, round: 1, type, source_ref: `${actor === 'reviewer' ? 'reviewer' : 'executor'}-1/task-${String(seq).padStart(3, '0')}.json`, ref_task: ref },
      related_member_ids: ref ? ['executor'] : [] })
    const steps = [publication, delivery, result].map((frame, i) => ({ id: `step-${i}`, kind: 'task-record', label: `Recorded step ${i}`,
      recorded_at: null, source_refs: [], snapshot: frame, cue: i < 2 ? cue('executor', i === 0 ? 'publication' : 'delivery', 'dev', 1)
        : cue('reviewer', 'result', 'review', 2, 'executor-1/task-001.json') }))
    const data = fixture({ steps, final_snapshot: { ...result, terminal: 'completed-with-findings' } })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => url.startsWith('/api/visualization/history')
      ? reply(data) : { ok: true, status: 200, json: async () => ({ ok: true, data: { server_epoch: 1, seq: 1, snapshot: data.final_snapshot } }) }))
    const cleanup = startDashboardIntegration(useOfficeStore, config)
    cleanups.push(cleanup)
    await vi.advanceTimersByTimeAsync(950)
    const firstStepDuration = useOfficeStore.getState().dashboardHistory.step_duration_ms
    const id = 'executor~executor'
    const before = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    await vi.advanceTimersByTimeAsync(50)
    const next = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    expect(Math.hypot(next.x - before.x, next.y - before.y)).toBeLessThanOrEqual(4)
    expect(Math.hypot(next.x - before.x, next.y - before.y)).toBeGreaterThan(0)
    const remainingToBoundary = Math.max(0, firstStepDuration - useOfficeStore.getState().dashboardHistory.position_ms + 100)
    await vi.advanceTimersByTimeAsync(remainingToBoundary)
    const current = useOfficeStore.getState()
    expect(current.dashboardHistory.step).toBe(2)
    expect(current.dashboardHistory.position_ms).toBeGreaterThanOrEqual(firstStepDuration)
    const totalDuration = current.dashboardHistory.duration_ms
    current.togglePause()
    const frozen = structuredClone(useOfficeStore.getState().dashboardHistoryPresentation)
    await vi.advanceTimersByTimeAsync(5000)
    expect(useOfficeStore.getState().dashboardHistoryPresentation).toEqual(frozen)
    expect(useOfficeStore.getState().dashboardHistory).toMatchObject({ state: 'paused', duration_ms: totalDuration })
    host.send({ ...command('seek'), position_ms: current.dashboardHistory.duration_ms - 1 })
    const sought = useOfficeStore.getState()
    expect(sought.dashboardHistory).toMatchObject({ state: 'paused', step: 3, locating: true })
    expect(sought.dashboardHistory.position_ms).toBe(current.dashboardHistory.duration_ms - 1)
    expect(sought.agents['reviewer~reviewer'].atw.verdict).toBe('fail')
    expect(sought.dashboardHistoryPresentation.agents['reviewer~reviewer'].active).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    const located = structuredClone(useOfficeStore.getState().dashboardHistoryPresentation)
    expect(useOfficeStore.getState().dashboardHistory).toMatchObject({ state: 'paused', locating: false })
    await vi.advanceTimersByTimeAsync(5000)
    expect(useOfficeStore.getState().dashboardHistoryPresentation).toEqual(located)
    host.send({ ...command('seek'), position_ms: 1500 })
    expect(useOfficeStore.getState().agents['reviewer~reviewer'].atw.verdict).toBeNull()
    expect(useOfficeStore.getState().dashboardHistoryPresentation.agents['reviewer~reviewer'].active).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    // Playing seek holds target time while locating, then crosses a step boundary
    // from the current visible coordinate rather than reviving the old transition.
    useOfficeStore.getState().togglePause()
    host.send({ ...command('seek'), position_ms: firstStepDuration - 10 })
    await vi.advanceTimersByTimeAsync(500)
    const beforeBoundary = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    await vi.advanceTimersByTimeAsync(50)
    const afterBoundary = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    expect(useOfficeStore.getState().dashboardHistory.step).toBe(2)
    expect(Math.hypot(beforeBoundary.x - afterBoundary.x, beforeBoundary.y - afterBoundary.y)).toBeLessThan(4)
    host.send({ ...command('seek'), position_ms: totalDuration })
    const endSeekFrom = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    expect(endSeekFrom.x).toBe(afterBoundary.x)
    expect(endSeekFrom.y).toBe(afterBoundary.y)
    expect(useOfficeStore.getState().dashboardHistory).toMatchObject({ state: 'ended', position_ms: totalDuration })
    await vi.advanceTimersByTimeAsync(500)
    expect(useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position).toMatchObject(useOfficeStore.getState().agents[id].position)
    useOfficeStore.getState().togglePause() // replay, without remounting the characters
    await vi.advanceTimersByTimeAsync(totalDuration + 100)
    const beforeEnd = useOfficeStore.getState().dashboardHistoryPresentation.agents[id].position
    const ended = useOfficeStore.getState()
    expect(ended.dashboardHistory.state).toBe('ended')
    expect(ended.dashboardHistoryPresentation.agents[id].position.x).toBe(beforeEnd.x)
    expect(ended.dashboardHistoryPresentation.agents[id].position.y).toBe(beforeEnd.y)
    expect(ended.dashboardHistoryPresentation.agents['reviewer~reviewer'].behavior).toBe('idle')
    cleanup()
    expect(useOfficeStore.getState().dashboardHistoryPresentation).toBeNull()
  })
})
