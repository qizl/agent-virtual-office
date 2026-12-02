import { recordedTimeMicros, validateDashboardSnapshot, validateRoleHandoff } from './dashboardSnapshot.js'

const TERMINALS = ['cancelled', 'completed', 'completed-with-findings']
const ROLES = ['decision-maker', 'executor', 'manager', 'reviewer']
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value, maximum) => typeof value === 'string' && value.length > 0 && value.length <= maximum
const rosterId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)

function sameBinding(data, binding) {
  return data.project === binding.project && data.task === binding.task
}

export function validHistoryStep(step) {
  const time = step?.recorded_at
  return object(step) && text(step.id, 200) && text(step.kind, 64) && text(step.label, 200)
    && (time === null || (text(time, 64) && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(time)
      && Number.isFinite(Date.parse(time))))
    && Array.isArray(step.source_refs) && step.source_refs.length <= 200
    && step.source_refs.every((value) => text(value, 1000))
}

export function validateHistoryMetadata(data, binding) {
  if (!object(data) || data.schema !== 'avo.atw-history/2' || !sameBinding(data, binding)
    || typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision)
    || !Number.isSafeInteger(data.total) || data.total < 0
    || !Number.isSafeInteger(data.page_size) || data.page_size < 1 || data.page_size > 50
    || (data.terminal !== null && !TERMINALS.includes(data.terminal))
    || typeof data.eligible !== 'boolean' || data.eligible !== (data.total > 0)
    || (data.eligible && !['completed', 'completed-with-findings'].includes(data.terminal))
    || typeof data.complete !== 'boolean' || !Array.isArray(data.warnings) || data.warnings.length > 200
    || data.warnings.some((value) => !text(value, 1000))
    || !Array.isArray(data.roster) || data.roster.length > 50) return false
  return data.roster.every((member) => object(member) && rosterId(member.id) && ROLES.includes(member.role))
    && new Set(data.roster.map((member) => member.id)).size === data.roster.length
}

export function historyPageStart(metadata, index) {
  return Math.floor(index / metadata.page_size) * metadata.page_size
}

function validateCheckpoint(checkpoint, start, roster) {
  if (start === 0) return checkpoint === null
  return validateDashboardSnapshot(checkpoint) && checkpoint.seq === start && checkpoint.terminal === null
    && checkpoint.members.length === roster.length && roster.every(
      (member, index) => member.id === checkpoint.members[index].id && member.role === checkpoint.members[index].role)
}

/** Materialize just the requested page from its own revision-bound checkpoint. */
export function restoreHistoryPage(page, metadata, start) {
  if (!object(page) || page.schema !== 'avo.atw-history-page/2' || !sameBinding(page, metadata)
    || page.revision !== metadata.revision || page.start !== start || page.total !== metadata.total
    || !Array.isArray(page.steps) || page.steps.length !== Math.min(metadata.page_size, metadata.total - start)
    || !validateCheckpoint(page.checkpoint, start, metadata.roster)
    || !object(page.duty_feed) || page.duty_feed.version !== 1
    || !['complete', 'partial'].includes(page.duty_feed.coverage)) return null
  const roles = new Map(metadata.roster.map((member) => [member.id, member.role]))
  const arrived = page.checkpoint_arrived
  const handoffs = page.checkpoint_handoffs
  if (!Array.isArray(arrived) || arrived.length > roles.size || new Set(arrived).size !== arrived.length
    || arrived.some((id) => !roles.has(id)) || (!start && arrived.length)
    || !Array.isArray(handoffs) || handoffs.length > page.steps.length || (!start && handoffs.length)
    || handoffs.some((handoff) => !validateRoleHandoff(handoff, metadata.roster)
      || handoff.consumed_at !== undefined
      || recordedTimeMicros(handoff.submitted_at) >= (BigInt(page.checkpoint.sampled_at) + 1n) * 1000n)
    || new Set(handoffs.map((handoff) => handoff.result_id)).size !== handoffs.length) return null

  const members = new Map(page.checkpoint?.members.map((member) => [member.id, member]))
  const seen = new Set()
  const steps = []
  for (const [offset, step] of page.steps.entries()) {
    const frame = step?.snapshot
    const sequence = start + offset + 1
    const final = sequence === metadata.total
    if (!validHistoryStep(step) || seen.has(step.id) || !object(frame) || frame.seq !== sequence
      || !Array.isArray(frame.members) || frame.members.length > roles.size
      || new Set(frame.members.map((member) => member?.id)).size !== frame.members.length
      || frame.members.some((member) => !object(member) || roles.get(member.id) !== member.role)
      || frame.terminal !== (final ? metadata.terminal : null)
      || (step.kind === 'final-snapshot') !== final) return null
    for (const member of frame.members) members.set(member.id, member)
    const snapshot = { ...frame, members: [...roles.keys()].map((id) => members.get(id)) }
    if (!validateDashboardSnapshot(snapshot)) return null
    steps.push({ ...step, snapshot })
    seen.add(step.id)
  }
  return { ...metadata, steps, final_snapshot: steps.at(-1)?.snapshot.terminal ? steps.at(-1).snapshot : null,
    duty_feed: page.duty_feed, checkpoint_arrived: arrived, checkpoint_handoffs: handoffs }
}
