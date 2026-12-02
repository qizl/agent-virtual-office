import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({ state: null, appearance: 'classic' }))
vi.mock('../src/systems/store.js', async (original) => {
  const real = await original()
  const useOfficeStore = (selector) => selector(harness.state)
  useOfficeStore.getState = () => harness.state
  return { ...real, useOfficeStore }
})
vi.mock('../src/components/CharacterBody.jsx', async (original) => ({
  ...await original(),
  useOfficeAppearance: () => ({ active: harness.appearance }),
}))
import AgentCharacter from '../src/components/AgentCharacter.jsx'
import BehaviorBubble from '../src/components/BehaviorBubble.jsx'
import { MANAGER_GATE, ATW_DESK_WORK_SEATS, workSeatFor } from '../src/systems/atwChoreography.js'

beforeEach(() => {
  harness.appearance = 'classic'
  harness.state = { integration: 'dashboard', atwMeta: { dashboard_history: true }, reducedMotion: false,
    helpers: [], externalStatus: {}, recurringFailureLog: {}, reluctant: {}, effort: 'normal', sceneScale: 1,
    sceneBounds: { minX: 0, minY: 0, w: 800, h: 560 }, dashboardHistory: { state: 'paused' },
    agents: { 'dev~executor': { id: 'dev~executor', status: 'awaiting-approval', behavior: 'await-approval',
      expression: 'normal', bubble: 'Recorded delivery', position: { x: 650, y: 300 }, isMoving: false } },
    dashboardHistoryPresentation: { step_id: 'delivery', stage: '交付记录', agents: {
      'dev~executor': { position: { x: 340.5, y: 364.25 }, behavior: 'pass-document', expression: 'normal',
        active: true, related: false, isMoving: false, frame: 2, walkFrame: 2, facing: 'down' },
    } },
  }
})
const render = () => renderToStaticMarkup(<svg><AgentCharacter agent={{ id: 'dev~executor', color: '#123456' }} /></svg>)

describe('Controlled historical character', () => {
  it('renders presentation position and gesture while preserving the observed status', () => {
    const html = render()
    expect(html).toContain('translate(340.5, 364.25)')
    expect(html).toContain('data-agent-status="awaiting-approval"')
    expect(html).toContain('data-agent-behavior="pass-document"')
    expect(html).toContain('data-history-actor="1"')
    expect(html).toContain('交付记录 · Recorded')
    expect(html).toContain('transition:none')
  })

  it('removes a later result bubble immediately when a target frame has no actor', () => {
    harness.state.agents['dev~executor'].bubble = 'Later verdict must not survive'
    harness.state.dashboardHistoryPresentation.agents['dev~executor'].active = false
    const html = render()
    expect(html).not.toContain('Later verdict')
    expect(html).not.toContain('speech-bubble')
    expect(html).not.toContain('data-history-actor="1"')
  })

  it('makes controlled bubbles immediate while retaining default live fades', () => {
    const history = renderToStaticMarkup(<svg><BehaviorBubble x={0} y={0} message="Recorded" instant /></svg>)
    const live = renderToStaticMarkup(<svg><BehaviorBubble x={0} y={0} message="Live" /></svg>)
    expect(history).toContain('data-bubble-visible="1"')
    expect(history).toContain('transition:none')
    expect(live).toContain('transition:opacity 0.3s, transform 0.3s')
  })
})

describe('ATW workstation seating', () => {
  const agentId = 'dev~executor'
  const workSeat = { x: 520, y: 244 }

  beforeEach(() => {
    const agent = harness.state.agents[agentId]
    agent.atwMember = true
    agent.atw = { role: 'executor', workSeat }
    agent.status = 'working'
    agent.behavior = 'typing'
    agent.position = workSeat
    Object.assign(harness.state.dashboardHistoryPresentation.agents[agentId], {
      position: workSeat,
      behavior: 'typing',
    })
  })

  it('seats a live member resting at the physical chair bound to its ATW role', () => {
    harness.state.atwMeta.dashboard_history = false
    expect(render().includes('data-chair-back="classic"')).toBe(true)
    harness.state.agents[agentId].inGroupEvent = true
    expect(render()).not.toContain('data-seated')
    harness.state.agents[agentId].inGroupEvent = false
    harness.state.agents[agentId].isMoving = true
    expect(render()).not.toContain('data-seated')
  })

  it('uses the replay frame position and movement rather than the store position', () => {
    const agent = harness.state.agents[agentId]
    agent.position = { x: 650, y: 300 }
    agent.isMoving = true
    const presentation = harness.state.dashboardHistoryPresentation.agents[agentId]
    expect(render().includes('data-chair-back="classic"')).toBe(true)

    presentation.isMoving = true
    expect(render()).not.toContain('data-seated')
    presentation.isMoving = false
    presentation.position = { x: 340, y: 364 } // A real desk assigned to a different member.
    expect(render()).not.toContain('data-seated')
  })

  it('keeps a member standing at a chair during a recorded handoff or a nonworking status', () => {
    const presentation = harness.state.dashboardHistoryPresentation.agents[agentId]
    presentation.behavior = 'chat'
    expect(render()).not.toContain('data-seated')
    presentation.behavior = 'typing'
    for (const status of ['idle', 'done', 'blocked', 'awaiting-approval']) {
      harness.state.agents[agentId].status = status
      expect(render()).not.toContain('data-seated')
    }
  })

  it('never treats overflow or the gate booth as a physical desk chair', () => {
    const agent = harness.state.agents[agentId]
    const presentation = harness.state.dashboardHistoryPresentation.agents[agentId]
    const overflow = workSeatFor('executor', ATW_DESK_WORK_SEATS.length)
    for (const seat of [overflow, MANAGER_GATE]) {
      agent.atw.workSeat = seat
      presentation.position = seat
      expect(render()).not.toContain('data-seated')
    }
  })

  it('waits for a sampled replay frame before changing the pose', () => {
    harness.state.dashboardHistoryPresentation = null
    expect(render()).not.toContain('data-seated')
  })

  it('does not present work seating for an expired live snapshot', () => {
    harness.state.atwMeta = { dashboard_history: false, quality: 'stale' }
    expect(render()).not.toContain('data-seated')
  })

  it('uses the reviewed Pixel back view and replay walk pose for an ATW executor', () => {
    harness.appearance = 'pixel'
    const presentation = harness.state.dashboardHistoryPresentation.agents[agentId]
    const seated = render()
    expect(seated.includes('data-chair-back="pixel"')).toBe(true)
    expect(seated.includes('dev-back.png')).toBe(true)

    Object.assign(presentation, { isMoving: true, walkFrame: 3, facing: 'up', sideFacing: 'left' })
    const walking = render()
    expect(walking.includes('dev-walk-side-3.png')).toBe(true)
    expect(walking.includes('data-pixel-mirrored="1"')).toBe(true)
    expect(walking).not.toContain('data-seated')
  })
})
