import { newestRecordedDuties, recordedDutyUpdates, validateDashboardSnapshot } from './dashboardSnapshot.js'
import { HISTORY_MAX_OPENING_MS, HISTORY_MAX_STEP_MS, HISTORY_MAX_TOTAL_MS } from './dashboardHistoryChoreography.js'
import { historyPageStart, restoreHistoryPage, validateHistoryMetadata, validHistoryStep } from './dashboardHistoryPages.js'

export const HISTORY_STEP_MS = 4000
export const HISTORY_SEEK_MS = 500
const STEP_MS = HISTORY_STEP_MS
const TICK_MS = 50
const REQUEST_TIMEOUT_MS = 10_000
const MAX_HISTORY_BYTES = 1024 * 1024
const PAGE_CACHE_SIZE = 3
const TERMINALS = ['cancelled', 'completed', 'completed-with-findings']
const COMPLETED = ['completed', 'completed-with-findings']
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max
const WARNING_MESSAGES = {
  'terminal-conflict': '终局记录冲突，已禁用历史播放',
  'playable-history-unavailable': '没有可播放的已记录里程碑',
  'recorded-time-unavailable': '部分记录的时间未记录',
  'operation-history-unavailable': '事务历史未记录，仅回顾已有任务结果',
  'operation-history-incomplete': '事务历史不完整',
  'operation-record-invalid': '部分事务记录损坏或不可校验，已跳过',
  'task-record-invalid': '部分任务记录损坏，已跳过',
  'task-reference-cycle': '任务关联形成循环，已保留可校验记录',
  'task-reference-missing': '部分任务关联缺失',
  'current-input-incomplete': '当前记录读取不完整',
  'operation-input-limit': '事务记录超出读取上限',
  'task-input-limit': '任务记录超出读取上限',
  'milestone-output-limit': '里程碑超出显示上限',
  'response-size-limit': '历史内容超出响应上限',
  'history-animation-incomplete': '部分交接动画无法完整编排，已保留中性记录回顾',
}
const ERROR_MESSAGES = {
  'history-too-large': '历史响应超出大小上限',
  'history-timeout': '历史读取超时，请重试',
  'invalid-history': '历史数据无法校验，已停止播放',
  'history-read-failed': '历史读取失败，请重试',
  'history-timeline-invalid': '历史动画时轴无法校验，已停止播放',
}

async function readHistoryBody(response) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (declared > MAX_HISTORY_BYTES) throw new Error('history-too-large')
  if (response.body?.getReader) {
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_HISTORY_BYTES) {
        await reader.cancel()
        throw new Error('history-too-large')
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return new TextDecoder().decode(bytes)
  }
  const body = await response.text()
  if (new TextEncoder().encode(body).byteLength > MAX_HISTORY_BYTES) throw new Error('history-too-large')
  return body
}

async function fetchHistory(config, controller, query) {
  const params = new URLSearchParams({ project: config.project, task: config.task, version: '2', ...query })
  let timeout
  let abort
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(`/api/visualization/history?${params}`, {
          signal: controller.signal, headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin',
        })
        const payload = JSON.parse(await readHistoryBody(response))
        if (!response.ok || payload?.ok !== true) throw new Error('history-read-failed')
        return payload.data
      })(),
      new Promise((_, reject) => {
        abort = () => reject(new Error('history-read-failed'))
        controller.signal.addEventListener('abort', abort, { once: true })
        timeout = setTimeout(() => {
          reject(new Error('history-timeout'))
          controller.abort()
        }, REQUEST_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timeout)
    controller.signal.removeEventListener('abort', abort)
  }
}

export function validateDashboardHistory(data, binding) {
  if (!object(data) || data.schema !== 'avo.maw-history/1'
    || data.project !== binding.project || data.task !== binding.task
    || (data.terminal !== null && !TERMINALS.includes(data.terminal))
    || typeof data.eligible !== 'boolean' || typeof data.complete !== 'boolean'
    || !Array.isArray(data.warnings) || data.warnings.length > 200 || data.warnings.some((v) => !text(v, 1000))
    || !Array.isArray(data.steps) || data.steps.length > 200
    || !validateDashboardSnapshot(data.final_snapshot)) return false
  const seen = new Set()
  for (const step of data.steps) {
    if (!validHistoryStep(step) || seen.has(step.id) || !validateDashboardSnapshot(step.snapshot)) return false
    seen.add(step.id)
  }
  return (!data.eligible || (COMPLETED.includes(data.terminal)
    && data.final_snapshot?.terminal === data.terminal))
    && new TextEncoder().encode(JSON.stringify(data)).byteLength <= MAX_HISTORY_BYTES
}

// One iframe clock owns both the recorded timeline and its illustrative presentation.
// Position is presentation time, never a claim about the duration of recorded work.
export function createDashboardHistoryController({ config, onStart, onFrame, onState, onPause,
  onProgress = () => {},
  prepareTimeline = (steps) => ({ plans: steps.map(() => null), starts: steps.map((_, i) => i * STEP_MS), duration_ms: steps.length * STEP_MS }),
  scope = typeof window === 'undefined' ? null : window }) {
  let torn = false
  let requestGeneration = 0
  let controller = null
  let timer = null
  let data = null
  let dutySteps = []
  let timeline = null
  let metadata = null
  let pageStart = 0
  let pendingMove = null
  const pages = new Map()
  const pageRequests = new Map()
  let state = 'live'
  let index = -1
  let position = 0
  let lastTick = 0
  let locating = false
  let locatingElapsed = 0
  let allowPausedLocation = false
  let lastPublishedAt = -Infinity
  let autoAttempted = false
  let inFlight = null
  let current = { state, step: 0, total: 0, position_ms: 0, duration_ms: 0, complete: true, message: null, code: null, label: null, recorded_at: null }
  const origin = scope?.location?.origin
  const rafClock = typeof scope?.requestAnimationFrame === 'function'
  const pausedAnimations = new Set()
  const total = () => metadata?.total ?? data?.steps.length ?? 0
  const ordinal = () => index < 0 ? -1 : pageStart + index
  const duration = () => timeline?.duration_ms ?? (data?.steps.length || 0) * STEP_MS
  const stepStart = () => timeline?.starts[index] || 0
  const stepDuration = () => timeline?.plans[index]?.duration_ms || STEP_MS
  function stepIndex(positionMs) {
    let next = 0
    while (next + 1 < (timeline?.starts.length || 0) && timeline.starts[next + 1] <= positionMs) next += 1
    return Math.min((data?.steps.length || 0) - 1, next)
  }
  function prepare(history) {
    const steps = history.steps
    const compiled = prepareTimeline(steps, history)
    if (!compiled || !Array.isArray(compiled.plans) || !Array.isArray(compiled.starts)
      || compiled.plans.length !== steps.length || compiled.starts.length !== steps.length
      || !Number.isSafeInteger(compiled.duration_ms) || (!metadata && compiled.duration_ms > HISTORY_MAX_TOTAL_MS)) {
      throw new Error('history-timeline-invalid')
    }
    let accumulated = 0
    for (let i = 0; i < steps.length; i += 1) {
      const plan = compiled.plans[i]
      const ms = plan?.duration_ms ?? STEP_MS
      const maxStep = plan?.opening ? HISTORY_MAX_OPENING_MS : HISTORY_MAX_STEP_MS
      if (compiled.starts[i] !== accumulated || !Number.isSafeInteger(ms) || ms < STEP_MS || ms > maxStep) throw new Error('history-timeline-invalid')
      accumulated += ms
    }
    if (accumulated !== compiled.duration_ms) throw new Error('history-timeline-invalid')
    return compiled
  }

  function publish(next, code = null, force = true) {
    if (torn) return
    state = next
    const step = data?.steps[index]
    const record = data ?? metadata
    current = { state, step: ordinal() + 1, total: total(), ...(metadata && { timebase: 'step' }),
      position_ms: position, duration_ms: duration(), locating,
      step_start_ms: stepStart(), step_duration_ms: stepDuration(),
      step_elapsed_ms: index < 0 ? 0 : Math.min(stepDuration(), position - stepStart()),
      complete: record?.complete ?? true,
      code, label: step?.label || null, recorded_at: step?.recorded_at ?? null,
      message: ERROR_MESSAGES[code] || (record ? ['任务记录回顾 · 非实时', locating && state === 'paused' ? '暂停定位中' : null, step?.label,
        step ? (step.recorded_at || '时间未记录') : null,
        record.complete ? null : '历史不完整', ...(record.warnings || []).map((warning) => WARNING_MESSAGES[warning] || '部分历史记录不可用')]
        .filter(Boolean).join(' · ').slice(0, 2048) : null) }
    if (next === 'unavailable' && !total() && !record?.warnings?.length) current.message = '没有可播放的已记录里程碑'
    onProgress({ ...current, step_index: ordinal(),
      transition_elapsed_ms: locatingElapsed, transition_duration_ms: locating ? HISTORY_SEEK_MS : 0 })
    // Presentation samples every animation frame; parent controls and announcements
    // are throttled to 20Hz from that same clock, never a second timing source.
    if (force || Date.now() - lastPublishedAt >= TICK_MS || state === 'ended') {
      lastPublishedAt = Date.now()
      onState(current)
      if (origin && scope?.parent && scope.parent !== scope) {
        scope.parent.postMessage({ schema: 'avo.dashboard.history-state/1', project: config.project, task: config.task, ...current }, origin)
      }
    }
  }
  function stopClock() {
    if (rafClock) scope.cancelAnimationFrame?.(timer)
    else clearTimeout(timer)
    timer = null
  }
  function animationPause(paused) {
    onPause?.(paused)
    // pauseAnimations freezes the root SVG document time, including newly mounted SMIL.
    for (const svg of scope?.document?.querySelectorAll?.('svg') || []) {
      if (paused) svg.pauseAnimations?.()
      else svg.unpauseAnimations?.()
    }
    if (paused) {
      for (const animation of scope?.document?.getAnimations?.() || []) {
        if (animation.playState !== 'running') continue
        animation.pause?.()
        pausedAnimations.add(animation)
      }
    } else {
      for (const animation of pausedAnimations) animation.play?.()
      pausedAnimations.clear()
    }
  }
  function frame(reason) {
    index = stepIndex(position)
    const step = position === duration() && data.final_snapshot ? { ...data.steps[index], snapshot: data.final_snapshot,
      cue: { actor_member_id: null, activity: 'terminal', task: null, related_member_ids: [] } } : data.steps[index]
    const feed = data.duty_feed
    if (metadata) {
      onFrame(step.snapshot, { step, index: ordinal(), position_ms: position, reason, plan: timeline.plans[index],
        step_start_ms: stepStart(), step_duration_ms: stepDuration(),
        dutyList: { coverage: feed.coverage, rows: [], revision: metadata.revision, step: ordinal(), recordedAt: step.recorded_at } })
      return
    }
    const duties = new Map()
    let coverage = feed?.version === 1 && ['complete', 'partial'].includes(feed.coverage) ? feed.coverage : null
    for (let i = 0; i <= index; i++) {
      if (!coverage) break
      const updates = dutySteps[i]
      if (updates === false) coverage = 'partial'
      if (!updates) continue
      for (const duty of updates) duties.set(duty.id, duty)
    }
    onFrame(step.snapshot,
      { step, index, position_ms: position, reason, plan: timeline.plans[index],
        step_start_ms: stepStart(), step_duration_ms: stepDuration(),
        dutyList: coverage ? { coverage, rows: newestRecordedDuties([...duties.values()]) } : null })
  }
  function advance(now) {
    let elapsed = Math.max(0, now - lastTick)
    lastTick = now
    if (locating && (state === 'playing' || allowPausedLocation)) {
      const consumed = Math.min(elapsed, HISTORY_SEEK_MS - locatingElapsed)
      locatingElapsed += consumed
      elapsed -= consumed
      if (locatingElapsed === HISTORY_SEEK_MS) {
        locating = false
        allowPausedLocation = false
      }
    }
    if (state === 'playing' && !locating) {
      const previous = index
      position = Math.min(duration(), position + elapsed)
      const next = stepIndex(position)
      if (next !== previous) frame('step')
      if (position === duration()) {
        if (metadata && pageStart + data.steps.length < metadata.total) {
          moveToPage(pageStart + data.steps.length, 'step')
          return
        }
        frame('end')
        state = 'ended'
        animationPause(true)
      }
    }
  }
  function arm() {
    stopClock()
    if (torn || pendingMove || (state !== 'playing' && !(locating && allowPausedLocation))) return
    const tick = () => {
      if (torn) return
      const wasLocating = locating
      advance(Date.now())
      publish(state, null, wasLocating && !locating)
      arm()
    }
    timer = rafClock ? scope.requestAnimationFrame(tick) : setTimeout(tick, TICK_MS)
  }
  function pageAt(start) {
    const cached = pages.get(start)
    if (cached) {
      pages.delete(start)
      pages.set(start, cached)
    }
    return cached
  }
  function loadPage(start) {
    const cached = pageAt(start)
    if (cached) return Promise.resolve(cached)
    const existing = pageRequests.get(start)
    if (existing) return existing.request
    const binding = metadata
    const abort = new AbortController()
    const request = fetchHistory(config, abort, { revision: binding.revision, start })
      .then((raw) => {
        if (abort.signal.aborted || torn || metadata !== binding) return null
        const page = restoreHistoryPage(raw, binding, start)
        if (!page) throw new Error('invalid-history')
        pages.set(start, page)
        if (pages.size > PAGE_CACHE_SIZE) pages.delete(pages.keys().next().value)
        return page
      })
      .finally(() => {
        if (pageRequests.get(start)?.abort === abort) pageRequests.delete(start)
      })
    pageRequests.set(start, { abort, request })
    return request
  }
  function cancelPages(keep = -1) {
    for (const [start, entry] of pageRequests) {
      if (start === keep) continue
      pageRequests.delete(start)
      entry.abort.abort()
    }
  }
  function errorCode(error) {
    return Object.hasOwn(ERROR_MESSAGES, error?.message) ? error.message : 'history-read-failed'
  }
  function adoptPage(page, start, target, reason, resume) {
    if (!data || start !== pageStart) {
      const compiled = prepare(page)
      const warnings = [...new Set([...page.warnings, ...(compiled.warnings || [])])]
      data = { ...page, warnings, complete: page.complete && !(compiled.warnings?.length) }
      timeline = compiled
      pageStart = start
    }
    const end = reason === 'seek' && target === metadata.total - 1
    position = end ? duration() : timeline.starts[target - start]
    state = end ? 'ended' : resume ? 'playing' : 'paused'
    locating = !end && reason === 'seek'
    locatingElapsed = 0
    allowPausedLocation = locating && !resume
    lastTick = Date.now()
    frame(end ? 'end' : reason)
    publish(state)
    animationPause(state !== 'playing')
    arm()
    const next = start + page.steps.length
    if (next < metadata.total) loadPage(next).catch(() => {
      // A failed prefetch is retried if playback or a seek actually needs the page.
    })
  }
  function moveToPage(target, reason, resume = state === 'playing') {
    const start = historyPageStart(metadata, target)
    const move = { resume }
    pendingMove = move
    stopClock()
    cancelPages(start)
    const showError = (error) => {
      animationPause(true)
      publish('error', errorCode(error))
    }
    const apply = (page) => {
      if (pendingMove !== move || torn || !page) return
      pendingMove = null
      try { adoptPage(page, start, target, reason, move.resume) } catch (error) { showError(error) }
    }
    const fail = (error) => {
      if (pendingMove !== move || torn) return
      pendingMove = null
      showError(error)
    }
    const cached = pageAt(start)
    if (cached) apply(cached)
    else loadPage(start).then(apply, fail)
  }
  function restart() {
    if (metadata?.eligible && !torn) {
      moveToPage(0, 'restart', true)
      return
    }
    if (!data?.eligible || !data.steps.length || torn) return
    stopClock()
    position = 0
    locating = false
    locatingElapsed = 0
    allowPausedLocation = false
    lastTick = Date.now()
    frame('restart')
    publish('playing')
    animationPause(false)
    arm()
  }
  function seek(nextPosition) {
    if (metadata) return false
    if (torn || !data?.eligible || !data.steps.length || !Number.isSafeInteger(nextPosition)
      || nextPosition < 0 || nextPosition > duration() || !['playing', 'paused', 'ended'].includes(state)) return false
    stopClock()
    const wasPlaying = state === 'playing'
    if (wasPlaying) advance(Date.now())
    position = nextPosition
    state = wasPlaying ? (position === duration() ? 'ended' : 'playing') : 'paused'
    locating = true
    locatingElapsed = 0
    allowPausedLocation = state !== 'playing'
    lastTick = Date.now()
    frame('seek')
    publish(state)
    animationPause(state !== 'playing')
    arm()
    return true
  }
  function seekStep(target) {
    if (torn || !metadata?.eligible || !Number.isSafeInteger(target) || target < 0 || target >= metadata.total
      || !['playing', 'paused', 'ended'].includes(state)) return false
    moveToPage(target, 'seek')
    return true
  }
  async function request() {
    if (torn || inFlight) return inFlight
    if (config.error || !config.project?.trim() || !config.task?.trim()) return
    const mine = ++requestGeneration
    controller = new AbortController()
    const activeController = controller
    data = null
    dutySteps = []
    timeline = null
    metadata = null
    pendingMove = null
    cancelPages()
    pages.clear()
    pageStart = 0
    index = -1
    position = 0
    publish('loading')
    inFlight = (async () => {
      try {
        const history = await fetchHistory(config, activeController)
        if (torn || mine !== requestGeneration || activeController.signal.aborted) return
        if (history?.schema === 'avo.maw-history/2') {
          if (!validateHistoryMetadata(history, config)) throw new Error('invalid-history')
          metadata = history
          if (!history.eligible) {
            publish('unavailable', 'history-unavailable')
            return
          }
          const first = await loadPage(0)
          if (!first || torn || mine !== requestGeneration) return
          adoptFirstPage(first)
          return
        }
        if (!validateDashboardHistory(history, config)) throw new Error('invalid-history')
        if (!history.eligible || !history.steps.length) {
          data = history
          publish('unavailable', 'history-unavailable')
          return
        }
        timeline = prepare(history)
        const warnings = [...new Set([...history.warnings, ...(timeline.warnings || [])])]
        data = { ...history, complete: history.complete && !(timeline.warnings?.length), warnings }
        dutySteps = history.steps.map(recordedDutyUpdates)
        onStart()
        restart()
      } catch (error) {
        activeController.abort()
        if (!torn && mine === requestGeneration) publish('error', errorCode(error))
      } finally {
        if (mine === requestGeneration) { controller = null; inFlight = null }
      }
    })()
    return inFlight
  }
  function adoptFirstPage(page) {
    const compiled = prepare(page)
    // Take ownership only after both the first page and its playback plan validate.
    const warnings = [...new Set([...page.warnings, ...(compiled.warnings || [])])]
    data = { ...page, warnings, complete: page.complete && !(compiled.warnings?.length) }
    timeline = compiled
    onStart()
    adoptPage(data, 0, 0, 'restart', true)
  }
  function toggle() {
    if (torn) return
    if (pendingMove) {
      pendingMove.resume = !pendingMove.resume
      allowPausedLocation = false
      animationPause(!pendingMove.resume)
      publish(pendingMove.resume ? 'playing' : 'paused')
      return
    }
    if (state === 'playing') {
      advance(Date.now())
      stopClock()
      if (state === 'ended') { publish('ended'); return }
      if (pendingMove) pendingMove.resume = false
      allowPausedLocation = false // ordinary pause never continues a positioning motion
      publish('paused')
      animationPause(true)
    } else if (state === 'paused') {
      lastTick = Date.now()
      publish('playing')
      animationPause(false)
      arm()
    } else if (state === 'ended') restart()
    else if (state !== 'loading') request()
  }
  function receive(event) {
    if (!origin || event.origin !== origin || event.source !== scope.parent || event.source === scope) return
    const command = event.data
    if (!object(command) || command.schema !== 'avo.dashboard.history-command/1'
      || command.project !== config.project || command.task !== config.task) return
    if (command.command === 'toggle') toggle()
    else if (command.command === 'seek') {
      if (metadata) seekStep(command.step_index)
      else seek(command.position_ms)
    }
    else if (command.command === 'restart') { if (data?.eligible) restart() }
    else if (command.command === 'status') publish(state, current.code)
  }
  scope?.addEventListener?.('message', receive)
  publish('live')
  return {
    onTerminal(terminal, firstObservation = false) {
      if (firstObservation && !autoAttempted && COMPLETED.includes(terminal)) {
        autoAttempted = true
        request()
      }
    },
    toggle, restart, seek, seekStep,
    isActive: () => (metadata !== null && data !== null) || ['playing', 'paused', 'ended'].includes(state),
    destroy() {
      torn = true
      requestGeneration += 1
      controller?.abort()
      cancelPages()
      pages.clear()
      stopClock()
      scope?.removeEventListener?.('message', receive)
      for (const svg of scope?.document?.querySelectorAll?.('svg') || []) svg.unpauseAnimations?.()
      for (const animation of pausedAnimations) animation.play?.()
      pausedAnimations.clear()
    },
  }
}
