// T1 Token 治理：基线/自动压缩/交接判定的纯逻辑测试
import { describe, expect, it } from 'vitest'
import type { PersistedState } from './token-governor'
import { DEFAULT_THRESHOLDS, TokenGovernor, type GovernorDecision } from './token-governor'

interface Harness {
  gov: TokenGovernor
  writes: Array<{ taskId: string; data: string }>
  store: Record<string, PersistedState>
  getNow: () => number
  setNow: (n: number) => void
}

const harness = (thresholds?: Partial<typeof DEFAULT_THRESHOLDS>): Harness => {
  let now = 1_000_000
  const store: Record<string, PersistedState> = {}
  const writes: Array<{ taskId: string; data: string }> = []
  const gov = new TokenGovernor({
    now: () => now,
    load: () => ({ ...store }),
    save: (all) => {
      for (const k of Object.keys(store)) delete store[k]
      Object.assign(store, all)
    },
    write: (taskId, data) => writes.push({ taskId, data }),
    compactCommand: (s) => `/compact ${s}\r`,
    thresholds: thresholds === undefined ? undefined : { ...DEFAULT_THRESHOLDS, ...thresholds }
  })
  return { gov, writes, store, getNow: () => now, setNow: (n) => { now = n } }
}

const snap = (tokens: number | null, requestTokens?: number) => ({
  tokens,
  model: 'm',
  requestTokens: requestTokens ?? tokens
})

describe('T1 TokenGovernor', () => {
  it('滚动基线取最近 N 个常规请求均值，不触发压缩/交接', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000 + i * 10))
    expect(h.store['t1']?.samples).toHaveLength(DEFAULT_THRESHOLDS.baselineWindow)
    expect(h.writes).toHaveLength(0)
  })

  it('占用达阈值自动压缩一次，冷却内不重复；压缩样本不污染基线', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    const d1: GovernorDecision = h.gov.observe('t1', snap(160_000))
    expect(d1.compacted).toBe(true)
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0]?.data).toContain('/compact')
    expect(h.store['t1']?.samples).toHaveLength(10) // 高占用样本被剔除

    h.setNow(h.getNow() + 1000)
    expect(h.gov.observe('t1', snap(160_000)).compacted).toBeUndefined()
    expect(h.writes).toHaveLength(1)
  })

  it('压缩后 token 仍高于基线且占窗口 >40%：连续两采样后建议交接', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    h.gov.observe('t1', snap(160_000)) // 自动压缩，postCompact=null 直到 token 骤降

    // 模拟压缩完成：token 骤降但仍是基线的 100 倍且 >40% 窗口
    h.setNow(h.getNow() + 2_000)
    const a = h.gov.observe('t1', snap(90_000, 90_000))
    expect(a.handoff).toBeUndefined()
    h.setNow(h.getNow() + 2_000)
    const b = h.gov.observe('t1', snap(90_000, 90_000))
    expect(b.handoff).toMatchObject({ taskId: 't1', reason: 'still-high' })
    expect(b.handoff?.ratio).toBeGreaterThan(2)
    expect(h.store['t1']?.suppressedUntil).toBeGreaterThan(h.getNow())
  })

  it('压缩后 token 回到常规水平：不提示交接', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    h.gov.observe('t1', snap(160_000))
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(1_200)).handoff).toBeUndefined()
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(1_200)).handoff).toBeUndefined()
  })

  it('snooze 静默期内不出交接；compactNow 手动重置冷却', () => {
    const h = harness()
    h.gov.snooze('t1', 60_000)
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    h.gov.observe('t1', snap(160_000))
    h.setNow(h.getNow() + 1_000)
    expect(h.gov.observe('t1', snap(90_000)).handoff).toBeUndefined()

    const before = h.writes.length
    h.gov.compactNow('t1')
    expect(h.writes).toHaveLength(before + 1)
    expect(h.store['t1']?.lastCompactAt).toBe(h.getNow())
  })

  it('窗口未知/空采样不误判；token 为 null 直接忽略', () => {
    const h = harness()
    expect(h.gov.observe('t1', snap(null))).toEqual({})
    expect(h.store['t1']).toBeUndefined()
    expect(h.gov.observe('t1', snap(10))).toEqual({})
    expect(h.store['t1']?.samples).toEqual([10])
  })
})
