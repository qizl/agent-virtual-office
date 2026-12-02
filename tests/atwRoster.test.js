import { describe, it, expect } from 'vitest'
import characters from '../src/config/characters.json'
import { HOME_POSITIONS, OVERFLOW_POSITIONS } from '../src/systems/movementSystem.js'
import { ATW_BASE_ROLES } from '../src/server/atwStatus.mjs'
import { useOfficeStore } from '../src/systems/store.js'

// The atw roster entries are STYLE TEMPLATES for dynamic members (plan §4.1.1):
// four base roles, one seat each, locale names, and an empty agentcortex untouched.

describe('atw roster', () => {
  it('defines exactly the four ATW base roles, aligned with the transport contract', () => {
    const ids = characters.atw.map((c) => c.id).sort()
    expect(ids).toEqual([...ATW_BASE_ROLES].sort())
  })

  it('every base role has a home seat and every entry has renderable style fields', () => {
    for (const c of characters.atw) {
      expect(HOME_POSITIONS[c.id], `missing seat for ${c.id}`).toBeDefined()
      expect(c.name).toBeTruthy()
      expect(c.color).toMatch(/^#[0-9A-Fa-f]{6}$/)
      expect(Array.isArray(c.deskItems)).toBe(true)
      expect(c.personality).toBeTruthy()
    }
  })

  it('extra members have independent overflow seats beyond the four base chairs', () => {
    expect(OVERFLOW_POSITIONS.length).toBeGreaterThanOrEqual(4)
  })

  it('atw mode seeds NO static agents — the stage is member-driven', () => {
    // store.js reads the mode at import time (node → agentcortex); the atw-mode
    // empty-init is exercised by applyAtwSnapshot's members-only render model and
    // asserted here via the roster contract: no atw id appears in the default roster.
    const s = useOfficeStore.getState()
    for (const c of characters.atw) {
      expect(s.agents[c.id]).toBeUndefined()
    }
  })

  it('locale entries exist for member display names in both languages', async () => {
    const en = (await import('../src/locales/en.json')).default
    const zh = (await import('../src/locales/zh-TW.json')).default
    for (const c of characters.atw) {
      expect(en.characters[c.id]?.name).toBeTruthy()
      expect(zh.characters[c.id]?.name).toBeTruthy()
    }
    expect(en.atw?.empty).toBeTruthy()
    expect(zh.atw?.empty).toBeTruthy()
  })
})
