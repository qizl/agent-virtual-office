import React, { useId, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useOfficeStore } from '../systems/store'
import { charName, eventName, useLocale, t } from '../i18n'
import { DASHBOARD_ACTIVITY_LIMIT } from '../inference/dashboardSnapshot.js'
import { useDashboardActivity } from '../inference/dashboardActivity.js'
import { detectIntegrationConfig } from '../systems/platformDetect.js'
import { formatTimeAgo } from '../utils/formatTime'
import { useNowTick, NOW_TICK_MS } from '../utils/useNowTick'
import { activityFeedMessage } from '../utils/activityFeedLabel'

const typeIcons = {
  event: '🎪',
  status: '⚡',
  behavior: '📝',
}
const noEntries = []
const dutyTone = {
  assigned: 'bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200',
  entered: 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
  submitted: 'bg-indigo-50 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200',
  consumed: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  blocked: 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-200',
  superseded: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  skipped: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
}

export default function ActivityFeed({ mode = 'full' }) {
  const locale = useLocale()
  const [collapsed, setCollapsed] = useState(true)
  const panelId = useId()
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
  const paging = useDashboardActivity(binding, dashboard && !hidden && !collapsed && !replay && !stale,
    revision)
  const visibleDuties = replay ? taskDuties : paging.page
  const entries = dashboard ? visibleDuties?.rows ?? noEntries : localEntries
  // REV-08: re-render every 10s while the widget shows, so the "ago" labels keep counting and the
  // <30s unread badge clears when an event ages out, even if no new event arrives. Called before the
  // early returns below (rules of hooks) and switched off whenever the widget is hidden.
  const now = useNowTick(NOW_TICK_MS, !hidden && !dashboard)

  if (mode === 'panel') return null  // too compact for panel mode
  // AVO-141 dedup: in roster mode the inline presence-rail feed already shows these real events, so the
  // floating widget is redundant — self-hide (mirrors the mode==='panel' guard). Office mode keeps it.
  if (hidden) return null

  const hasEntries = entries.length > 0
  const unreadCount = dashboard ? 0 : entries.filter(e => now - e.timestamp < 30000).length
  const emptyText = dashboard
    ? !replay && paging.loading ? t('activityFeed.loading')
      : visibleDuties?.coverage === 'complete' ? t('activityFeed.dashboardEmpty') : t('activityFeed.dashboardUnavailable')
    : t('activityFeed.empty', 'No activity yet')
  const livePaging = dashboard && !replay && !stale
  const loadMore = livePaging && paging.loadMore
  const retry = livePaging && paging.retry
  const expandLabel = dashboard ? t('activityFeed.dashboardTitle') : t('activityFeed.expand', 'Activity Feed')
  const toggleLabel = collapsed ? expandLabel : t('activityFeed.collapse', 'Collapse')
  const width = collapsed ? 'w-10' : dashboard
    ? 'w-[36rem] max-w-[calc(100vw-1.5rem)]'
    : 'w-72 max-w-[calc(100vw-1.5rem)]'

  return (
    <div className={`fixed top-3 right-3 z-50 select-none duration-200 ${dashboard ? 'transition-[width]' : 'transition-all'} ${width}`}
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
        className={`w-10 h-10 rounded-full bg-white/90 dark:bg-gray-800/90 backdrop-blur border border-gray-200 dark:border-gray-700 shadow-lg flex items-center justify-center hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors relative ${dashboard ? 'ml-auto' : ''}`}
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
        <div id={panelId} data-dashboard-task-list={dashboard || undefined}
          className={`mt-2 bg-white/95 dark:bg-gray-900/95 backdrop-blur rounded-lg border border-gray-200 dark:border-gray-700 shadow-xl overflow-hidden ${dashboard ? '@container' : ''}`}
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
          <div className="min-h-0 max-h-64 overflow-y-auto" tabIndex={dashboard && hasEntries ? 0 : undefined}
            onScroll={loadMore ? (event) => {
              const list = event.currentTarget
              if (list.scrollHeight - list.scrollTop - list.clientHeight < 48) loadMore()
            } : undefined}>
            {!hasEntries && !retry ? (
              <div className="px-3 py-5 text-center text-xs text-gray-400 dark:text-gray-500">
                {emptyText}
              </div>
            ) : (
              entries.map((entry) => dashboard
                ? <TaskDutyEntry key={entry.id} entry={entry} locale={locale} />
                : <ActivityEntry key={entry.id} entry={entry} now={now} />)
            )}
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

function TaskDutyEntry({ entry, locale }) {
  const verdict = entry.verdict && !['superseded', 'skipped'].includes(entry.status) ? entry.verdict : null
  const phase = dutyPhaseLabel(entry.status)
  const badge = verdict ? t(`maw.reviewVerdict.${verdict}`) : phase
  const tone = verdict ? verdict === 'fail' ? 'blocked' : 'consumed' : entry.status
  const title = `${String(entry.seq).padStart(2, '0')} ${entry.work_title}`
  return (
    <details className="group border-b border-gray-100 dark:border-gray-800 last:border-0 text-[11px] leading-snug"
      data-dashboard-duty={entry.status}>
      <summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1 px-3 py-2 marker:content-none [&::-webkit-details-marker]:hidden @min-[26rem]:grid-cols-[minmax(0,1fr)_minmax(0,8rem)_auto_auto]">
        <span className="col-span-2 row-start-1 flex min-w-0 items-center gap-1 text-xs font-semibold text-gray-800 dark:text-gray-100 @min-[26rem]:col-span-1">
          <span aria-hidden="true" className="shrink-0">▤</span>
          <span className="truncate" title={title}>{title}</span>
        </span>
        <span className="col-start-1 row-start-2 min-w-0 truncate text-gray-600 dark:text-gray-300 @min-[26rem]:col-start-2 @min-[26rem]:row-start-1">{entry.actor_member_id}</span>
        <span className={`col-span-2 col-start-2 row-start-2 justify-self-end rounded-full px-2 py-0.5 font-medium @min-[26rem]:col-span-1 @min-[26rem]:col-start-3 @min-[26rem]:row-start-1 ${dutyTone[tone]}`}>{badge}</span>
        <span aria-hidden="true" className="col-start-3 row-start-1 justify-self-center text-gray-600 group-open:rotate-90 dark:text-gray-300 @min-[26rem]:col-start-4">›</span>
      </summary>
      <div className="space-y-1 px-3 pb-3 text-gray-600 dark:text-gray-300">
        <p className="break-words font-medium text-gray-800 dark:text-gray-200">{title}</p>
        {verdict && <p>{phase}</p>}
        <p>{t('activityFeed.dispatchedAt')} <RecordedTime timestamp={entry.created_at} locale={locale} /></p>
        {entry.updated_at && entry.updated_at !== entry.created_at && (
          <p>{t('activityFeed.updatedAt')} <RecordedTime timestamp={entry.updated_at} locale={locale} /></p>
        )}
      </div>
    </details>
  )
}

function dutyPhaseLabel(status) {
  return ['superseded', 'skipped'].includes(status) ? t(`activityFeed.${status}`) : t(`maw.dutyPhase.${status}`)
}

function RecordedTime({ timestamp, locale }) {
  return timestamp ? (
    <time dateTime={timestamp} title={timestamp}>{new Date(timestamp).toLocaleString(locale)}</time>
  ) : <span>{t('activityFeed.timeUnrecorded')}</span>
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
