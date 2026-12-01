// Fixed-selection, same-origin Dashboard transport. Each mounted view owns its requests,
// timers, ordering cursor and choreography; no shared "current task" is consulted.
import { detectIntegrationConfig } from '../systems/platformDetect.js'
import { startMawChoreography, workSeatFor, restSeatFor, MAW_DESK_WORK_SEATS, isMawDeskSeat } from '../systems/mawChoreography.js'
import { loadWorkSeatCache, saveWorkSeatCache } from '../systems/mawWorkSeatCache.js'
import { createDashboardHistoryController } from './dashboardHistory.js'
import { buildHistoryPresentation, sampleHistoryPresentation, prepareHistoryTimeline } from './dashboardHistoryChoreography.js'
import { normalizeDashboardSnapshot, validateDashboardEnvelope } from './dashboardSnapshot.js'

export { validateDashboardEnvelope } from './dashboardSnapshot.js'

const POLL_MS = 2000
const REQUEST_TIMEOUT_MS = 10_000
const STALE_MS = 120_000

// Server-owned visualization error codes (dashboard.py visualization_state).
// The whitelist maps each to a precise localized message; unknown codes keep
// the safe generic read-failed text, never a raw response body.
const READ_ERROR_CODES = new Set([
  'invalid-input', 'unsupported-schema', 'corrupt-json', 'invalid-initialization',
  'input-inconsistent', 'unsafe-file-type', 'member-limit', 'payload-too-large',
])

// Compile from defaults once, independently of the currently visible live scene.
// The roster supplies coordinates only; each frame still exposes its own members.
// CR-15: cached member↔seat bindings for this [project, task] win over a fresh
// random scan, so replaying the same task keeps the established seating.
export function historyRosterFor(steps, cachedSeats = null) {
  const roster = {}
  const occupied = new Set(), resting = new Set()
  const reserved = new Map()
  const members = new Map()
  for (const step of steps) {
    for (const member of step.snapshot.members) {
      members.set(`${member.id}~${member.role}`, member)
    }
  }
  // Reserve established real desks across the entire history roster first.
  // Old floor-overflow bindings may yield only when a real desk is available.
  const returning = [...members].sort(([, a], [, b]) =>
    Number(isMawDeskSeat(cachedSeats?.get(b.id))) - Number(isMawDeskSeat(cachedSeats?.get(a.id))))
  for (const [id, member] of returning) {
    if (member.role === 'manager') continue
    const cached = cachedSeats?.get(member.id)
    if (!cached || occupied.has(`${cached.x},${cached.y}`)) continue
    if (!isMawDeskSeat(cached) && MAW_DESK_WORK_SEATS.some((desk) => !occupied.has(`${desk.x},${desk.y}`))) continue
    reserved.set(id, { ...cached })
    occupied.add(`${cached.x},${cached.y}`)
  }
  for (const step of steps) {
    for (const member of step.snapshot.members) {
      const id = `${member.id}~${member.role}`
      if (roster[id]) continue
      let workSeat
      workSeat = reserved.get(id)
      for (let i = 0; i < 50 && !workSeat; i += 1) {
        const candidate = workSeatFor(member.role, i)
        if (member.role === 'manager' || !occupied.has(`${candidate.x},${candidate.y}`)) {
          workSeat = candidate
          break
        }
      }
      workSeat ??= workSeatFor(member.role, 49)
      occupied.add(`${workSeat.x},${workSeat.y}`)
      const rest = restSeatFor(id, resting)
      resting.add(rest.index)
      roster[id] = { id, mawMember: true, position: { ...rest.seat },
        maw: { key: member.id, role: member.role, workSeat, restSeat: rest.seat } }
    }
  }
  return roster
}

export function startDashboardIntegration(store, config = detectIntegrationConfig()) {
  // Every mounted binding starts with its own observation baseline, including
  // rapid task replacements that reuse this store.
  store.setState({ agents: {}, mawMeta: null, mawHandoffMarker: null, mawHandoffFallbacks: [], dashboardHistoryPresentation: null, dashboardSync: null })
  let torn = false
  let generation = 0
  let controller = null
  let requestTimer = null
  let pollTimer = null
  let staleTimer = null
  let inFlight = null
  let lastKey = null
  let lastContent = null
  let historyEntryObserved = false
  let lastValidAt = null
  let isStale = false
  let needsRecovery = false
  let retryVersion = store.getState().dashboardRetry
  let reportedFailure = null
  let recovery = 0
  let initialized = false
  let hydration = 0
  let entryDecided = false
  let opening = 0
  function openingWasShown() {
    // Same-origin iframes share this tab's session storage. Persist only the
    // display decision, never observed execution facts or member positions.
    const key = `avo:dashboard-entry:v1:${JSON.stringify([config.project, config.task])}`
    try {
      const storage = globalThis.sessionStorage
      if (storage.getItem(key) === '1') return true
      // Mark before applying the opening: leaving midway still counts as shown.
      storage.setItem(key, '1')
    } catch {
      // Called once per mount, only after a complete pre-start observation.
      console.warn('[Dashboard] initialization:', 'session-storage-unavailable')
    }
    return false
  }
  // CR-15: one member↔seat cache per [project, task], shared by the store's
  // build-time stamp, the live choreography and the history roster so reloads
  // keep the established desks.
  const cachedWorkSeats = loadWorkSeatCache(config.project, config.task)
  const liveSeatBindings = new Map(cachedWorkSeats || [])
  store.getState().setMawWorkSeatCache?.(liveSeatBindings)
  let savedSeatSignature = null
  const persistSeatBindings = () => {
    for (const agent of Object.values(store.getState().agents)) {
      if (agent.mawMember && agent.maw?.role !== 'manager' && agent.maw?.workSeat) {
        liveSeatBindings.set(agent.maw.key, { ...agent.maw.workSeat })
      }
    }
    const signature = JSON.stringify([...liveSeatBindings].sort(([a], [b]) => a.localeCompare(b)))
    if (!liveSeatBindings.size || signature === savedSeatSignature) return
    // Accepted assignments are small and infrequent. Save before navigation can
    // destroy this iframe; ordinary unchanged polls do not write storage.
    saveWorkSeatCache(config.project, config.task, Object.fromEntries(liveSeatBindings))
    savedSeatSignature = signature
  }
  const roleResultKeys = new Map()
  let choreographyCleanup = startMawChoreography(store, { resumeCurrent: true, roleResultKeys })
  let historyToggleVersion = store.getState().dashboardHistoryToggle
  const originalPause = store.getState().isPaused
  let historyOwnsScene = false
  let historySeq = 0
  let historyPlan = null
  let historyRoster = {}
  let historyRosterRevision = null
  const history = createDashboardHistoryController({
    config,
    prepareTimeline(steps, history) {
      const revision = history.schema === 'avo.maw-history/2' ? history.revision : null
      if (!revision || historyRosterRevision !== revision) {
        // Resolve seats against all members once, so a random seek cannot move a desk.
        const rosterSteps = revision ? [{ snapshot: { members: history.roster } }] : steps
        historyRoster = historyRosterFor(rosterSteps, new Map([...(cachedWorkSeats || []), ...liveSeatBindings]))
        historyRosterRevision = revision
        for (const entry of Object.values(historyRoster)) {
          if (entry.maw.role !== 'manager') liveSeatBindings.set(entry.maw.key, { ...entry.maw.workSeat })
        }
        saveWorkSeatCache(config.project, config.task, Object.fromEntries(liveSeatBindings))
      }
      const checkpoint = revision ? { arrived: history.checkpoint_arrived, handoffs: history.checkpoint_handoffs } : null
      return prepareHistoryTimeline(steps, historyRoster, history.final_snapshot, checkpoint)
    },
    onStart() {
      historyOwnsScene = true
      generation += 1
      controller?.abort()
      clearTimeout(requestTimer)
      clearTimeout(pollTimer)
      clearTimeout(staleTimer)
      choreographyCleanup?.()
      choreographyCleanup = null
      // Only the history clock may animate the illustrative presentation.
      store.setState({ isPaused: true, handoffs: [], activeEvent: null, mawHandoffMarker: null, mawHandoffFallbacks: [] })
    },
    onFrame(snapshot, context) {
      const before = store.getState()
      const positions = Object.fromEntries(Object.entries(before.agents).map(([id, agent]) =>
        [id, before.dashboardHistoryPresentation?.agents[id]?.position || agent.position]))
      store.getState().applyMawSnapshot({ server_epoch: 0, seq: ++historySeq,
        snapshot: normalizeDashboardSnapshot(snapshot), dashboard_history: true, dashboard_duty_list: context.dutyList })
      const agents = Object.fromEntries(Object.entries(store.getState().agents).map(([id, agent]) => [id,
        historyRoster[id] ? { ...agent, maw: { ...agent.maw,
          workSeat: historyRoster[id].maw.workSeat, restSeat: historyRoster[id].maw.restSeat } } : agent]))
      store.setState({ agents })
      historyPlan = buildHistoryPresentation(context.step, store.getState().agents, positions, context)
    },
    onProgress(progress) {
      if (historyPlan) {
        const scene = sampleHistoryPresentation(historyPlan, progress, store.getState().reducedMotion)
        store.setState({ dashboardHistoryPresentation: scene })
      }
    },
    onState(value) { store.getState().setDashboardHistory(value) },
    onPause() {},
  })

  function sync(state, code = null, retrying = state === 'loading') {
    if (torn) return
    if (['error', 'missing', 'stale'].includes(state)) {
      needsRecovery = true
      // A failed observation cannot keep an old factual interaction alive.
      // Cleanup releases its participants and callbacks without changing task facts.
      const stopChoreography = choreographyCleanup
      choreographyCleanup = null
      stopChoreography?.()
      if (state === 'error' && lastValidAt != null && store.getState().mawMeta != null) {
        // Retain only this binding's trusted picture, immediately marked stale.
        // A failure cannot leave old activity or factual interactions running
        // until the longer no-response timeout expires.
        isStale = true
        store.getState().freezeMawSnapshot(code || 'read-failed')
        state = 'stale'
      }
    }
    if (['error', 'missing', 'configuration-error', 'stale'].includes(state) && code && code !== reportedFailure) {
      console.warn('[Dashboard] synchronization:', code)
      reportedFailure = code
    } else if (state === 'synced') reportedFailure = null
    store.getState().setDashboardSync({ state, code, lastValidAt, retrying })
  }
  function clearTeam() {
    store.getState().applyMawSnapshot({ server_epoch: lastKey?.[0] ?? 0, seq: lastKey?.[1] ?? 0, snapshot: null })
  }
  function armStaleTimer() {
    clearTimeout(staleTimer)
    staleTimer = setTimeout(() => {
      if (torn) return
      isStale = true
      store.getState().freezeMawSnapshot()
      sync('stale', 'client-sync-timeout', inFlight != null)
    }, STALE_MS)
  }
  function accept(envelope) {
    if (!validateDashboardEnvelope(envelope)) return false
    const { server_epoch: epoch, seq } = envelope
    const content = JSON.stringify(envelope.snapshot)
    if (lastKey && (epoch < lastKey[0] || (epoch === lastKey[0] && seq < lastKey[1]))) return false
    if (lastKey && epoch === lastKey[0] && seq === lastKey[1]) {
      if (content !== lastContent) return false
      if (isStale) sync('stale', store.getState().dashboardSync?.code)
      return true
    }
    const newEpoch = lastKey && epoch !== lastKey[0]
    lastKey = [epoch, seq]
    lastContent = content
    const snapshot = normalizeDashboardSnapshot(envelope.snapshot)
    if (snapshot?.quality === 'stale') {
      isStale = true
      const code = READ_ERROR_CODES.has(snapshot.quality_detail) ? snapshot.quality_detail : 'source-stale'
      sync('stale', code)
      store.getState().freezeMawSnapshot(code)
      return true
    }
    const firstHistoryObservation = snapshot != null && !historyEntryObserved
    if (snapshot != null) historyEntryObserved = true
    lastValidAt = Date.now()
    // Recovery is a baseline of the currently observed facts, never replay of unobserved work.
    const recovering = needsRecovery || isStale || newEpoch
    if (recovering) recovery += 1
    needsRecovery = false
    const hasMembers = snapshot?.members?.length > 0
    const complete = hasMembers && snapshot.quality === 'ok'
    // The first determinate runtime observation owns this mount's entry choice.
    // Unknown/legacy observations may establish a current-state baseline, but
    // assignment transitions and later start facts never replay an opening.
    let startsOpening = false
    let baselinesEntry = false
    if (!entryDecided && hasMembers) {
      if (snapshot.terminal != null || snapshot.execution_state === 'started') {
        entryDecided = true
        // An earlier unknown observation cannot baseline relationships that
        // only become readable with this first determinate running state.
        baselinesEntry = true
      }
      else if (complete && snapshot.execution_state === 'not-started') {
        entryDecided = true
        if (openingWasShown()) baselinesEntry = true
        else {
          startsOpening = true
          opening += 1
        }
      }
    }
    if (hasMembers && !startsOpening && (!initialized || baselinesEntry)) hydration += 1
    if (hasMembers) initialized = true
    // Reconnect before applying the fresh baseline, so only a genuinely new
    // first-entry marker may open; an interrupted old opening cannot replay.
    choreographyCleanup ??= startMawChoreography(store, { resumeCurrent: true, roleResultKeys })
    store.getState().applyMawSnapshot({ ...envelope, snapshot, dashboard_recovery: recovery,
      dashboard_hydration: hydration, dashboard_opening: opening })
    persistSeatBindings()
    isStale = false
    armStaleTimer()
    sync('synced')
    // Automatic playback is a page-entry behavior only. A later terminal
    // transition in this still-mounted live view must leave CR-8 roaming in charge.
    history.onTerminal(snapshot?.terminal, firstHistoryObservation)
    return true
  }

  async function request() {
    if (torn || config.error || history.isActive() || inFlight) return inFlight
    clearTimeout(pollTimer)
    const mine = ++generation
    controller = new AbortController()
    const activeController = controller
    const previous = store.getState().dashboardSync
    // Background reads keep the last observed result visible until a new one
    // arrives. A recovery request disables Retry without hiding its failure.
    if (!previous) sync('loading')
    else if (['error', 'missing', 'stale'].includes(previous.state)) sync(previous.state, previous.code, true)
    inFlight = Promise.resolve().then(async () => {
      if (torn || mine !== generation) return
      try {
        const response = await Promise.race([
          (async () => {
            const res = await fetch(`/api/visualization/state?${new URLSearchParams({ project: config.project, task: config.task })}`, {
              signal: activeController.signal, headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin',
            })
            return { status: res.status, ok: res.ok, body: await res.json() }
          })(),
          new Promise((_, reject) => {
            requestTimer = setTimeout(() => {
              activeController.abort()
              reject(new Error('request-timeout'))
            }, REQUEST_TIMEOUT_MS)
          }),
        ])
        if (torn || mine !== generation || activeController.signal.aborted) return
        if (!response.ok || response.body?.ok !== true) {
          if (response.status === 404 || response.status === 410) {
            clearTeam()
            clearTimeout(staleTimer)
            sync('missing', ['project-not-found', 'project-not-registered'].includes(response.body?.error?.code) ? 'project-not-found' : 'task-not-found')
          } else {
            const code = response.body?.error?.code
            sync(isStale ? 'stale' : 'error', READ_ERROR_CODES.has(code) ? code : 'read-failed')
          }
          return
        }
        if (!accept(response.body.data)) sync(isStale ? 'stale' : 'error', 'invalid-snapshot')
      } catch (error) {
        if (torn || mine !== generation) return
        // sync publishes the production UI state and a bounded diagnostic code, never a response body.
        sync(isStale ? 'stale' : 'error', error?.message === 'request-timeout' ? 'request-timeout' : 'read-failed')
      } finally {
        clearTimeout(requestTimer)
        if (mine === generation) {
          inFlight = null
          controller = null
          if (!torn) pollTimer = setTimeout(request, POLL_MS)
        }
      }
    })
    return inFlight
  }

  const unsubscribe = store.subscribe(() => {
    const state = store.getState()
    if (state.dashboardHistoryToggle !== historyToggleVersion) {
      historyToggleVersion = state.dashboardHistoryToggle
      history.toggle()
    }
    const next = state.dashboardRetry
    if (next === retryVersion) return
    retryVersion = next
    request()
  })
  if (config.error || !config.project?.trim() || !config.task?.trim()) {
    clearTeam()
    sync('configuration-error', config.error || (!config.project?.trim() ? 'missing-project' : 'missing-task'))
  } else {
    armStaleTimer()
    request()
  }
  return () => {
    torn = true
    generation += 1
    controller?.abort()
    clearTimeout(requestTimer)
    clearTimeout(pollTimer)
    clearTimeout(staleTimer)
    unsubscribe()
    history.destroy()
    choreographyCleanup?.()
    historyPlan = null
    historyRoster = {}
    if (historyOwnsScene) store.setState({ isPaused: originalPause, dashboardHistory: null, dashboardHistoryPresentation: null })
  }
}
