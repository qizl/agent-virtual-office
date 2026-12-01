// Shared boundary validation for live observations and recorded history frames.
const MAX_SNAPSHOT_BYTES = 16384
const ROLES = ['decision-maker', 'executor', 'manager', 'reviewer']
const STATUSES = ['awaiting-approval', 'blocked', 'done', 'idle', 'planning', 'working']
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const integer = (v) => Number.isSafeInteger(v) && v >= 0
const nullableString = (v, max) => v == null || (typeof v === 'string' && v.length <= max)
const nullableEnum = (v, allowed) => v == null || allowed.includes(v)
const TASK_KINDS = ['aggregate-review', 'dev', 'plan-review', 'review']
const TASK_REF = /^(decision-maker|executor|reviewer)-[0-9]+\/task-([0-9]{3,})\.json$/
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
const taskRef = (value) => typeof value === 'string' && value.length <= 128 && TASK_REF.test(value)
const opaqueId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const roleRecordId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
const RECORDED_TIME = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/
const allowedKeys = (value, keys) => object(value) && Object.keys(value).every((key) => keys.includes(key))
const DUTY_PHASES = ['assigned', 'entered', 'submitted', 'consumed', 'blocked']
const MAX_DUTY_ITEMS = 3
const MAX_ROLE_HANDOFFS = 16
const MAX_ACTIVE_DUTY_IDS = 200
export const DASHBOARD_ACTIVITY_LIMIT = 20
const recordedDutyStatuses = [...DUTY_PHASES, 'superseded', 'skipped']
const activityRoleId = /^(decision-maker|executor|manager|reviewer)-[1-9][0-9]*$/

/** Compare producer timestamps without rounding their recorded microseconds. */
export function recordedTimeMicros(value) {
  if (typeof value !== 'string' || value.length > 40) return null
  const parts = RECORDED_TIME.exec(value)
  if (!parts) return null
  const [, wholeSecond, fraction = '', offset] = parts
  const wallTime = Date.parse(wholeSecond + 'Z')
  const epoch = Date.parse(wholeSecond + offset)
  if (!Number.isFinite(wallTime) || !Number.isFinite(epoch)
    || new Date(wallTime).toISOString().slice(0, 19) !== wholeSecond) return null
  return BigInt(epoch) * 1000n + BigInt(fraction.padEnd(6, '0'))
}

function validRecordedDuty(row, cutoff = null) {
  if (!allowedKeys(row, ['id', 'seq', 'work_title', 'actor_member_id', 'status', 'created_at', 'updated_at', 'verdict'])
    || !roleRecordId(row.id) || !Number.isSafeInteger(row.seq) || row.seq <= 0
    || typeof row.work_title !== 'string' || !row.work_title.trim() || row.work_title.length > 180
    || [...row.work_title].length > 90
    || typeof row.actor_member_id !== 'string' || row.actor_member_id.length > 64 || !activityRoleId.test(row.actor_member_id)
    || !recordedDutyStatuses.includes(row.status)
    || (row.verdict !== undefined && !['pass', 'fail'].includes(row.verdict))) return false
  const created = recordedTimeMicros(row.created_at)
  const updated = row.updated_at === undefined ? created : recordedTimeMicros(row.updated_at)
  return created !== null && updated !== null && updated >= created && (cutoff === null || updated <= cutoff)
}

export function newestRecordedDuties(rows) {
  return rows.map((row) => ({ row, at: recordedTimeMicros(row.created_at) }))
    .sort((a, b) => a.at === b.at ? b.row.seq - a.row.seq : a.at > b.at ? -1 : 1)
    .map(({ row }) => row)
}

export function normalizeActivityPage(page, binding, before) {
  const history = binding.history
  const keys = ['project', 'task', 'version', 'coverage', 'revision', 'rows', 'next_before']
  if (history) keys.push('step', 'member')
  if (!exactKeys(page, keys)
    || page.project !== binding.project || page.task !== binding.task || page.version !== 1
    || !['complete', 'partial'].includes(page.coverage)
    || !Array.isArray(page.rows)
    || page.rows.length > DASHBOARD_ACTIVITY_LIMIT || page.rows.some((row) => row?.id === before)) return null
  if (history) {
    if (!/^[a-f0-9]{64}$/.test(page.revision) || page.revision !== history.revision
      || !integer(page.step) || page.step !== history.step || page.member !== history.member) return null
  } else if (page.revision !== null && !integer(page.revision)) return null
  const next = page.next_before
  if (next !== null && (!roleRecordId(next) || next !== page.rows.at(-1)?.id)) return null

  const ids = new Map()
  for (const row of page.rows) {
    if (roleRecordId(row?.id)) ids.set(row.id, (ids.get(row.id) ?? 0) + 1)
  }
  const cutoff = history ? recordedTimeMicros(history.recordedAt) : null
  const rows = page.rows.filter((row) => validRecordedDuty(row, cutoff) && ids.get(row.id) === 1
    && (!history?.member || (row.actor_member_id === history.member && ['consumed', 'superseded', 'skipped'].includes(row.status))))
  return { rows: newestRecordedDuties(rows), coverage: rows.length === page.rows.length ? page.coverage : 'partial',
    revision: page.revision, next }
}

export function recordedDutyUpdates(step) {
  if (!Object.hasOwn(step, 'duty_updates')) return null
  const recorded = recordedTimeMicros(step.recorded_at)
  const rows = step.duty_updates
  if (!Array.isArray(rows) || rows.length > 2 || recorded === null || step.kind === 'final-snapshot'
    || rows.some((row) => !validRecordedDuty(row, recorded))
    || new Set(rows.map((row) => row.id)).size !== rows.length) return false
  return rows
}

function validDutyFact(item) {
  if (!allowedKeys(item, ['title', 'phase', 'at', 'verdict', 'consumed_at'])
    || (item.title !== undefined && (typeof item.title !== 'string'
      || item.title.length > 180 || [...item.title].length > 90))
    || !DUTY_PHASES.includes(item.phase)
    || (item.verdict !== undefined && !['pass', 'fail'].includes(item.verdict))) return false
  const at = recordedTimeMicros(item.at)
  const received = item.consumed_at === undefined ? at : recordedTimeMicros(item.consumed_at)
  return at !== null && received !== null && received >= at
}

function normalizeDutyFact(fact, reference) {
  const { title, ...details } = fact
  const normalized = title?.trim() ? fact : details
  if (!exactKeys(reference, ['id', 'seq']) || !roleRecordId(reference.id)
    || !Number.isSafeInteger(reference.seq) || reference.seq < 1) return normalized
  return { ...normalized, id: reference.id, seq: reference.seq }
}

function normalizeDutyFacts(facts, references) {
  if (!allowedKeys(facts, ['total', 'items', 'recent']) || !integer(facts.total)
    || !Array.isArray(facts.items) || facts.items.length > Math.min(facts.total, MAX_DUTY_ITEMS)) return null
  const refs = allowedKeys(references, ['items', 'recent']) && Array.isArray(references.items)
    && references.items.length === facts.items.length ? references : null
  const recent = validDutyFact(facts.recent) && facts.recent.consumed_at !== undefined ? facts.recent : null
  const items = facts.items.flatMap((item, index) => validDutyFact(item) ? [normalizeDutyFact(item, refs?.items[index])] : [])
  return { total: facts.total, items, ...(recent && { recent: normalizeDutyFact(recent, refs?.recent) }) }
}

/** The /7 producer proves assignment and operation ownership. The consumer fences its shape and roster. */
export function validateRoleHandoff(event, members) {
  if (!allowedKeys(event, ['result_id', 'duty_id', 'sender_member_id', 'recipient_member_id', 'submitted_at', 'consumed_at'])
    || !roleRecordId(event.result_id) || !roleRecordId(event.duty_id)
    || event.sender_member_id === event.recipient_member_id) return false
  const submitted = recordedTimeMicros(event.submitted_at)
  const consumed = event.consumed_at === undefined ? submitted : recordedTimeMicros(event.consumed_at)
  if (submitted === null || consumed === null || consumed < submitted) return false
  return members.some((member) => member.id === event.sender_member_id && member.role !== 'manager')
    && members.some((member) => member.id === event.recipient_member_id && member.role === 'manager')
}

function normalizeRoleHandoffs(window, members, sampledAt) {
  if (!allowedKeys(window, ['version', 'coverage', 'events', 'active_duty_ids']) || window.version !== 1
    || !['complete', 'partial'].includes(window.coverage) || !Array.isArray(window.events)
    || window.events.length > MAX_ROLE_HANDOFFS) return { version: 1, coverage: 'partial', events: [] }
  const active = window.active_duty_ids
  const hasCompleteDutyIds = Array.isArray(active) && active.length <= MAX_ACTIVE_DUTY_IDS
    && active.every(roleRecordId) && new Set(active).size === active.length
  const activeIds = hasCompleteDutyIds ? new Set(active) : null
  const counts = new Map()
  for (const event of window.events) {
    if (roleRecordId(event?.result_id)) counts.set(event.result_id, (counts.get(event.result_id) || 0) + 1)
  }
  // sampled_at is the floor of the observation's milliseconds.
  const sampleEnd = (BigInt(sampledAt) + 1n) * 1000n
  const events = window.events.filter((event) => validateRoleHandoff(event, members)
    && counts.get(event.result_id) === 1 && (!activeIds || activeIds.has(event.duty_id))
    && recordedTimeMicros(event.consumed_at ?? event.submitted_at) < sampleEnd)
  const complete = window.coverage === 'complete' && events.length === window.events.length
    && (active === undefined || hasCompleteDutyIds)
  return { version: 1, coverage: complete ? 'complete' : 'partial', events,
    ...(hasCompleteDutyIds && { active_duty_ids: active }) }
}

/** Optional extensions are normalized separately so older and partially valid frames remain usable. */
export function normalizeDashboardSnapshot(snapshot) {
  if (!snapshot) return snapshot
  const hasDutyFacts = snapshot.members.some((member) => Object.hasOwn(member, 'duty_facts'))
  const hasRoleHandoffs = Object.hasOwn(snapshot, 'role_handoffs')
  if (!hasDutyFacts && !hasRoleHandoffs) return snapshot
  const normalized = { ...snapshot }
  if (hasDutyFacts) {
    normalized.members = snapshot.members.map((member) => {
      if (!Object.hasOwn(member, 'duty_facts')) return member
      const { duty_facts, duty_refs, ...base } = member
      const facts = normalizeDutyFacts(duty_facts, duty_refs)
      return facts ? { ...base, duty_facts: facts } : base
    })
  }
  if (hasRoleHandoffs) {
    normalized.role_handoffs = normalizeRoleHandoffs(snapshot.role_handoffs, snapshot.members, snapshot.sampled_at)
  }
  return normalized
}

function fnv64(value) {
  let hash = 0xcbf29ce484222325n
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index))
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

export function mawHandoffId(kind, sender, recipient, source, target) {
  const signature = `${kind}|${sender}|${recipient}|${source}|${target}`
  return `${fnv64(signature)}${fnv64(`handoff:${signature}`)}`
}

export function validateMawTaskIdentity(task, role) {
  if (!exactKeys(task, ['seq', 'round', 'type', 'source_ref', 'ref_task'])
    || !integer(task.seq) || task.seq < 1 || !integer(task.round) || task.round < 1
    || !TASK_KINDS.includes(task.type) || !taskRef(task.source_ref) || (task.ref_task !== null && !taskRef(task.ref_task))) return false
  const source = task.source_ref.match(TASK_REF)
  return (!role || source[1] === role) && source[2] === String(task.seq).padStart(3, '0')
}

export function validateMawHandoff(handoff, members) {
  if (!exactKeys(handoff, ['id', 'kind', 'sender_member_id', 'recipient_member_id', 'source_task', 'target_task'])
    || typeof handoff.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(handoff.id)
    || !['submission', 'review-result'].includes(handoff.kind)) return false
  const sender = members.find((member) => member.id === handoff.sender_member_id)
  const recipient = members.find((member) => member.id === handoff.recipient_member_id)
  if (!sender || !recipient || sender === recipient || !validateMawTaskIdentity(sender.current_task, sender.role)
    || !validateMawTaskIdentity(recipient.current_task, recipient.role)) return false
  const source = sender.current_task
  const target = recipient.current_task
  if (source.source_ref !== handoff.source_task || target.source_ref !== handoff.target_task || source.round !== target.round) return false
  if (handoff.id !== mawHandoffId(handoff.kind, sender.id, recipient.id, source.source_ref, target.source_ref)) return false
  return handoff.kind === 'submission'
    ? ['executor', 'decision-maker'].includes(sender.role) && recipient.role === 'reviewer'
      && source.type === 'dev' && target.type === 'review' && target.ref_task === source.source_ref
    : sender.role === 'reviewer' && ['executor', 'decision-maker'].includes(recipient.role)
      && source.type === 'review' && target.type === 'dev' && source.ref_task === target.source_ref
}

export function validateMawInteractionFields(snapshot) {
  if (snapshot.assignment_state !== undefined && !['unassigned', 'assigned', 'unknown'].includes(snapshot.assignment_state)) return false
  if (snapshot.execution_state !== undefined && !['not-started', 'started', 'unknown'].includes(snapshot.execution_state)) return false
  if (snapshot.handoff_state !== undefined && !['complete', 'unavailable'].includes(snapshot.handoff_state)) return false
  for (const member of snapshot.members) {
    if (member.current_task !== undefined && member.current_task !== null && !validateMawTaskIdentity(member.current_task, member.role)) return false
    if (!nullableEnum(member.handoff_pending, ['missing', 'conflict', 'not-ready', 'incomplete'])) return false
  }
  if (snapshot.handoffs !== undefined && (!Array.isArray(snapshot.handoffs) || snapshot.handoffs.length > 200
    || snapshot.handoffs.some((edge) => !validateMawHandoff(edge, snapshot.members))
    || new Set(snapshot.handoffs.map((edge) => edge.id)).size !== snapshot.handoffs.length
    || new Set(snapshot.handoffs.map((edge) => `${edge.kind}|${edge.source_task}|${edge.target_task}`)).size !== snapshot.handoffs.length
    || (snapshot.handoffs.length > 0 && snapshot.handoff_state !== 'complete'))) return false
  return true
}

export function validateDashboardSnapshot(s) {
  if (s === null) return true
  if (!object(s) || s.schema !== 'avo.maw-snapshot/1' || !integer(s.sampled_at)) return false
  if (!['ok', 'degraded', 'stale'].includes(s.quality) || !nullableString(s.workflow, 200)
    || !nullableString(s.quality_detail, 64) || !nullableEnum(s.terminal, ['cancelled', 'completed', 'completed-with-findings'])) return false
  if (!Array.isArray(s.members) || s.members.length > 50) return false
  const seen = new Set()
  for (const m of s.members) {
    if (!object(m) || !opaqueId(m.id)
      || seen.has(m.id) || !ROLES.includes(m.role) || !STATUSES.includes(m.status)
      || !nullableString(m.label, 200) || !nullableString(m.detail, 200)
      || (m.round != null && !Number.isSafeInteger(m.round))
      || !nullableEnum(m.task_kind, ['aggregate-review', 'dev', 'plan-review', 'review'])
      || !nullableEnum(m.verdict, ['fail', 'pass']) || !nullableEnum(m.terminate, ['confirmed', 'initialized'])
      || (m.stalled !== undefined && typeof m.stalled !== 'boolean')) return false
    seen.add(m.id)
  }
  return validateMawInteractionFields(s) && new TextEncoder().encode(JSON.stringify(s)).byteLength <= MAX_SNAPSHOT_BYTES
}

/** Validate before advancing the ordering/freshness cursor. */
export function validateDashboardEnvelope(envelope) {
  return object(envelope) && integer(envelope.server_epoch) && integer(envelope.seq)
    && validateDashboardSnapshot(envelope.snapshot)
}
