// T1 Token 治理：基线/自动压缩/交接判定的纯逻辑测试
import { describe, expect, it } from 'vitest'
import type { PersistedState } from './token-governor'
import { DEFAULT_THRESHOLDS, TokenGovernor, type GovernorDecision } from './token-governor'
import { InputDraftTracker } from './input-draft'

interface Harness {
  gov: TokenGovernor
  writes: Array<{ taskId: string; data: string }>
  store: Record<string, PersistedState>
  getNow: () => number
  setNow: (n: number) => void
}

const harness = (
  thresholds?: Partial<typeof DEFAULT_THRESHOLDS>,
  windowTokens?: () => number | undefined,
  canInject?: (taskId: string) => boolean
): Harness => {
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
    thresholds: thresholds === undefined ? undefined : { ...DEFAULT_THRESHOLDS, ...thresholds },
    windowTokens,
    canInject
  })
  return { gov, writes, store, getNow: () => now, setNow: (n) => { now = n } }
}

const snap = (tokens: number | null, requestTokens?: number, sampleKey?: string) => ({
  tokens,
  model: 'm',
  requestTokens: requestTokens ?? tokens,
  sampleKey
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

  it('冷却结束后仍不重复注入：上一条 /compact 未被消费时闩锁保持', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    expect(h.gov.observe('t1', snap(160_000, 160_000, 'first')).compacted).toBe(true)
    expect(h.writes).toHaveLength(1)

    // 5 分钟冷却早已过去，但 token 没有回落——说明上一条压缩命令尚未生效
    h.setNow(h.getNow() + 6 * 60_000)
    for (const key of ['poll-1', 'poll-2', 'poll-3']) {
      expect(h.gov.observe('t1', snap(160_000, 160_000, key)).compacted).toBeUndefined()
    }
    // 同一请求的重复轮询也不得补写第二条
    expect(h.gov.observe('t1', snap(160_000, 160_000, 'poll-3')).compacted).toBeUndefined()
    expect(h.writes).toHaveLength(1)

    // 观察到 token 明显回落 → 压缩已生效，闩锁解除
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 'after-compact')).compacted).toBeUndefined()
    expect(h.store['t1']?.compactPending).toBe(false)

    // 之后再次涨到阈值——这次才允许注入第二条
    h.setNow(h.getNow() + 6 * 60_000)
    expect(h.gov.observe('t1', snap(160_000, 160_000, 'second-episode')).compacted).toBe(true)
    expect(h.writes).toHaveLength(2)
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

  it('窗口取应用设置：1M 下 160k 不压缩；缺省/脏值回 200k 则压缩；显式参数优先', () => {
    let configured = 1_000_000
    const h = harness(undefined, () => configured)
    expect(h.gov.observe('t1', snap(160_000)).compacted).toBeUndefined()

    configured = 200_000
    h.setNow(h.getNow() + 1_000)
    expect(h.gov.observe('t1', snap(160_000)).compacted).toBe(true)

    configured = 0 // 非法值 → 缺省 200k
    const h2 = harness(undefined, () => configured)
    expect(h2.gov.observe('t1', snap(160_000)).compacted).toBe(true)

    const h3 = harness(undefined, () => 1_000_000)
    expect(h3.gov.observe('t1', snap(160_000), 200_000).compacted).toBe(true)
  })

  it('忙碌期不注入压缩（防键入排队）；转空闲后下一次采样只注入一次', () => {
    let busy = true
    const h = harness(undefined, undefined, () => !busy)
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    for (let i = 0; i < 5; i++) {
      h.setNow(h.getNow() + 60_000)
      expect(h.gov.observe('t1', snap(180_000)).compacted).toBeUndefined()
    }
    expect(h.writes).toHaveLength(0)
    expect(h.store['t1']?.samples).toHaveLength(10) // 忙碌期高占用样本不进基线

    busy = false
    h.setNow(h.getNow() + 60_000)
    expect(h.gov.observe('t1', snap(180_000)).compacted).toBe(true)
    expect(h.writes).toHaveLength(1)
  })

  it('任务空闲但输入框有未提交内容时不注入；提交清空后下一次采样注入一次', () => {
    const drafts = new InputDraftTracker()
    // 真实接线口径：idle 且输入框为空才放闸
    const h = harness(undefined, undefined, (id) => !drafts.hasDraft(id))
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))

    drafts.note('t1', '正在写需求') // 自动交接的新窗口：任务空闲但用户正在输入
    for (let i = 0; i < 5; i++) {
      h.setNow(h.getNow() + 60_000)
      expect(h.gov.observe('t1', snap(180_000)).compacted).toBeUndefined()
    }
    expect(h.writes).toHaveLength(0)
    expect(h.store['t1']?.samples).toHaveLength(10) // 输入期高占用样本同样不进基线

    drafts.note('t1', '\r') // 用户输入完成并提交
    h.setNow(h.getNow() + 60_000)
    expect(h.gov.observe('t1', snap(180_000)).compacted).toBe(true)
    expect(h.writes).toHaveLength(1)
  })

  it('窗口未知/空采样不误判；token 为 null 直接忽略', () => {
    const h = harness()
    expect(h.gov.observe('t1', snap(null))).toEqual({})
    expect(h.store['t1']).toBeUndefined()
    expect(h.gov.observe('t1', snap(10))).toEqual({})
    expect(h.store['t1']?.samples).toEqual([10])
  })

  // 2026-12-02：请求级去重——2s 轮询反复读到同一 msgId 只观察一次
  it('同一 sampleKey 重复轮询：只进一次基线、不重复注入压缩', () => {
    const h = harness()
    h.gov.observe('t1', snap(1_000, 1_000, 'msg-1'))
    for (let i = 0; i < 8; i++) h.gov.observe('t1', snap(1_000, 1_000, 'msg-1'))
    expect(h.store['t1']?.samples).toEqual([1_000])

    const d = h.gov.observe('t1', snap(160_000, 160_000, 'msg-2'))
    expect(d.compacted).toBe(true)
    for (let i = 0; i < 4; i++) {
      h.setNow(h.getNow() + 60_000) // 4 分钟后仍在 5 分钟冷却内
      expect(h.gov.observe('t1', snap(160_000, 160_000, 'msg-2')).compacted).toBeUndefined()
    }
    expect(h.writes).toHaveLength(1)
    expect(h.store['t1']?.samples).toEqual([1_000])
  })

  it('忙碌期错过的注入：转空闲后同一请求的重复轮询仍补注入一次', () => {
    let busy = true
    const h = harness(undefined, undefined, () => !busy)
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000, 1_000, `warm-${i}`))

    h.setNow(h.getNow() + 60_000)
    expect(h.gov.observe('t1', snap(180_000, 180_000, 'same-msg')).compacted).toBeUndefined()
    expect(h.store['t1']?.samples).toHaveLength(10) // 忙碌期高占用样本不进基线
    expect(h.store['t1']?.samples?.every((v) => v === 1_000)).toBe(true)

    busy = false
    h.setNow(h.getNow() + 60_000)
    expect(h.gov.observe('t1', snap(180_000, 180_000, 'same-msg')).compacted).toBe(true)
    expect(h.writes).toHaveLength(1)
    h.setNow(h.getNow() + 60_000)
    expect(h.gov.observe('t1', snap(180_000, 180_000, 'same-msg')).compacted).toBeUndefined()
    expect(h.writes).toHaveLength(1)
  })

  it('交接判定用当前请求 token，而非压缩那一刻的陈旧快照', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000, 1_000, `warm-${i}`))
    h.gov.observe('t1', snap(160_000, 160_000, 'hot'))

    // 压缩后先回落到常规水平：不应因压缩时的高值误报交接
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(1_000, 1_000, 'back')).handoff).toBeUndefined()

    // 随后两个新请求又升高：按当前值连续 2 次 → 交接，tokens 取当前值
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 'rehigh-1')).handoff).toBeUndefined()
    h.setNow(h.getNow() + 2_000)
    const d = h.gov.observe('t1', snap(90_000, 90_000, 'rehigh-2'))
    expect(d.handoff).toMatchObject({ tokens: 90_000, reason: 'still-high' })
  })

  // R1：冷恢复宽限——首采样不进基线，60s 内不自动压缩
  it('markColdResume：恢复后首采样不进基线，60s 内不压缩，宽限后恢复压缩', () => {
    const h = harness()
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000, 1_000, `warm-${i}`))
    h.gov.markColdResume('t1')

    expect(h.gov.observe('t1', snap(160_000, 160_000, 'resumed-1')).compacted).toBeUndefined()
    expect(h.store['t1']?.samples).toHaveLength(10) // 首个高占用样本未进基线
    h.setNow(h.getNow() + 30_000)
    expect(h.gov.observe('t1', snap(160_000, 160_000, 'resumed-2')).compacted).toBeUndefined()
    h.setNow(h.getNow() + 40_000) // 累计 70s > 60s 宽限
    expect(h.gov.observe('t1', snap(160_000, 160_000, 'resumed-3')).compacted).toBe(true)
  })

  // R2：收工压缩——共用保留指令，重置交接计数
  it('wrapupCompact：注入带保留指令的 /compact 并重置交接状态', () => {
    const h = harness()
    h.gov.wrapupCompact('t1')
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0]?.data).toContain('/compact')
    expect(h.writes[0]?.data).toContain('保留：任务目标')
    expect(h.store['t1']?.postCompactTokens).toBeNull()
    expect(h.store['t1']?.highAfterCompact).toBe(0)
  })

  // 2026-12-02 所有者反馈：治理器注入的 /compact 不进 inputDraft（它只记用户键入），
  // 闸门看不见自己写进输入框的命令，token 采样一波动就堆第二条——此处回归。
  it('治理器注入的 /compact 纳入闸门：token 采样波动时不在同一输入框堆第二条', () => {
    const drafts = new InputDraftTracker()
    let h: Harness
    // 真实接线口径（ipc.ts:1885）：idle 且输入框为空 且 治理器无待消费注入
    h = harness(undefined, undefined, (id) =>
      !drafts.hasDraft(id) && !h.gov.hasInjectedCompact(id)
    )
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000))
    expect(h.gov.observe('t1', snap(160_000)).compacted).toBe(true)
    expect(h.writes).toHaveLength(1)
    // 治理器走 pty.write，inputDraft 看不见——旧逻辑正因如此放行第二条
    expect(drafts.hasDraft('t1')).toBe(false)
    expect(h.gov.hasInjectedCompact('t1')).toBe(true)

    // 采样跌破阈值（148k/200k=74%）但较注入值仅回落 7.5%——不应认定 /compact 已消费
    h.setNow(h.getNow() + 2_000)
    h.gov.observe('t1', snap(148_000))
    expect(h.gov.hasInjectedCompact('t1')).toBe(true)

    // 冷却早已过去、token 回到阈值：闸门仍关闭，不再堆第二条
    h.setNow(h.getNow() + 6 * 60_000)
    expect(h.gov.observe('t1', snap(160_000)).compacted).toBeUndefined()
    expect(h.writes).toHaveLength(1)

    // 真正回落 10% 以上（140k < 160k×0.9）→ 认定已消费，闸门恢复
    h.setNow(h.getNow() + 2_000)
    h.gov.observe('t1', snap(140_000))
    expect(h.gov.hasInjectedCompact('t1')).toBe(false)
    h.setNow(h.getNow() + 6 * 60_000)
    expect(h.gov.observe('t1', snap(160_000)).compacted).toBe(true)
    expect(h.writes).toHaveLength(2)
  })

  it('wrapupCompact/compactNow 也置位注入闸门，直到 token 明显回落才恢复', () => {
    const h = harness()
    h.gov.wrapupCompact('t1')
    expect(h.gov.hasInjectedCompact('t1')).toBe(true)
    expect(h.store['t1']?.compactInjectedTokens).toBe(0) // 尚无采样基准

    h.gov.observe('t1', snap(1_000))
    h.gov.compactNow('t1')
    expect(h.gov.hasInjectedCompact('t1')).toBe(true)
    expect(h.store['t1']?.compactInjectedTokens).toBe(1_000)

    h.gov.observe('t1', snap(950)) // 仅回落 5% → 仍视作未消费
    expect(h.gov.hasInjectedCompact('t1')).toBe(true)
    h.gov.observe('t1', snap(800)) // 回落 20% → 认定已消费
    expect(h.gov.hasInjectedCompact('t1')).toBe(false)
  })

  it('交接节流 10 分钟后可再次提示；「稍后」静默 30 分钟并重置计数', () => {
    // 基线窗口放大，避免高占用样本把基线本身抬高（本例只验节流/静默的时序语义）
    const h = harness({ baselineWindow: 30 })
    for (let i = 0; i < 10; i++) h.gov.observe('t1', snap(1_000, 1_000, `warm-${i}`))
    h.gov.observe('t1', snap(160_000, 160_000, 'hot'))
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's1')).handoff).toBeUndefined()
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's2')).handoff?.reason).toBe('still-high')

    // 冷却期内即使继续高占用也不再提示
    h.setNow(h.getNow() + 2_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's3')).handoff).toBeUndefined()

    // 冷却结束后需重新累计 2 个新请求
    h.setNow(h.getNow() + 10 * 60_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's4')).handoff).toBeUndefined()
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's5')).handoff?.reason).toBe('still-high')

    // 点「稍后」：30 分钟内沉默，且计数清零后需重新累计
    h.gov.snooze('t1')
    h.setNow(h.getNow() + 30 * 60_000 + 1_000)
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's6')).handoff).toBeUndefined()
    expect(h.gov.observe('t1', snap(90_000, 90_000, 's7')).handoff?.reason).toBe('still-high')
  })
})
