import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Server rendering otherwise reads Zustand's initial snapshot, not the selected mode.
vi.mock('../src/systems/store', async (original) => {
  const actual = await original()
  const hook = Object.assign((selector) => selector(actual.useOfficeStore.getState()), actual.useOfficeStore)
  return { ...actual, useOfficeStore: hook }
})
import PixelOffice from '../src/components/PixelOffice.jsx'
import { useOfficeStore } from '../src/systems/store'

const initial = useOfficeStore.getState()
afterEach(() => useOfficeStore.setState(initial, true))

describe('Dashboard scene viewport paint', () => {
  it.each(['playing', 'paused', 'ended'])('paints letterbox gutters during %s playback without changing scene geometry', (state) => {
    useOfficeStore.setState({ integration: 'dashboard', rosterMode: false,
      dashboardHistory: { state }, agents: {}, mawMeta: null })
    const html = renderToStaticMarkup(<PixelOffice />)
    const svg = html.match(/<svg\b[^>]*>/)[0]
    expect(svg).toContain('bg-[#F5F2EB] dark:bg-[#1a1814]')
    expect(svg).toContain('viewBox="0 0 800 560"')
    expect(svg).toContain('preserveAspectRatio="xMidYMid meet"')
    expect((html.match(/<svg\b/g) || [])).toHaveLength(1)
  })

  it('preserves transparent standalone and compact scene viewports', () => {
    useOfficeStore.setState({ integration: null, rosterMode: false, agents: {} })
    for (const mode of ['full', 'panel']) {
      const svg = renderToStaticMarkup(<PixelOffice mode={mode} />).match(/<svg\b[^>]*>/)[0]
      expect(svg).toContain('class="w-full h-full"')
      expect(svg).not.toContain('bg-[')
    }
  })
})

describe('Dashboard handoff announcements', () => {
  const marker = (result_id, phase) => ({ result_id, phase })
  const phases = (html) => Array.from(html.matchAll(/data-maw-handoff-phase="([^"]+)"/g), ([, phase]) => phase)
  const screenReaderStatus = '<div class="sr-only"><div role="status" aria-live="polite"'

  it('announces the primary and up to two distinct fallbacks without showing a popup', () => {
    const primary = marker('primary', 'submitted')
    useOfficeStore.setState({ mode: 'maw', integration: 'dashboard', rosterMode: false, agents: {}, mawMeta: {},
      mawHandoffMarker: primary,
      mawHandoffFallbacks: [primary, marker('second', 'consumed'), marker('third', 'blocked'), marker('fourth', 'consumed')],
    })
    const html = renderToStaticMarkup(<PixelOffice />)
    expect(phases(html)).toEqual(['submitted', 'consumed', 'blocked'])
    expect(html).toContain(screenReaderStatus)
    useOfficeStore.setState({ mawMeta: { quality: 'stale' } })
    expect(phases(renderToStaticMarkup(<PixelOffice />))).toEqual([])
  })

  it('announces only the replay step result without showing a popup', () => {
    useOfficeStore.setState({ mode: 'maw', integration: 'dashboard', rosterMode: false, agents: {},
      mawMeta: { dashboard_history: true }, mawHandoffMarker: marker('primary', 'submitted'),
      mawHandoffFallbacks: [marker('second', 'submitted')],
      dashboardHistoryPresentation: { role_handoff: { result_id: 'history', consumed_at: '2026-11-30T12:00:00Z' } },
    })
    const html = renderToStaticMarkup(<PixelOffice />)
    expect(phases(html)).toEqual(['consumed'])
    expect(html).toContain(screenReaderStatus)
  })
})
