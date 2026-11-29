import './test-setup'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VISUAL_TITLE_KEYS, visualStateOf } from './components/statusVisual'
import { emitTaskData } from './store'
import { makeTask } from './test-helpers'

/**
 * visualStateOf（v2.3.0 确认单 1.16 + 既有语义钉住）。
 * activityMap 无条目时的字节启发读 store 模块级的「最近 PTY 输出时刻」——
 * 用 emitTaskData 写入、显式传 now 推进时间；任务 id 递增避免用例间串台。
 */

let seq = 0
function task(status: 'running' | 'stopped' | 'exited' = 'running'): ReturnType<typeof makeTask> {
  seq += 1
  return makeTask({ id: `sv-${seq}`, projectId: 'p-sv', name: `t${seq}`, status })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('visualStateOf · 1.16：running 且待答复先于 closed', () => {
  it('running + awaiting + tab 未打开 → awaiting（推翻 v0.4.5「tab 未开恒灰」）', () => {
    expect(visualStateOf(task(), 'awaiting', false)).toBe('awaiting')
  })

  it('running + awaiting + tab 已打开 → awaiting（既有语义不变）', () => {
    expect(visualStateOf(task(), 'awaiting', true)).toBe('awaiting')
  })

  it('stopped / exited + 残留 awaiting + tab 未打开 → closed / exited（只有 running 才可能待答复）', () => {
    expect(visualStateOf(task('stopped'), 'awaiting', false)).toBe('closed')
    expect(visualStateOf(task('exited'), 'awaiting', false)).toBe('exited')
  })
})

describe('visualStateOf · 既有语义逐一钉住', () => {
  it('tab 未打开：running 无活动态 → closed；busy / idle 活动态 → 仍 closed（只有 awaiting 穿透）', () => {
    expect(visualStateOf(task(), undefined, false)).toBe('closed')
    expect(visualStateOf(task(), 'busy', false)).toBe('closed')
    expect(visualStateOf(task(), 'idle', false)).toBe('closed')
  })

  it('stopped：tab 已开 → stopped，未开 → closed；exited：无论 tab 开合 → exited', () => {
    expect(visualStateOf(task('stopped'), undefined, true)).toBe('stopped')
    expect(visualStateOf(task('stopped'), 'busy', false)).toBe('closed')
    expect(visualStateOf(task('exited'), undefined, true)).toBe('exited')
    expect(visualStateOf(task('exited'), 'busy', false)).toBe('exited')
  })

  it('running + 无活动态 + tab 已开：字节启发——最近 4s 内有 PTY 输出 → busy，无输出或超窗 → idle（兜底永不产生红）', () => {
    vi.useFakeTimers() // 冻结 Date.now：lastDataAt 与 now 严格相等，窗口边界可精确断言
    const fresh = task()
    emitTaskData({ taskId: fresh.id, data: 'working' })
    const now = Date.now()
    expect(visualStateOf(fresh, undefined, true, now)).toBe('busy')
    expect(visualStateOf(fresh, undefined, true, now + 3_999)).toBe('busy')
    expect(visualStateOf(fresh, undefined, true, now + 4_000)).toBe('idle')
    expect(visualStateOf(task(), undefined, true, now)).toBe('idle') // 从无字节记录 → 绿
  })

  it('running + 活动态 → 活动态优先于字节启发', () => {
    vi.useFakeTimers()
    const t = task()
    emitTaskData({ taskId: t.id, data: 'working' }) // 字节层面是「刚有输出」
    expect(visualStateOf(t, 'idle', true, Date.now())).toBe('idle')
    expect(visualStateOf(t, 'awaiting', true, Date.now())).toBe('awaiting')
  })

  it('data-visual 取值集合不变：六个视觉态各有标题键', () => {
    expect(Object.keys(VISUAL_TITLE_KEYS).sort()).toEqual([
      'awaiting',
      'busy',
      'closed',
      'exited',
      'idle',
      'stopped'
    ])
  })
})
