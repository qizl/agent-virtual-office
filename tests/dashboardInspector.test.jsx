import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newestRecordedDuties } from '../src/inference/dashboardSnapshot.js'

let state
let livePage
let loadMore
vi.mock('../src/systems/store', async (importOriginal) => {
  const original = await importOriginal()
  return { ...original, useOfficeStore: (selector) => selector(state) }
})
vi.mock('../src/inference/dashboardActivity.js', () => ({
  useDashboardActivity: (_binding, enabled) => ({ page: enabled ? livePage : null, loadMore: enabled ? loadMore : null }),
}))

const { default: AgentInspector } = await import('../src/components/AgentInspector.jsx')
const key = 'reviewer-2~reviewer'
const at = '2026-12-01T11:00:00Z'
const current = { id: 'current', seq: 9, title: 'Review the change', phase: 'entered', at }

function row(id, seq, status, minute, overrides = {}) {
  return { id, seq, work_title: id, actor_member_id: 'reviewer-2', status,
    created_at: `2026-12-01T10:${String(minute).padStart(2, '0')}:00Z`, ...overrides }
}

function page(...rows) {
  return { coverage: 'complete', rows: newestRecordedDuties(rows) }
}

function render(dutyFacts, history = false, sceneScale = 1) {
  state = {
    integration: 'dashboard', selectedAgent: key, sceneScale, activityLog: [], externalStatus: {}, dailyDoneLedger: {},
    agents: { [key]: { id: key, status: 'working', position: { x: 300, y: 250 },
      atw: { key: 'reviewer-2', role: 'reviewer', duty_facts: dutyFacts } } },
    atwMeta: history !== false && { dashboard_history: true, duty_list: history },
  }
  return renderToStaticMarkup(<svg><AgentInspector /></svg>)
}

function resultIds(html) {
  return [...html.matchAll(/data-atw-duty-history-row="[^"]+" data-atw-duty-id="([^"]+)"/g)].map((match) => match[1])
}

afterEach(() => { livePage = null; loadMore = null })

describe('Dashboard role inspector', () => {
  it.each([0.5, 1, 2.5, 3.5])('keeps task typography at the record sizes for scene scale %s', (sceneScale) => {
    const html = render({ total: 1, items: [current] }, false, sceneScale)
    const [, scale] = html.match(/transform="translate\([^)]+\) scale\(([^)]+)\)"/)
    const [, headingSize] = html.match(/<text[^>]+font-size="([^"]+)"[^>]*>Current duties<\/text>/)
    const [, titleSize] = html.match(/style="[^"]*font-size:([\d.]+)px;line-height:/)
    const [, statusSize] = html.match(/data-atw-duty-status="" style="[^"]*font-size:([\d.]+)px"/)
    const screenScale = Number(scale) * sceneScale
    expect(Number(headingSize) * screenScale).toBeCloseTo(12)
    expect(Number(titleSize) * screenScale).toBeCloseTo(12)
    expect(Number(statusSize) * screenScale).toBeCloseTo(11)
  })

  it('matches clipboard numbers, shows every ended role duty newest first and limits the result viewport', () => {
    livePage = page(
      row('oldest', 2, 'consumed', 1, { work_title: current.title }),
      row('skipped', 6, 'skipped', 6),
      row('newest', 103, 'consumed', 8, { verdict: 'fail' }),
      row('superseded', 3, 'superseded', 3),
      row('current', 9, 'consumed', 7, { work_title: current.title }),
      row('assigned', 4, 'assigned', 4),
      row('entered', 5, 'entered', 5),
      row('submitted', 10, 'submitted', 9),
      row('blocked', 11, 'blocked', 10),
      row('another-role', 102, 'consumed', 8, { actor_member_id: 'reviewer-1' }),
    )
    const html = render({ total: 1, items: [current] })
    expect(html).toContain('>Current duties</text>')
    expect(html).toContain('Recent result')
    expect(html).toContain('data-atw-duty-title="">09 Review the change</div>')
    expect(html).toContain('data-atw-duty-title="">02 Review the change</div>')
    expect(html).toContain('data-atw-duty-title="">103 newest</div>')
    expect(html).toContain('<span class="text-amber-800">In progress</span>')
    expect(html).toContain('<span class="text-emerald-800">Received</span> · <span class="text-red-700">Review failed</span>')
    expect(html).toContain('<span class="text-gray-700">Superseded</span>')
    expect(resultIds(html)).toEqual(['newest', 'skipped', 'superseded', 'oldest'])
    expect(html).toMatch(/<foreignObject[^>]* height="72"/)
    expect(html).toContain('overflow-y-auto')
    expect(html).not.toContain('<time')
  })

  it('uses the selected historical frame and keeps the legacy result when no list was recorded', () => {
    const reached = row('first', 1, 'consumed', 1)
    livePage = page(row('future', 8, 'consumed', 8))
    const complete = { total: 0, items: [] }
    expect(resultIds(render(complete, page(reached)))).toEqual(['first'])
    expect(resultIds(render(complete, page({ ...reached, status: 'submitted' })))).toEqual([])
    const legacy = { ...complete, recent: { title: 'Earlier review', phase: 'consumed', at, consumed_at: at } }
    expect(render(legacy, null)).toContain('data-atw-duty-title="">— Earlier review</div>')
  })

  it('lets sparse live results reach older pages and falls back to the matching clipboard title', () => {
    loadMore = () => {}
    livePage = { ...page(row('current', 9, 'entered', 1, { work_title: 'Clipboard title' })), next: 'current' }
    const { title, ...statusOnly } = current
    const html = render({ total: 2, items: [statusOnly, { ...statusOnly, id: 'other', seq: 10 }] })
    expect(html).toContain('>Current duties</text>')
    expect(html).toContain('data-atw-duty-title="">09 Clipboard title</div>')
    expect(html).toContain('data-atw-duty-title="">10 —</div>')
    expect(html).toMatch(/<button[^>]*>Load older tasks<\/button>/)
    expect(resultIds(html)).toEqual([])
  })
})
