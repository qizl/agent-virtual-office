import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import BehaviorBubble, {
  computeBubbleLayout, fitBubbleText, shouldFlipBubbleBelow, BUBBLE_TEXT_BUDGET, BUBBLE_FONT,
} from '../src/components/BehaviorBubble.jsx'

// 2026-09-19 review, REV-07 — bubbles were cut at a fixed 16 CHARACTERS. Sixteen CJK characters are
// ~1.7× as wide as sixteen Latin ones, so 46% of English bubble lines were cut mid-word
// ("forgot a semicol…") against 5% of zh-TW lines. The cut is now a WIDTH budget, measured in the
// bubble's own font; the box width comes from the same measurement.

// Deterministic stand-in for canvas measureText: Latin/ASCII 5, CJK 11, anything else 12 (emoji).
const measure = (s) => {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    w += cp < 0x2e80 ? (cp > 0x2000 && cp !== 0x2026 && cp !== 0x2014 ? 12 : 5) : 11
  }
  return w
}

describe('fitBubbleText — width budget, not character count (REV-07)', () => {
  it('the budget is 140 scene px of text (chosen from a measured 5-budget simulation)', () => {
    expect(BUBBLE_TEXT_BUDGET).toBe(140)
  })

  it('a line that fits is shown whole, however many characters it has', () => {
    // 18 characters: the old rule cut this to "forgot a semicol…".
    expect(fitBubbleText('forgot a semicolon', 140, measure)).toBe('forgot a semicolon')
    expect(fitBubbleText('why won\'t it work', 140, measure)).toBe('why won\'t it work')
  })

  it('a long spaced line is cut at a word boundary, and the result fits the budget', () => {
    const out = fitBubbleText('one sec — App.jsx is doing something really odd today', 140, measure)
    expect(out.endsWith('…')).toBe(true)
    expect(measure(out)).toBeLessThanOrEqual(140)
    expect(out).toBe('one sec — App.jsx is doing…')      // whole words only
    expect(out).not.toMatch(/\s…$/)
  })

  it('a cut that lands MID-word backs off to the previous space (never "might work bet…")', () => {
    // 27 of 5px graphemes + the ellipsis fill 140 exactly; the 27th lands inside "better".
    expect(fitBubbleText('this pattern might work better for the team', 140, measure)).toBe('this pattern might work…')
    // …but not when backing off would throw away most of the line (one long word early on).
    expect(fitBubbleText('ok Supercalifragilisticexpialidocious', 100, measure)).toBe('ok Supercalifragili…') // 19 graphemes + … = 100; the space is too early to back off to
  })

  it('trailing spaces and punctuation are trimmed before the ellipsis', () => {
    expect(fitBubbleText('skimming App.jsx, looking for the bit that broke', 90, measure)).toBe('skimming App.jsx…')
    expect(fitBubbleText('等等，App.jsx 這篇有點東西要看一下下', 100, measure)).not.toMatch(/[，,\s]…$/)
  })

  it('text with no usable space (CJK, one long word) is cut by width, never beyond the budget', () => {
    const zh = fitBubbleText('光影在這個檔案裡還不夠有層次再調一下', 140, measure)
    expect(zh.endsWith('…')).toBe(true)
    expect(measure(zh)).toBeLessThanOrEqual(140)
    expect(measure(zh.slice(0, -1) + '光…')).toBeGreaterThan(140) // it kept as much as fits
    const word = fitBubbleText('Supercalifragilisticexpialidocious-and-then-some', 100, measure)
    expect(measure(word)).toBeLessThanOrEqual(100)
    expect(word.length).toBeGreaterThan(10) // a hard cut, not an empty word-boundary cut
  })

  it('never splits a grapheme (ZWJ family emoji, flags, skin tones)', () => {
    const family = '👨‍👩‍👧'
    const out = fitBubbleText(`team ${family}${family}${family}${family}${family}${family}${family}${family}${family}${family}`, 200, measure)
    const body = out.replace(/…$/, '')
    // Every family that survives is whole: the ZWJ-joined sequence count matches its component count.
    expect((body.match(/👨‍👩‍👧/g) || []).length * 3).toBe((body.match(/[👨👩👧]/gu) || []).length)
  })

  it('an empty or whitespace message yields itself', () => {
    expect(fitBubbleText('', 140, measure)).toBe('')
  })
})

describe('computeBubbleLayout — box width follows the measured text', () => {
  it('box = measured display width + 18, floored at 48', () => {
    const { lines, boxW } = computeBubbleLayout('forgot a semicolon', measure)
    expect(lines).toEqual(['forgot a semicolon'])
    expect(boxW).toBe(Math.ceil(measure('forgot a semicolon')) + 18)
    expect(computeBubbleLayout('ok', measure).boxW).toBe(48)
  })

  it('the widest possible box is budget + padding', () => {
    const { boxW } = computeBubbleLayout('a'.repeat(400), measure)
    expect(boxW).toBeLessThanOrEqual(BUBBLE_TEXT_BUDGET + 18)
  })

  it('still strips U+FFFD and lone surrogates before fitting', () => {
    const { lines } = computeBubbleLayout('ok\uFFFD \uD800done', measure)
    expect(lines).toEqual(['ok done'])
  })

  it('without a DOM (this suite) the default measure falls back to the estimate and still fits the budget', () => {
    const { lines, boxW } = computeBubbleLayout('this is a fairly long English line that must be cut somewhere')
    expect(lines[0].endsWith('…')).toBe(true)
    expect(boxW).toBeLessThanOrEqual(BUBBLE_TEXT_BUDGET + 18)
  })
})

describe('dashboard duty bubble lines', () => {
  it.each([
    ['流程协调 · 工作项已重开', '', 1, true],
    ['', 'Assigned', 1, false],
    ['正在验证', 'In progress', 2, false],
    ['实现页面上下边距统一'.repeat(3), 'Awaiting receipt', 3, false],
  ])('centers the text block in a %s dashboard bubble', (title, status, lineCount, below) => {
    const layout = computeBubbleLayout(title, measure, status)
    expect(layout.lines).toHaveLength(lineCount)
    const html = renderToStaticMarkup(
      <svg><BehaviorBubble x={0} y={0} message={title || status} layout={layout} below={below} instant /></svg>,
    )
    const [, bodyTop, height] = html.match(/<rect [^>]*\sy="([^"]+)"[^>]*\sheight="([^"]+)"/)
    const [, firstBaseline] = html.match(/<text [^>]*\sy="([^"]+)"/)
    expect(html).toContain('dominant-baseline="alphabetic"')
    const upperPadding = Number(firstBaseline) - Number(bodyTop) - 8
    const lowerPadding = Number(bodyTop) + Number(height) - Number(firstBaseline) - (lineCount - 1) * 14 - 2
    expect(upperPadding).toBeGreaterThan(0)
    expect(lowerPadding).toBe(upperPadding)
  })

  it('left-aligns the title while centering the status on the next line', () => {
    const layout = computeBubbleLayout('Review changes', measure, 'Working')
    expect(layout.lines).toEqual(['Review changes', 'Working'])
    const html = renderToStaticMarkup(<svg><BehaviorBubble x={0} y={0} message="Review changes" layout={layout} instant /></svg>)
    expect(html).toContain('text-anchor="middle"')
    expect(html).toMatch(/<tspan x="-\d+" text-anchor="start">Review changes<\/tspan>/)
    expect(html).toContain('<tspan x="0" dy="14">Working</tspan>')
  })

  it('uses both title lines before truncating', () => {
    const title = 'Review the packaged build and test replay behavior'
    const intact = computeBubbleLayout(title, measure, 'Working')
    expect(intact.lines.slice(0, 2).join(' ')).toBe(title)
    expect(intact.lines[2]).toBe('Working')

    const longWord = 'abcdefghijklmnopqrst abcdefghijklmnopqrstuvwxyz1234'
    const split = computeBubbleLayout(longWord, measure, 'Working')
    expect(split.lines.slice(0, 2).join('')).toBe(longWord)
  })

  it('caps the bubble at three lines and truncates only the title', () => {
    const status = 'Awaiting final sign-off from the review team'
    const long = computeBubbleLayout('光影在這個檔案裡還不夠有層次再調整'.repeat(3), measure, status)
    expect(long.lines).toHaveLength(3)
    expect(long.lines[0]).not.toContain('…')
    expect(long.lines[1]).toMatch(/…$/)
    expect(long.lines[2]).toBe(status)
    expect(long.lines.slice(0, 2).every((line) => measure(line) <= BUBBLE_TEXT_BUDGET)).toBe(true)
    expect(long.boxW).toBe(measure(status) + 18)
  })

  it('keeps a status-only bubble to one line and flips a tall bubble before it clips', () => {
    const statusOnly = computeBubbleLayout('', measure, 'Working')
    const long = computeBubbleLayout('long title '.repeat(12), measure, 'Working')
    const placement = { posX: 100, posY: 125 }
    expect(statusOnly.lines).toEqual(['Working'])
    expect(statusOnly.titleLineCount).toBe(0)
    expect(shouldFlipBubbleBelow({ ...placement, bubbleHeight: statusOnly.boxH })).toBe(false)
    expect(shouldFlipBubbleBelow({ ...placement, bubbleHeight: long.boxH })).toBe(true)
  })
})

describe('one font, two uses (REV-07 risk R2)', () => {
  it('the <text> the bubble renders uses exactly the font the width is measured in', () => {
    const html = renderToStaticMarkup(<svg><BehaviorBubble x={0} y={0} message="hello there" /></svg>)
    const m = html.match(/<text[^>]*font-size="(\d+)"[^>]*font-family="([^"]+)"[^>]*font-weight="(\d+)"/)
    expect(m, 'bubble text rendered').toBeTruthy()
    const family = m[2].replace(/&#x27;/g, "'")
    expect(BUBBLE_FONT).toBe(`${m[3]} ${m[1]}px ${family}`)
    expect(html).toContain('dominant-baseline="middle"')
  })
})

// AVO-161 Wave B (PR #254) added 40 lines per locale that were all wider than the bubble, so the
// office showed "logs never lie; they…" with the point cut off. They were shortened to fit. This is
// a ratchet, not a rule: the pre-existing pools still have long lines (some read fine cut), but a
// new line must not push the count of cut lines up. Lower the ceilings when lines are shortened.
describe('locale bubble pools do not grow more cut-off lines (AVO-161 Wave B)', () => {
  const CUT_CEILING = { en: 58, 'zh-TW': 14 }
  for (const [loc, ceiling] of Object.entries(CUT_CEILING)) {
    it(`${loc}: at most ${ceiling} contextBubbles lines exceed the width budget`, async () => {
      const { default: dict } = await import(`../src/locales/${loc}.json`)
      const cut = Object.values(dict.contextBubbles)
        .filter(Array.isArray)
        .flat()
        .filter((line) => fitBubbleText(line, BUBBLE_TEXT_BUDGET, measure) !== line)
      expect(cut.length).toBeLessThanOrEqual(ceiling)
    })
  }
})
