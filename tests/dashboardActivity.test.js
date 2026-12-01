import { afterEach, describe, expect, it, vi } from 'vitest'
import { mergeActivityPage, requestActivityPage } from '../src/inference/dashboardActivity.js'

const binding = { project: '/fixture/project', task: 'office-task' }
const item = (seq, status = 'assigned') => ({
  id: `duty-${seq}`, seq, work_title: `Task ${seq}`, actor_member_id: 'executor-51', status,
  created_at: '2026-11-30T12:00:00.000001Z',
})
const reply = (fields = {}) => new Response(JSON.stringify({ ok: true, data: {
  ...binding, coverage: 'complete', version: 1, revision: 4, rows: [item(21)], next_before: null, ...fields,
} }))

afterEach(() => vi.unstubAllGlobals())

describe('Dashboard task records', () => {
  it('uses the fixed binding and exclusive cursor, accepting owners outside the displayed roster', async () => {
    const fetch = vi.fn().mockResolvedValue(reply())
    vi.stubGlobal('fetch', fetch)
    const result = await requestActivityPage(binding, 'duty-22', undefined)
    expect(fetch).toHaveBeenCalledWith('/api/visualization/activity?project=%2Ffixture%2Fproject&task=office-task&before=duty-22',
      expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }))
    expect(result).toEqual({ rows: [item(21)], next: null, coverage: 'complete', revision: 4 })
  })

  it('rejects another task, a repeated boundary, bad cursor and oversized data', async () => {
    const huge = new Response('x'.repeat(33 * 1024))
    const fetch = vi.fn().mockResolvedValueOnce(reply({ task: 'wrong-task' }))
      .mockResolvedValueOnce(reply({ rows: [item(22)] }))
      .mockResolvedValueOnce(reply({ next_before: 'wrong-cursor' }))
      .mockResolvedValueOnce(huge)
    vi.stubGlobal('fetch', fetch)
    for (let i = 0; i < 4; i++) {
      await expect(requestActivityPage(binding, 'duty-22')).rejects.toThrow('read-failed')
    }
  })

  it('binds replay duty pages to the exact revision, step, and role', async () => {
    const history = { revision: 'a'.repeat(64), step: 204, member: 'executor-51',
      recordedAt: '2026-11-30T12:05:00Z' }
    const fields = { revision: history.revision, step: history.step, member: history.member }
    const completed = item(21, 'consumed')
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ ...fields, rows: [completed, item(20), {
        ...item(19, 'skipped'), updated_at: '2026-11-30T12:05:01Z',
      }, { ...item(18, 'consumed'), actor_member_id: 'executor-2' }] }))
      .mockResolvedValueOnce(reply({ ...fields, step: 203 }))
      .mockResolvedValueOnce(reply({ ...fields, member: null }))
      .mockResolvedValueOnce(reply({ ...fields, revision: 'b'.repeat(64) }))
    vi.stubGlobal('fetch', fetch)
    await expect(requestActivityPage({ ...binding, history }, null)).resolves.toMatchObject({
      rows: [completed], coverage: 'partial',
    })
    expect(fetch.mock.calls[0][0]).toBe('/api/visualization/history/duties?project=%2Ffixture%2Fproject&task=office-task'
      + `&revision=${history.revision}&step=204&member=executor-51`)
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(requestActivityPage({ ...binding, history }, null)).rejects.toThrow('read-failed')
    }
  })

  it('keeps bounded pages as a deduplicated list ordered by dispatch time and sequence', () => {
    const first = { rows: [item(23), item(22), item(21)], revision: 4, coverage: 'complete', next: 'duty-21' }
    const older = { rows: [item(22, 'entered'), item(20), item(19)], revision: 4, coverage: 'partial', next: null }
    const loaded = mergeActivityPage(first, older, first.next)
    expect(loaded.rows.map((row) => row.seq)).toEqual([23, 22, 21, 20, 19])
    expect(loaded.rows[1].status).toBe('entered')
    expect(loaded.coverage).toBe('partial')
    expect(loaded.next).toBeNull()
  })
})
