// ─── Speech-bubble concurrency cap (PURE) ───────────────────────────────────────────────────
// Declutter (expert-panel unanimous #1): N active agents → N simultaneous speech bubbles tiled the
// top wall = the dominant visual noise. This picks at most `cap` bubbles to show at once, by
// priority, so the glance layer stays calm — WITHOUT going dead/static.
//
// HONESTY GUARANTEE: suppressing a bubble hides only TEXT, never STATUS. A suppressed agent still
// renders its status ring + name-pill color + over-head badge (blocked-reason/recurring), so a real
// block is never hidden by the cap — it's just not also shouted as a text bubble. (Mirrors the
// MEMORY rule: status visibility is the core value; the cap must not hide a blocked agent's state.)
//
// LIVELINESS: ordering is priority → recency → a TIME-ROTATED tiebreak. Real activity (distinct
// changedAt) wins by recency, so the visible set tracks "who just acted" — meaningful. But when
// priority + recency genuinely TIE (e.g. several agents holding long-lived ambient bubbles whose
// changedAt is stale), the rotation cycles which agents take the slots every `rotateMs`, so the
// office keeps "talking" in turns instead of freezing on the same low-id agents (the "looks dead"
// failure the owner flagged). Blocked/done are NOT rotated away — you always keep seeing a real block.

const BUBBLE_PRIORITY = {
  blocked: 0,
  'awaiting-approval': 0,
  done: 1,
  working: 2,
  planning: 2,
  thinking: 2,
}

export function bubblePriority(status) {
  const p = BUBBLE_PRIORITY[status]
  return p === undefined ? 3 : p
}

// Max speech bubbles visible at once. 3 = room for a blocked + a done + one ambient, which reads as
// "the office is busy and that one is stuck" without tiling the top wall. Tunable.
export const BUBBLE_VISIBLE_CAP = 3

// How often the tie-break rotation advances (ms). 2.5s reads as a calm hand-off, not a flicker.
export const BUBBLE_ROTATE_MS = 2500

const ATW_DUTY_PRIORITY = { blocked: 0, entered: 1, submitted: 2, assigned: 3, consumed: 4 }
const ATW_BUBBLE_PRIORITY = { blocked: 0, submitted: 1, entered: 2, assigned: 3, consumed: 4 }

export function atwBubbleDuty(agent) {
  const facts = agent?.atw?.duty_facts
  let primary = null
  for (const item of facts?.items ?? []) {
    if (!primary || ATW_DUTY_PRIORITY[item.phase] < ATW_DUTY_PRIORITY[primary.phase]
      || (item.phase === primary.phase && Date.parse(item.at) > Date.parse(primary.at))) primary = item
  }
  return primary ?? (facts?.total === 0 ? facts.recent : null) ?? null
}

/**
 * @param {object} agents          store agents map { [id]: { bubble, status } }
 * @param {object} externalStatus  { [id]: { status, changedAt } } (authoritative status + recency)
 * @param {number} cap             max concurrent bubbles (default BUBBLE_VISIBLE_CAP)
 * @param {number} now             Date.now() — drives the rotation tiebreak (default 0 = no rotation)
 * @param {number} rotateMs        rotation period (default BUBBLE_ROTATE_MS)
 * @param {object} options         dashboard facts, freshness and historical actors
 * @returns {Set<string>}          agent ids permitted to show their bubble this frame
 */
// AVO-159: single-entry memo. Every AgentCharacter calls this in the SAME store-write tick with
// the SAME `agents`/`externalStatus` refs and `Date.now()` values inside the same rotation epoch —
// so without a cache the full sort + new Set ran N times per write (~30fps × N while walking).
// The result is a pure function of (agents ref, externalStatus ref, cap, rotation epoch, rotateMs):
// keying on those collapses N computes into 1 per write (and 0 while idle), BEHAVIOR-IDENTICAL —
// same Set contents, same reference returned to every caller in the tick. Zustand clones agents on
// each write so the ref-key invalidates correctly; the epoch term keeps the 2.5s rotation advancing.
let _memo = null
export function selectVisibleBubbles(agents, externalStatus, cap = BUBBLE_VISIBLE_CAP, now = 0, rotateMs = BUBBLE_ROTATE_MS,
  { dashboard = false, stale = false, historyAgents = null } = {}) {
  const period = rotateMs > 0 ? rotateMs : 1
  const epoch = Math.floor(Math.max(0, now) / period)
  if (_memo && _memo.agents === agents && _memo.ext === externalStatus
      && _memo.cap === cap && _memo.epoch === epoch && _memo.rotateMs === rotateMs
      && _memo.dashboard === dashboard && _memo.stale === stale && _memo.historyAgents === historyAgents) {
    return _memo.result
  }
  const ext = externalStatus || {}
  const candidates = []
  for (const id of dashboard && stale ? [] : Object.keys(agents || {})) {
    const a = agents[id]
    if (!a) continue
    const duty = dashboard ? atwBubbleDuty(a) : null
    const hasFallback = historyAgents ? historyAgents[id]?.active : a?.bubble
    if (!duty && !hasFallback) continue
    const status = (ext[id] && ext[id].status) || a.status || 'idle'
    const changedAt = duty ? Date.parse(duty.at) || 0 : ext[id] && Number.isFinite(ext[id].changedAt) ? ext[id].changedAt : 0
    const pri = duty ? ATW_BUBBLE_PRIORITY[duty.phase] : bubblePriority(status)
    candidates.push({ id, pri, changedAt, inProgress: duty?.phase === 'entered' })
  }
  let result
  if (candidates.length === 0) {
    result = new Set()
  } else {
    // Rotated rank: cycle the id order every rotateMs so equal-priority, equal-recency candidates
    // take turns over time instead of the same low-id ones always winning. Recency still dominates.
    const ids = candidates.map((c) => c.id).sort()
    const offset = ids.length ? (epoch % ids.length) : 0   // epoch = floor(now/period)
    // Precompute id→rank once (O(n)) instead of an O(n) indexOf per comparator call (was O(n²)
    // per sort, run for every agent on every store write). Behavior-identical.
    const rankMap = new Map(ids.map((id, i) => [id, (i - offset + ids.length) % ids.length]))
    const rankOf = (id) => rankMap.get(id) ?? 0
    // tier asc → recency desc → rotated rank asc
    candidates.sort((x, y) => x.pri - y.pri || y.changedAt - x.changedAt || rankOf(x.id) - rankOf(y.id))
    const n = Math.max(0, cap)
    const inProgress = candidates.filter((candidate) => candidate.inProgress)
    if (n > 0 && inProgress.length > 0) {
      // One slot cycles through active duties ordered by their recorded event times.
      const reserved = inProgress[epoch % inProgress.length].id
      result = new Set([reserved, ...candidates.filter((candidate) => candidate.id !== reserved).slice(0, n - 1).map((c) => c.id)])
    } else {
      result = new Set(candidates.slice(0, n).map((c) => c.id))
    }
  }
  _memo = { agents, ext: externalStatus, cap, epoch, rotateMs, dashboard, stale, historyAgents, result }
  return result
}
