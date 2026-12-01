import { useCallback, useEffect, useRef, useState } from 'react'
import { newestRecordedDuties, normalizeActivityPage } from './dashboardSnapshot.js'

const PAGE_BYTES = 32 * 1024
const REQUEST_TIMEOUT_MS = 10_000
const REFRESH_INTERVAL_MS = 6000
const empty = { page: null, error: null, head: undefined, pages: 0 }

async function readPage(response) {
  if (Number(response.headers.get('content-length')) > PAGE_BYTES) throw new Error('read-failed')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('read-failed')
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) return JSON.parse(text + decoder.decode())
    bytes += value.byteLength
    if (bytes > PAGE_BYTES) {
      await reader.cancel()
      throw new Error('read-failed')
    }
    text += decoder.decode(value, { stream: true })
  }
}

export async function requestActivityPage(binding, before, signal) {
  const params = new URLSearchParams({ project: binding.project, task: binding.task })
  const history = binding.history
  if (history) {
    params.set('revision', history.revision)
    params.set('step', history.step)
    if (history.member) params.set('member', history.member)
  }
  if (before !== null) params.set('before', before)
  const route = history ? '/api/visualization/history/duties' : '/api/visualization/activity'
  const response = await fetch(route + '?' + params, { signal, cache: 'no-store',
    credentials: 'same-origin', headers: { Accept: 'application/json' } })
  const payload = await readPage(response)
  if (!response.ok || payload?.ok !== true) {
    if (response.status === 409 && payload?.error?.code === 'activity-cursor-unavailable') throw new Error('cursor-unavailable')
    if (response.status === 404 && payload?.error?.code === 'not-found') throw new Error('unsupported')
    throw new Error('read-failed')
  }
  const page = normalizeActivityPage(payload.data, binding, before)
  if (!page) throw new Error('read-failed')
  return page
}

export function mergeActivityPage(current, incoming, before) {
  if (before === null) return incoming
  const rows = new Map(current.rows.map((row) => [row.id, row]))
  for (const row of incoming.rows) rows.set(row.id, row)
  return {
    rows: newestRecordedDuties([...rows.values()]),
    coverage: incoming.coverage === 'partial' || current.coverage === 'partial' ? 'partial' : 'complete',
    revision: incoming.revision,
    next: incoming.next,
  }
}

export function useDashboardActivity(binding, active, revision, frame, member = null) {
  const { project, task } = binding
  const enabled = active && Boolean(project && task)
  const historyRevision = frame?.revision
  const historyStep = frame?.step
  const recordedAt = frame?.recordedAt
  const key = JSON.stringify([project, task, historyRevision, historyStep, member])
  const [state, setState] = useState(empty)
  const [pending, setPending] = useState(false)
  const request = useRef(null)
  const lastHeadStart = useRef(0)
  const refreshOnOpen = useRef(true)
  const current = state.key === key ? state : empty
  const range = useRef(current)
  const observedRevision = useRef(revision)

  useEffect(() => { range.current = current }, [current])
  useEffect(() => { observedRevision.current = revision }, [revision])

  useEffect(() => {
    if (!enabled) return undefined
    setPending(false)
    refreshOnOpen.current = true
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [enabled, key])

  const load = useCallback(async (before, head, replace = false) => {
    if (!enabled || request.current) return
    const controller = new AbortController()
    request.current = controller
    if (before === null) {
      lastHeadStart.current = Date.now()
      refreshOnOpen.current = false
    }
    setPending(true)
    const read = async (cursor) => {
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const history = historyRevision ? { revision: historyRevision, step: historyStep, member, recordedAt } : null
        return await requestActivityPage({ project, task, history }, cursor, controller.signal)
      } finally {
        clearTimeout(timeout)
      }
    }
    try {
      let incoming = await read(before)
      if (request.current !== controller) return
      let pages = 1
      const targetPages = replace ? 1 : range.current.pages
      const sameRevision = incoming.revision !== null && range.current.page?.revision === incoming.revision
      if (before === null && !sameRevision) {
        while (incoming.next && pages < targetPages) {
          const next = await read(incoming.next)
          if (request.current !== controller) return
          if (next.revision !== incoming.revision) throw new Error('cursor-unavailable')
          incoming = mergeActivityPage(incoming, next, incoming.next)
          pages++
        }
      }
      if (before !== null && range.current.page?.revision !== incoming.revision) {
        refreshOnOpen.current = true
        return
      }
      setState((previous) => {
        const existing = previous.key === key ? previous : empty
        if (before === null && !replace && sameRevision)
          return { ...existing, head, error: null }
        return { key, error: null, head: before === null ? head : existing.head,
          pages: before === null ? pages : existing.pages + 1,
          page: replace ? incoming : mergeActivityPage(existing.page, incoming, before) }
      })
    } catch (error) {
      if (request.current !== controller) return
      const code = ['unsupported', 'cursor-unavailable'].includes(error.message) ? error.message : 'read-failed'
      setState((previous) => {
        const existing = previous.key === key ? previous : empty
        return { ...existing, key, head: before === null ? head : existing.head, error: { code, before } }
      })
    } finally {
      if (request.current === controller) {
        request.current = null
        setPending(false)
      }
    }
  }, [enabled, key, project, task, historyRevision, historyStep, member, recordedAt])

  useEffect(() => {
    if (!enabled || pending || current.error?.code === 'unsupported' || current.error?.code === 'cursor-unavailable') return undefined
    if (refreshOnOpen.current) { load(null, observedRevision.current); return undefined }
    if (current.head === revision) return undefined
    const delay = Math.max(0, REFRESH_INTERVAL_MS - (Date.now() - lastHeadStart.current))
    const timer = setTimeout(() => load(null, observedRevision.current), delay)
    return () => clearTimeout(timer)
  }, [enabled, pending, current.head, current.error?.code, revision, load])

  return {
    page: current.page,
    loading: enabled && (pending || current.head === undefined),
    error: current.error?.code,
    loadMore: current.page?.next && !current.error ? () => load(current.page.next, revision) : null,
    retry: current.error && current.error.code !== 'unsupported'
      ? () => current.error.code === 'cursor-unavailable'
        ? load(null, revision, true) : load(current.error.before, revision)
      : null,
  }
}
