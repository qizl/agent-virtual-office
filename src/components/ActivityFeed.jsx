import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useOfficeStore } from '../systems/store'
import { charName, eventName, useLocale, t } from '../i18n'
import { DASHBOARD_ACTIVITY_LIMIT } from '../inference/dashboardSnapshot.js'
import { useDashboardActivity } from '../inference/dashboardActivity.js'
import { detectIntegrationConfig } from '../systems/platformDetect.js'
import { formatTimeAgo } from '../utils/formatTime'
import { useNowTick, NOW_TICK_MS } from '../utils/useNowTick'
import { activityFeedMessage, clipboardDutyTitle, DUTY_STATUS_TEXT } from '../utils/activityFeedLabel'
import DutyTitleTooltip from './DutyTitleTooltip'

const typeIcons = {
  event: '🎪',
  status: '⚡',
  behavior: '📝',
}
const noEntries = []
const dutyBadgeStyle = {
  assigned: 'bg-blue-50 dark:bg-blue-950 dark:text-blue-200',
  entered: 'bg-amber-50 dark:bg-amber-950 dark:text-amber-200',
  submitted: 'bg-indigo-50 dark:bg-indigo-950 dark:text-indigo-200',
  consumed: 'bg-emerald-50 dark:bg-emerald-950 dark:text-emerald-200',
  blocked: 'bg-red-50 dark:bg-red-950 dark:text-red-200',
  superseded: 'bg-gray-100 dark:bg-gray-700 dark:text-gray-200',
  skipped: 'bg-gray-100 dark:bg-gray-700 dark:text-gray-200',
}

export default function ActivityFeed({ mode = 'full' }) {
  useLocale()
  const [collapsed, setCollapsed] = useState(true)
  const panelId = useId()
  const panelRef = useRef(null)
  const toggleRef = useRef(null)
  const dashboard = useOfficeStore((s) => s.integration === 'dashboard')
  const roleDetailOpen = useOfficeStore((s) => s.integration === 'dashboard' && Boolean(s.agents[s.selectedAgent]))
  const taskDuties = useOfficeStore((s) => !collapsed && s.integration === 'dashboard' ? s.mawMeta?.duty_list : null)
  const stale = useOfficeStore((s) => !collapsed && s.integration === 'dashboard' && s.mawMeta?.quality === 'stale')
  const replay = useOfficeStore((s) => !collapsed && s.integration === 'dashboard' && s.mawMeta?.dashboard_history)
  const revision = useOfficeStore((s) => !collapsed && s.integration === 'dashboard'
    ? (s.mawMeta?.duty_revision ?? s.mawMeta?.seq ?? null) : null)
  const binding = useMemo(() => detectIntegrationConfig(), [])
  // AVO-141: source the REAL-events eventFeed (FEED_ORIGINS = hook/event/inferred), NOT the all-origins
  // activityLog. The old source surfaced organic officeLife theater (the 8-50/min behavior ticks) PLUS an
  // unshift'd decorative activeEvent banner (lunch/tea/meeting set-pieces) as if they were real activity —
  // fabricated liveliness (ADR-008). The roster already fixed this internally via eventFeed; this floating
  // feed was never migrated. eventFeed is the same write-time, FEED_ORIGINS-filtered buffer the roster reads.
  // Subscribe to eventFeed + rosterMode so the widget re-renders when either changes, but READ the
  // values via getState() below so render reflects CURRENT store state. A bare reactive selector returns
  // the INITIAL snapshot under react-dom/server (this project's render-test tool), so getState() is the
  // SSR-correct read — the same dual-read idiom NarrowRoster uses (a sig subscription + getState()).
  const eventFeedSig = useOfficeStore(useShallow((s) => s.integration === 'dashboard' ? null : s.eventFeed))
  const rosterMode = useOfficeStore((s) => s.rosterMode)

  const localEntries = useMemo(() => dashboard ? noEntries : useOfficeStore.getState().eventFeed.slice(0, DASHBOARD_ACTIVITY_LIMIT),
    [dashboard, eventFeedSig])
  // `rosterMode` (reactive) re-renders on toggle; getState() is the authoritative current value (SSR-safe).
  const hidden = mode === 'panel' || rosterMode || useOfficeStore.getState().rosterMode || roleDetailOpen
  const pagedFrame = replay && taskDuties?.revision ? taskDuties : null
  const usePaging = dashboard && !stale && (!replay || pagedFrame)
  const paging = useDashboardActivity(binding, Boolean(usePaging && !hidden && !collapsed),
    pagedFrame?.revision ?? revision, pagedFrame)
  const visibleDuties = replay && !pagedFrame ? taskDuties : paging.page
  const entries = dashboard ? visibleDuties?.rows ?? noEntries : localEntries
  // REV-08: re-render every 10s while the widget shows, so the "ago" labels keep counting and the
  // <30s unread badge clears when an event ages out, even if no new event arrives. Called before the
  // early returns below (rules of hooks) and switched off whenever the widget is hidden.
  const now = useNowTick(NOW_TICK_MS, !hidden && !dashboard)

  useEffect(() => {
    if (!dashboard || hidden || collapsed) return
    const panel = panelRef.current
    const officeDocument = panel.ownerDocument
    const dismissOutside = (event) => {
      const path = event.composedPath()
      if (!path.includes(panel) && !path.includes(toggleRef.current)) setCollapsed(true)
    }
    const dismissFromDashboard = (event) => {
      if (event.source === window.parent && event.origin === window.location.origin &&
        event.data?.schema === 'avo.dashboard.clipboard-dismiss/1') setCollapsed(true)
    }
    officeDocument.addEventListener('click', dismissOutside, true)
    if (window.parent !== window) window.addEventListener('message', dismissFromDashboard)
    return () => {
      officeDocument.removeEventListener('click', dismissOutside, true)
      window.removeEventListener('message', dismissFromDashboard)
    }
  }, [dashboard, hidden, collapsed])

  if (mode === 'panel') return null  // too compact for panel mode
  // AVO-141 dedup: in roster mode the inline presence-rail feed already shows these real events, so the
  // floating widget is redundant — self-hide (mirrors the mode==='panel' guard). Office mode keeps it.
  if (hidden) return null

  const hasEntries = entries.length > 0
  const unreadCount = dashboard ? 0 : entries.filter(e => now - e.timestamp < 30000).length
  const emptyText = dashboard
    ? usePaging && paging.loading ? t('activityFeed.loading')
      : visibleDuties?.coverage === 'complete' ? t('activityFeed.dashboardEmpty') : t('activityFeed.dashboardUnavailable')
    : t('activityFeed.empty', 'No activity yet')
  const loadMore = usePaging && paging.loadMore
  const retry = usePaging && paging.retry
  const expandLabel = dashboard ? t('activityFeed.dashboardTitle') : t('activityFeed.expand', 'Activity Feed')
  const toggleLabel = collapsed ? expandLabel : t('activityFeed.collapse', 'Collapse')
  const width = collapsed ? 'w-10' : dashboard
    ? 'w-[26rem] max-w-[calc(100vw-1.5rem)]'
    : 'w-72 max-w-[calc(100vw-1.5rem)]'

  return (
    <div className={`fixed top-3 right-3 z-50 select-none duration-200 ${dashboard ? 'pointer-events-none transition-[width]' : 'transition-all'} ${width}`}
      onKeyDown={dashboard && !collapsed ? (event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        setCollapsed(true)
        toggleRef.current?.focus()
      } : undefined}>
      {/* Toggle button */}
      <button
        ref={toggleRef}
        onClick={() => setCollapsed(!collapsed)}
        className={`w-10 h-10 rounded-full bg-white/90 dark:bg-gray-800/90 backdrop-blur border border-gray-200 dark:border-gray-700 shadow-lg flex items-center justify-center hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors relative ${dashboard ? 'pointer-events-auto ml-auto' : ''}`}
        title={toggleLabel}
        aria-label={toggleLabel}
        aria-expanded={!collapsed}
        aria-controls={collapsed ? undefined : panelId}
      >
        <span className="text-sm">📋</span>
        {collapsed && unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-blue-500 text-white text-[9px] flex items-center justify-center font-bold">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {/* Feed panel */}
      {!collapsed && (
        <div ref={panelRef} id={panelId} data-dashboard-task-list={dashboard || undefined}
          className="pointer-events-auto mt-2 bg-white/95 dark:bg-gray-900/95 backdrop-blur rounded-lg border border-gray-200 dark:border-gray-700 shadow-xl overflow-hidden"
          style={dashboard ? { display: 'flex', flexDirection: 'column', maxHeight: 'max(0px, calc(100dvh - 7rem))' } : undefined}>
          <div className="px-3 py-2.5 border-b border-gray-100 dark:border-gray-800 flex shrink-0 items-center justify-between">
            <span className="text-xs font-semibold text-gray-700 dark:text-gray-200">
              {dashboard ? expandLabel : t('activityFeed.title', 'Activity')}
            </span>
            {hasEntries && (
              <span className="text-[10px] text-gray-400 dark:text-gray-500">
                {entries.length} {t('activityFeed.items', 'items')}
              </span>
            )}
          </div>
          {dashboard && stale && visibleDuties && (
            <p className="px-3 py-1 text-[10px] text-gray-600 dark:text-gray-300">{t('activityFeed.dashboardStale')}</p>
          )}
          {dashboard && visibleDuties?.coverage === 'partial' && (
            <p className="px-3 py-1 text-[10px] text-gray-600 dark:text-gray-300">{t('activityFeed.dashboardPartial')}</p>
          )}
          <div key={pagedFrame?.step} className="min-h-0 max-h-64 overflow-y-auto" tabIndex={dashboard && hasEntries ? 0 : undefined}
            onScroll={loadMore ? (event) => {
              const list = event.currentTarget
              if (list.scrollHeight - list.scrollTop - list.clientHeight < 48) loadMore()
            } : undefined}>
            {!hasEntries && !retry ? (
              <div className="px-3 py-5 text-center text-xs text-gray-400 dark:text-gray-500">
                {emptyText}
              </div>
            ) : dashboard ? (
              <div className="grid grid-cols-[minmax(2rem,1fr)_max-content_max-content] gap-x-2">
                {entries.map((entry) => <TaskDutyEntry key={entry.id} entry={entry} />)}
              </div>
            ) : entries.map((entry) => <ActivityEntry key={entry.id} entry={entry} now={now} />)}
            {retry && (
              <div className="px-3 py-2 text-xs">
                <p>{t(paging.error === 'cursor-unavailable' ? 'activityFeed.cursorUnavailable' : 'activityFeed.dashboardUnavailable')}</p>
                <button type="button" disabled={paging.loading} onClick={retry}
                  className="mt-1 rounded border px-2 py-1">{t('activityFeed.retry')}</button>
              </div>
            )}
            {loadMore && (
              <button type="button" disabled={paging.loading} onClick={loadMore}
                className="block w-full border-t py-2 text-xs">
                {t(paging.loading ? 'activityFeed.loading' : 'activityFeed.loadOlder')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function TaskDutyEntry({ entry }) {
  const [titleAnchor, setTitleAnchor] = useState(null)
  const verdict = entry.verdict && !['superseded', 'skipped'].includes(entry.status) ? entry.verdict : null
  const badge = verdict ? t(`maw.reviewVerdict.${verdict}`) : dutyPhaseLabel(entry.status)
  const tone = verdict ? verdict === 'fail' ? 'blocked' : 'consumed' : entry.status
  const title = clipboardDutyTitle(entry.seq, entry.work_title)
  return (
    <div className="col-span-full grid grid-cols-subgrid items-center border-b border-gray-100 px-3 py-1.5 text-[11px] leading-snug last:border-0 dark:border-gray-800"
      data-dashboard-duty={entry.status}>
      <span className="flex min-w-0 items-center gap-1 text-xs font-semibold text-gray-800 dark:text-gray-100">
        <span aria-hidden="true" className="shrink-0">▤</span>
        <span className="truncate" data-maw-duty-title=""
          onPointerEnter={({ currentTarget }) => {
            if (currentTarget.scrollWidth > currentTarget.clientWidth) setTitleAnchor(currentTarget)
          }}
          onPointerLeave={() => setTitleAnchor(null)}>{title}</span>
        {titleAnchor && <DutyTitleTooltip anchor={titleAnchor} />}
      </span>
      <span className="whitespace-nowrap text-right text-gray-600 dark:text-gray-300" title={entry.actor_member_id}>{entry.actor_member_id}</span>
      <span className={`justify-self-end whitespace-nowrap rounded-full px-2 py-0.5 font-medium ${DUTY_STATUS_TEXT[tone]} ${dutyBadgeStyle[tone]}`}>{badge}</span>
    </div>
  )
}

function dutyPhaseLabel(status) {
  return ['superseded', 'skipped'].includes(status) ? t(`activityFeed.${status}`) : t(`maw.dutyPhase.${status}`)
}

function ActivityEntry({ entry, now }) {
  // Use hook selectors instead of getState() to stay reactive
  const agentColor = useOfficeStore((s) => entry.agentId ? s.agents[entry.agentId]?.color : null)
  const isRecent = now - entry.timestamp < 30000
  const icon = typeIcons[entry.type] || '📝'
  const name = entry.agentId ? charName(entry.agentId) : null
  const ago = formatTimeAgo(entry.timestamp, { now })
  const message = activityFeedMessage(entry, { t, eventName })

  return (
    <div className={`px-3 py-2 border-b border-gray-50 dark:border-gray-800 last:border-0 flex items-start gap-2.5 ${isRecent ? 'bg-blue-50/50 dark:bg-blue-900/10' : ''}`}>
      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded bg-gray-100 text-[10px] dark:bg-gray-800">{icon}</span>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1">
          {name && (
            <>
              <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: agentColor }} />
              <span className="text-[10px] font-bold text-gray-600 dark:text-gray-300 shrink-0">{name}</span>
            </>
          )}
          <span className="text-[10px] text-gray-400 dark:text-gray-500 ml-auto shrink-0">{ago}</span>
        </div>
        <div className="text-[11px] leading-snug text-gray-500 dark:text-gray-400 truncate" title={message.title || undefined}>
          {message.text}
        </div>
      </div>
    </div>
  )
}
