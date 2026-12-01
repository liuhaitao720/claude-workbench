/**
 * T1 Token 治理核心（设计_设计_CodeBuddyCLI与Token治理方案.md §7）：
 * - 常规基线 = 最近 N 个非压缩请求的输入 token 滚动平均（按任务存，跨重启持久化）
 * - 上下文占用 ≥ 阈值（默认 75% 窗口）且过冷却 → 自动 /compact（带保留指令）
 * - 压缩后 token 仍明显高于基线（默认 2×且 > 40% 窗口）连续 2 个采样 → 建议交接
 * 纯逻辑 + 注入依赖（时钟/持久化/PTY 写入），不依赖 electron，便于单测。
 */
import type { AgentUsageSnapshot } from '../shared/types'

export interface HandoffSuggestEvent {
  taskId: string
  tokens: number
  baseline: number
  ratio: number
  reason: 'still-high' | 'frequent-compaction'
}

export interface GovernorDecision {
  /** 已注入压缩指令 */
  compacted?: boolean
  /** 建议切换上下文并交接 */
  handoff?: HandoffSuggestEvent
}

export interface PersistedState {
  /** 最近请求的输入 token 样本（上限 N） */
  samples: number[]
  lastCompactAt: number
  lastTokens: number
  /** 最近一次压缩后的 token 数（token 骤降视为压缩完成） */
  postCompactTokens: number | null
  /** 压缩后仍高的连续采样数 */
  highAfterCompact: number
  /** 用户点「稍后」后的静默截止时刻 */
  suppressedUntil: number
  /** 本任务是否已提示过交接（避免重复打扰） */
  handoffNotified: boolean
}

const EMPTY: PersistedState = {
  samples: [],
  lastCompactAt: 0,
  lastTokens: 0,
  postCompactTokens: null,
  highAfterCompact: 0,
  suppressedUntil: 0,
  handoffNotified: false
}

export interface GovernorThresholds {
  /** 自动压缩：占用 ≥ 窗口 × 此比例 */
  compactRatio: number
  /** 两次压缩最小间隔（毫秒） */
  compactCooldownMs: number
  /** 交接：压缩后 token > 基线 × 此倍率 */
  handoffRatio: number
  /** 交接：压缩后 token 占窗口比例下限（防小样本放大） */
  minWindowRatio: number
  /** 基线样本窗口 */
  baselineWindow: number
  /** 连续高采样数 */
  highSamples: number
  /** 交接提示节流间隔 */
  handoffCooldownMs: number
}

export const DEFAULT_THRESHOLDS: GovernorThresholds = {
  compactRatio: 0.75,
  compactCooldownMs: 5 * 60_000,
  handoffRatio: 2.0,
  minWindowRatio: 0.4,
  baselineWindow: 10,
  highSamples: 2,
  handoffCooldownMs: 10 * 60_000
}

export interface GovernorDeps {
  now: () => number
  load: () => Record<string, PersistedState>
  save: (all: Record<string, PersistedState>) => void
  /** 向任务 PTY 写入指令（压缩/模型面板） */
  write: (taskId: string, data: string) => void
  /** 压缩指令（按任务 agent 适配器生成） */
  compactCommand: (instruction: string, taskId: string) => string
  thresholds?: GovernorThresholds
}

const COMPACT_INSTRUCTION =
  '保留：任务目标、已完成/未完成、关键决策、改动文件、下一步。请压缩上下文。'

export class TokenGovernor {
  private readonly cfg: GovernorThresholds

  constructor(private readonly deps: GovernorDeps) {
    this.cfg = { ...DEFAULT_THRESHOLDS, ...deps.thresholds }
  }

  /** 用户点「稍后」：静默 30 分钟 */
  snooze(taskId: string, ms = 30 * 60_000): void {
    const all = this.deps.load()
    const st = { ...EMPTY, ...(all[taskId] ?? {}) }
    all[taskId] = { ...st, suppressedUntil: this.deps.now() + ms }
    this.deps.save(all)
  }

  /** 用户点「仅压缩」：手动触发；若距上次压缩过近则直接建议交接 */
  compactNow(taskId: string): GovernorDecision {
    const now = this.deps.now()
    const all = this.deps.load()
    const st = { ...EMPTY, ...(all[taskId] ?? {}) }
    const frequent = st.lastCompactAt > 0 && now - st.lastCompactAt < this.cfg.compactCooldownMs / 2
    all[taskId] = { ...st, lastCompactAt: now, postCompactTokens: null, highAfterCompact: 0 }
    this.deps.save(all)
    this.deps.write(taskId, this.deps.compactCommand(COMPACT_INSTRUCTION, taskId))
    if (!frequent) return {}
    const baseline = st.samples.length > 0 ? st.samples.reduce((a, b) => a + b, 0) / st.samples.length : 0
    return {
      handoff: {
        taskId,
        tokens: st.lastTokens,
        baseline: Math.round(baseline),
        ratio: baseline > 0 ? Number((st.lastTokens / baseline).toFixed(2)) : 0,
        reason: 'frequent-compaction'
      }
    }
  }

  /**
   * 观察一次用量采样，返回本轮决策。
   * window 缺省按 200k（claude 内置；codebuddy 多数模型同窗口，未知时按此保守值）。
   */
  observe(
    taskId: string,
    snapshot: AgentUsageSnapshot,
    windowTokens: number = 200_000
  ): GovernorDecision {
    const tokens = snapshot.tokens
    if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return {}

    const now = this.deps.now()
    const all = this.deps.load()
    const st: PersistedState = { ...EMPTY, ...(all[taskId] ?? {}) }
    const decision: GovernorDecision = {}
    const window = windowTokens > 0 ? windowTokens : 200_000

    // 压缩识别：token 较上次骤降（≥40%）视为压缩完成，本样本不进基线
    const compacted = st.lastTokens > 0 && tokens < st.lastTokens * 0.6
    const requestTokens = snapshot.requestTokens ?? tokens
    const samplesBefore = st.samples
    let addedSample = false
    if (compacted) {
      st.postCompactTokens = tokens
      st.highAfterCompact = 0
      st.handoffNotified = false
    } else if (requestTokens > 0) {
      st.samples = [...st.samples, requestTokens].slice(-this.cfg.baselineWindow)
      addedSample = true
    }
    st.lastTokens = tokens

    const baseline =
      st.samples.length > 0
        ? st.samples.reduce((a, b) => a + b, 0) / st.samples.length
        : 0

    // 自动压缩：占用超阈值且过冷却，且未在静默期
    if (
      tokens / window >= this.cfg.compactRatio &&
      now - st.lastCompactAt >= this.cfg.compactCooldownMs &&
      now >= st.suppressedUntil
    ) {
      this.deps.write(taskId, this.deps.compactCommand(COMPACT_INSTRUCTION, taskId))
      st.lastCompactAt = now
      // 触发压缩的本轮请求不作为「常规请求」进基线（否则基线被高占用样本污染）
      if (addedSample) st.samples = samplesBefore
      decision.compacted = true
    }

    // 交接判定：压缩后仍明显高于基线，连续 N 个采样；或压缩过于频繁
    if (st.postCompactTokens !== null && now >= st.suppressedUntil && !st.handoffNotified) {
      const ratio = baseline > 0 ? st.postCompactTokens / baseline : 0
      const stillHigh =
        ratio > this.cfg.handoffRatio && st.postCompactTokens / window > this.cfg.minWindowRatio
      st.highAfterCompact = stillHigh ? st.highAfterCompact + 1 : 0

      if (st.highAfterCompact >= this.cfg.highSamples) {
        decision.handoff = {
          taskId,
          tokens: st.postCompactTokens,
          baseline: Math.round(baseline),
          ratio: Number(ratio.toFixed(2)),
          reason: 'still-high'
        }
        st.suppressedUntil = now + this.cfg.handoffCooldownMs
        st.handoffNotified = true
      }
    }

    all[taskId] = st
    this.deps.save(all)
    return decision
  }
}
