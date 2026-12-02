/**
 * T1 Token 治理核心（设计_设计_CodeBuddyCLI与Token治理方案.md §7）：
 * - 常规基线 = 最近 N 个非压缩请求的输入 token 滚动平均（按任务存，跨重启持久化）
 * - 上下文占用 ≥ 阈值（默认 75% 窗口）且过冷却、任务空闲且输入框为空 → 自动 /compact（带保留指令）
 *   （忙碌期不注入——CLI 会缓冲键入，任务结束后会连串执行积压的压缩指令；
 *    输入中有未提交内容也不注入——否则 /compact 会插进用户正在输入的文字里）
 * - 压缩后 token 仍明显高于基线（默认 2×且 > 40% 窗口）连续 2 个**请求** → 建议交接；
 *   判定用当前请求 token（非压缩那一刻的陈旧快照），触发后冷却 10 分钟、重新计数
 * - 请求级去重：2s 轮询尾读会把同一 msgId 反复喂入，同键只观察一次（防基线污染/重复注入）
 * 纯逻辑 + 注入依赖（时钟/持久化/PTY 写入），不依赖 electron，便于单测。
 */
import type { AgentUsageSnapshot } from '../shared/types'
import { normalizeContextWindowTokens } from '../shared/context-window'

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
  /** 压缩识别标记（token 骤降时记录当时的 token；交接判定改用当前请求 token） */
  postCompactTokens: number | null
  /** 压缩后仍高的连续请求数 */
  highAfterCompact: number
  /** 用户点「稍后」或交接提示后的静默截止时刻 */
  suppressedUntil: number
  /** 上次已处理的请求级采样键（同键轮询不再重复观察） */
  lastSampleKey: string
  /** 冷回放恢复后的首个采样不进基线 */
  skipBaselineOnce: boolean
  /** 冷回放恢复后的压缩抑制截止时刻（60 秒内不自动压缩） */
  resumeGraceUntil: number
  /** /compact 已注入但尚未观察到 token 回落——期间不再写入第二条（防连串堆叠） */
  compactPending: boolean
  /** 触发上一次自动压缩时的 token 数（回落到其 90% 以下才认定压缩已生效） */
  compactPendingTokens: number
  /**
   * 2026-12-02 所有者反馈：治理器注入的 /compact 直接走 pty.write，不经过
   * inputDraft.note——「输入框不为空不注入」的闸门看不见自己写进去的命令，
   * 于是 token 采样一波动就会在同一输入框里堆第二条。本标记由所有注入路径
   * （自动/收工/手动）统一置位，token 回落后清除；canInject 闸门据此裁决。
   */
  compactInjected: boolean
  /** 注入时的 token 数——独立基准，不受 compactPending 闩锁复位影响 */
  compactInjectedTokens: number
}

const EMPTY: PersistedState = {
  samples: [],
  lastCompactAt: 0,
  lastTokens: 0,
  postCompactTokens: null,
  highAfterCompact: 0,
  suppressedUntil: 0,
  lastSampleKey: '',
  skipBaselineOnce: false,
  resumeGraceUntil: 0,
  compactPending: false,
  compactPendingTokens: 0,
  compactInjected: false,
  compactInjectedTokens: 0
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
  /** 当前窗口 token 数（v2.4.0 由应用设置提供；读数即时生效，缺省 200k） */
  windowTokens?: () => number | undefined
  /**
   * 允许注入压缩指令的闸门（v2.4.0）：agent 忙碌时 CLI 会把键入缓冲到任务结束，
   * 期间连续注入会在结束后连串压缩；输入框有未提交内容时注入会插进用户文字里。
   * 主进程按「任务 idle 且输入框为空」裁决，缺省=true 保持纯逻辑测试与既有调用行为。
   */
  canInject?: (taskId: string) => boolean
}

/** 压缩保留指令（自动压缩 / 收工压缩共用，避免两处措辞漂移） */
export const COMPACT_INSTRUCTION =
  '保留：任务目标、已完成/未完成、关键决策、改动文件、下一步。请压缩上下文。'

export class TokenGovernor {
  private readonly cfg: GovernorThresholds

  constructor(private readonly deps: GovernorDeps) {
    this.cfg = { ...DEFAULT_THRESHOLDS, ...deps.thresholds }
  }

  /** 窗口大小：显式参数优先，否则取应用设置；脏值归一为缺省 200k */
  private window(override?: number): number {
    if (override !== undefined && Number.isFinite(override) && override > 0) return Math.round(override)
    return normalizeContextWindowTokens(this.deps.windowTokens?.())
  }

  /**
   * R1 冷回放防护：用户坚持恢复陈旧会话时登记宽限——
   * 恢复后首个采样不进滚动基线，60 秒内不自动压缩（避免刚恢复就连环压缩）。
   */
  markColdResume(taskId: string, ms = 60_000): void {
    const all = this.deps.load()
    const st = { ...EMPTY, ...(all[taskId] ?? {}) }
    all[taskId] = { ...st, skipBaselineOnce: true, resumeGraceUntil: this.deps.now() + ms }
    this.deps.save(all)
  }

  /**
   * 治理器是否已向该任务注入 /compact 且尚未观察到 token 回落。
   * canInject 闸门用它补足 inputDraft 的盲区——后者只记录用户键入，
   * 看不见治理器自己写进 PTY 的命令（否则输入框会堆两条相同的压缩指令）。
   */
  hasInjectedCompact(taskId: string): boolean {
    return this.deps.load()[taskId]?.compactInjected === true
  }

  /** R2 收工前压缩：注入保留指令并重置交接计数（不频繁判定，write 可远程覆盖） */
  wrapupCompact(taskId: string, write?: (taskId: string, data: string) => void): void {
    const all = this.deps.load()
    const st = { ...EMPTY, ...(all[taskId] ?? {}) }
    all[taskId] = {
      ...st,
      lastCompactAt: this.deps.now(),
      postCompactTokens: null,
      highAfterCompact: 0,
      compactInjected: true,
      compactInjectedTokens: st.lastTokens,
      compactPending: true,
      compactPendingTokens: st.lastTokens
    }
    this.deps.save(all)
    ;(write ?? this.deps.write)(taskId, this.deps.compactCommand(COMPACT_INSTRUCTION, taskId))
  }

  /** 用户点「稍后」：静默 30 分钟并清零连续计数（冷却结束后需重新累计） */
  snooze(taskId: string, ms = 30 * 60_000): void {
    const all = this.deps.load()
    const st = { ...EMPTY, ...(all[taskId] ?? {}) }
    all[taskId] = { ...st, suppressedUntil: this.deps.now() + ms, highAfterCompact: 0 }
    this.deps.save(all)
  }

  /** 用户点「仅压缩」：手动触发；若距上次压缩过近则直接建议交接 */
  compactNow(taskId: string): GovernorDecision {
    const now = this.deps.now()
    const all = this.deps.load()
    const st = { ...EMPTY, ...(all[taskId] ?? {}) }
    const frequent = st.lastCompactAt > 0 && now - st.lastCompactAt < this.cfg.compactCooldownMs / 2
    all[taskId] = {
      ...st,
      lastCompactAt: now,
      postCompactTokens: null,
      highAfterCompact: 0,
      compactInjected: true,
      compactInjectedTokens: st.lastTokens,
      compactPending: true,
      compactPendingTokens: st.lastTokens
    }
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
   * 窗口大小默认取应用设置（可在「设置 → Agent CLI」调整；缺省 200k）；
   * 第三参数仅用于显式覆盖（测试/调用方特殊口径），不传时走配置值。
   */
  observe(taskId: string, snapshot: AgentUsageSnapshot, windowTokens?: number): GovernorDecision {
    const tokens = snapshot.tokens
    if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return {}

    const now = this.deps.now()
    const all = this.deps.load()
    const st: PersistedState = { ...EMPTY, ...(all[taskId] ?? {}) }
    // 请求级去重：同一请求在 2s 轮询里会被反复读到。
    // 重复采样只重评「注入闸门」（忙碌→空闲后仍应对同一高占用请求注入一次），
    // 不动基线、交接计数和冷却之外的任何状态。无采样键的调用方保持逐次观察语义。
    const key = snapshot.sampleKey
    const duplicate = key !== undefined && key !== '' && key === st.lastSampleKey
    if (key !== undefined && key !== '') st.lastSampleKey = key
    const decision: GovernorDecision = {}
    const window = this.window(windowTokens)
    const inGrace = now < st.resumeGraceUntil
    const overThreshold = tokens / window >= this.cfg.compactRatio
    // 连续注入防护：上一条 /compact 可能只是被写进输入框而未被 CLI 消费，
    // 5 分钟冷却结束后再写第二条会在输入框里堆叠多条压缩命令。
    // 只有观察到 token 明显回落（< 触发时 90% 或已低于阈值）才解除闩锁。
    const awaitingCompact =
      st.compactPending === true &&
      tokens >= st.compactPendingTokens * 0.9 &&
      overThreshold
    if (st.compactPending === true && !awaitingCompact) {
      st.compactPending = false
      st.compactPendingTokens = 0
    }
    // 注入待消费标记只在 token 较注入时明显回落（≥10%）时清除——闸门据此拒绝二次注入，
    // 不再依赖 inputDraft（它看不见治理器自己写进 PTY 的 /compact）。
    // 不能用「低于阈值」判定消费：窗口设置变化/采样波动会让同一条命令被误认已消费，
    // 于是过冷却期后再写第二条，在输入框里堆成两行相同的 /compact。
    if (
      st.compactInjected === true &&
      st.compactInjectedTokens > 0 &&
      tokens < st.compactInjectedTokens * 0.9
    ) {
      st.compactInjected = false
      st.compactInjectedTokens = 0
    }
    if (duplicate) {
      if (
        !inGrace &&
        !awaitingCompact &&
        overThreshold &&
        (this.deps.canInject?.(taskId) ?? true) &&
        now - st.lastCompactAt >= this.cfg.compactCooldownMs &&
        now >= st.suppressedUntil
      ) {
        this.deps.write(taskId, this.deps.compactCommand(COMPACT_INSTRUCTION, taskId))
        st.lastCompactAt = now
        st.compactPending = true
        st.compactPendingTokens = tokens
        st.compactInjected = true
        st.compactInjectedTokens = tokens
        decision.compacted = true
      }
      all[taskId] = st
      this.deps.save(all)
      return decision
    }

    // 压缩识别：token 较上次骤降（≥40%）视为压缩完成，本样本不进基线
    const compacted = st.lastTokens > 0 && tokens < st.lastTokens * 0.6
    const requestTokens = snapshot.requestTokens ?? tokens
    const samplesBefore = st.samples
    const skipThisSample = st.skipBaselineOnce
    if (st.skipBaselineOnce) st.skipBaselineOnce = false
    let addedSample = false
    if (compacted) {
      st.postCompactTokens = tokens
      st.highAfterCompact = 0
    } else if (requestTokens > 0 && !skipThisSample) {
      st.samples = [...st.samples, requestTokens].slice(-this.cfg.baselineWindow)
      addedSample = true
    }
    st.lastTokens = tokens

    // 自动压缩：占用超阈值且过冷却、未在静默期，且任务空闲（忙时不注入，防键入排队）
    const canInject = !overThreshold || (this.deps.canInject?.(taskId) ?? true)
    if (
      overThreshold &&
      !inGrace &&
      !awaitingCompact &&
      canInject &&
      now - st.lastCompactAt >= this.cfg.compactCooldownMs &&
      now >= st.suppressedUntil
    ) {
      this.deps.write(taskId, this.deps.compactCommand(COMPACT_INSTRUCTION, taskId))
      st.lastCompactAt = now
      st.compactPending = true
      st.compactPendingTokens = tokens
      st.compactInjected = true
      st.compactInjectedTokens = tokens
      // 触发压缩的本轮请求不作为「常规请求」进基线（否则基线被高占用样本污染）
      if (addedSample) st.samples = samplesBefore
      decision.compacted = true
    } else if (overThreshold && !canInject && addedSample) {
      // 忙碌期延后注入：高占用样本同样不进基线，待空闲时立即注入
      st.samples = samplesBefore
    }

    const baseline =
      st.samples.length > 0
        ? st.samples.reduce((a, b) => a + b, 0) / st.samples.length
        : 0

    // 交接判定：压缩后新请求仍明显高于基线，连续 N 个 → 建议交接。
    // 用当前请求 token 判定（不是压缩那一刻的陈旧快照）；触发后冷却并清零计数，
    // 冷却结束需再累计 N 个新请求才再次提示——实现「节流 10 分钟」而非「每任务一次」。
    if (st.postCompactTokens !== null && now >= st.suppressedUntil) {
      const ratio = baseline > 0 ? tokens / baseline : 0
      const stillHigh = ratio > this.cfg.handoffRatio && tokens / window > this.cfg.minWindowRatio
      st.highAfterCompact = stillHigh ? st.highAfterCompact + 1 : 0

      if (st.highAfterCompact >= this.cfg.highSamples) {
        decision.handoff = {
          taskId,
          tokens,
          baseline: Math.round(baseline),
          ratio: Number(ratio.toFixed(2)),
          reason: 'still-high'
        }
        st.suppressedUntil = now + this.cfg.handoffCooldownMs
        st.highAfterCompact = 0
      }
    }

    all[taskId] = st
    this.deps.save(all)
    return decision
  }
}
