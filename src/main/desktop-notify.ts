import { translate, type Language, type MessageKey } from '../shared/i18n'
import { resolveDesktopNotifyFlags } from '../shared/desktop-notify'
import type {
  AttentionKind,
  DesktopNotifyFlags,
  NotifyFailedEvent,
  TaskAttentionEvent
} from '../shared/types'

/**
 * v2.3.0 桌面提醒通知器（确认单 1.12–1.31 的主进程半边；S3a 实现）。
 *
 * 纯逻辑模块：**不 import electron**——系统通知与窗口状态全部经 `DesktopNotifyDeps` 注入
 * （生产适配由 main.ts 的 S3b 完成）。装配点 A-2：ipc.ts `createAppContext` 里的
 * `emitAttention` 调 `onAttention`（hook 级与 exit 两条产线共用该出口，S3a 接线）。
 *
 * 未注入 `notificationFactory` 时任何入口都静默不发、不排任何定时器（ipc.test / smoke /
 * 探针路径零副作用）；未注入 `windowState` 时同样不发——判定不了全屏（1.25 是安全属性，
 * 全屏演示时弹出任务名是事故），宁可不说。
 *
 * 注意与本仓库里「webhook 推送」的区别：推送走 notify.ts，门控是「客户端在场则静默」；
 * 桌面提醒是独立开关（settings.json 的 desktopNotify 段），门控是「窗口有焦点且该任务
 * 在前台可见才静默」。ipc.ts 里的 `desktopNotifyPresent()` 指的是前者的在场判定。
 *
 * 文案一律经 `translate` 取字典（7.5）：本文件的源码扫描用例禁止字符串里出现中文。
 */

/** 系统通知实例的最小抽象（生产由 main.ts 以 Electron Notification 适配；测试注入 spy） */
export interface NotifyHandle {
  on(event: 'click' | 'failed', cb: () => void): void
  show(): void
}

export interface NotifyInput {
  title: string
  body: string
}

export type NotificationFactory = (input: NotifyInput) => NotifyHandle

/**
 * 窗口状态探针 + 还原能力。`revealWindow` 承担确认单 1.26 的「显示并聚焦窗口」：
 * 通知只在失焦 / 最小化 / 隐藏到托盘时才发，点击时窗口必然需要还原。
 */
export interface WindowStateProbe {
  isFocused(): boolean
  isMinimized(): boolean
  isVisible(): boolean
  isFullScreen(): boolean
  revealWindow(): void
}

/** 系统通知发送失败的元数据码（`NotifyFailedEvent.reason`；不含内容） */
export type NotifyFailReason = 'failed' | 'create-threw' | 'show-threw'

export interface DesktopNotifyDeps {
  /** 未注入 = 通知器静默不发 */
  notificationFactory?: NotificationFactory
  /** 未注入 = 同样不发（判定不了全屏，见文件头） */
  windowState?: WindowStateProbe
  /**
   * 元数据留痕；不注入则不留痕。两种时机调用：① 发送失败——每次都记，消息形如
   * `send failed reason=<码> scope=single|merged`（去重只作用于 onFailed，见 FAILED_NOTICE_DEDUP_MS）；
   * ② 通知器兜底吞掉了依赖抛出的异常——消息形如 `<环节> threw`（环节 = attention / merge-flush /
   * trailing / click / reveal / failed-event）。消息只有元数据码，不含任务内容 / 任务 id / 主机 / 账号。
   */
  log?: (msg: string) => void

  // ── 以下为 S3a 追加：均可选，由 createAppContext 合并本作用域的依赖后传入，main.ts 无需提供 ──
  /**
   * 已存的开关原值（settings.json 的 `desktopNotify` 段；未存 = undefined）。每次发送前
   * 现读并经 `resolveDesktopNotifyFlags` 归一——设置改动即时生效。未注入 = 全缺省。
   */
  storedFlags?: () => unknown
  /** 界面语言，发送前现读（不在构造时捕获）；未注入 = 'zh' */
  language?: () => Language
  /**
   * 任务显示名与项目名——单条通知正文唯一的内容来源（1.23）。返回 undefined（任务已删 /
   * 未注入）= 该任务不发单条通知。
   */
  taskMetaOf?: (taskId: string) => { taskName: string; projectName: string } | undefined
  /** 任务记录是否 running（待答复类守卫）；未注入 = 视为 running */
  isRunning?: (taskId: string) => boolean
  /**
   * 任务是否处于手机应答挂起中（1.9 顺延后的硬口径：挂起期间终端里没有可答的对话框，
   * 其待答复类事件不发）；未注入 = 视为未挂起
   */
  isHeld?: (taskId: string) => boolean
  /**
   * 任务的活动态此刻是否仍为 awaiting——尾随补发与合并窗口到期前的复核依据（已不待答复
   * 就不发）。只回答活动态；running / 挂起由通知器用上面两个探针自行叠加。未注入 = 视为仍待答复
   */
  isAwaiting?: (taskId: string) => boolean
  /** 通知被点击 → 落点（createAppContext 接 `broadcastNotifyOpen`）；未注入 = 只还原窗口 */
  onOpen?: (taskId: string | null) => void
  /** 发送失败 → 应用内提示（createAppContext 接 `broadcastEvent(NotifyFailed)`）；未注入 = 只留痕 */
  onFailed?: (e: NotifyFailedEvent) => void
}

export interface DesktopNotifier {
  /** hook 级注意力事件入口（装配点 A-2：ipc.ts `createAppContext` 的 `emitAttention` 调用） */
  onAttention(e: TaskAttentionEvent): void
  /** renderer 前台任务上报（SEND ReportForeground；null = 无前台任务） */
  setForeground(taskId: string | null): void
  /** 任务终结 / 删除时清理限频与合并状态 */
  forgetTask(taskId: string): void
}

/** 2 秒合并窗口（确认单 1.24） */
const AWAITING_MERGE_MS = 2_000
/** 同任务待答复通知的最短间隔（确认单 1.3） */
const AWAITING_RATE_LIMIT_MS = 10_000
/**
 * 失败提示的去重冷却（1.31）。renderer 消化提示没有回执通道（契约无 ack），主进程只能
 * 以冷却近似「同一时间只保留一条未消化的失败提示」：冷却期内的后续失败只留痕、不再补提示。
 */
const FAILED_NOTICE_DEDUP_MS = 60_000
/** 待答复类共用的标题键 */
const AWAITING_TITLE_KEY: MessageKey = 'notify.title.awaiting'

/** 任务的限频 / 尾随状态（按需创建；任务终结或删除时清） */
interface TaskState {
  /** 上一次待答复通知（单条，或含它的合并通知）的发送时刻——限频锚点 */
  lastNotifiedAt?: number
  /** 限频期内被压下的事件的种类（尾随补发用；多条取最新） */
  pendingKind?: AttentionKind
  /** 尾随补发定时器（同一任务同时至多一个） */
  trailing?: ReturnType<typeof setTimeout>
}

/** 待答复类种类（走合并 / 限频）；其余为完成类 */
const AWAITING_KINDS: ReadonlySet<AttentionKind> = new Set<AttentionKind>([
  'permission',
  'question',
  'plan',
  'form'
])

/** 种类 → 标题键（待答复四类共用一个标题） */
const TITLE_KEY: Record<AttentionKind, MessageKey> = {
  permission: AWAITING_TITLE_KEY,
  question: AWAITING_TITLE_KEY,
  plan: AWAITING_TITLE_KEY,
  form: AWAITING_TITLE_KEY,
  stop: 'notify.title.stop',
  stopFailure: 'notify.title.stopFailure',
  exit: 'notify.title.exit'
}

/**
 * 种类 → 正文里的种类文案键。plan 没有独立键：复用 attention.kind.question
 * （字典文案即「提问或计划 / Question or plan」，与收件箱同口径）。
 */
const KIND_KEY: Record<AttentionKind, MessageKey> = {
  permission: 'attention.kind.permission',
  question: 'attention.kind.question',
  plan: 'attention.kind.question',
  form: 'attention.kind.form',
  stop: 'attention.kind.stop',
  stopFailure: 'attention.kind.stopFailure',
  exit: 'attention.kind.exit'
}

/** 种类 → 开关字段（1.17：四类各自独立开关） */
const FLAG_KEY: Record<AttentionKind, keyof DesktopNotifyFlags> = {
  permission: 'awaiting',
  question: 'awaiting',
  plan: 'awaiting',
  form: 'awaiting',
  stop: 'stop',
  stopFailure: 'stopFailure',
  exit: 'exit'
}

export function createDesktopNotifier(deps: DesktopNotifyDeps): DesktopNotifier {
  /** renderer 上报的前台任务（null = 无前台任务）；构造期不触碰任何依赖 */
  let foregroundTaskId: string | null = null
  /** 合并窗口内待发的任务 → 最新一次事件的种类 */
  const mergeKinds = new Map<string, AttentionKind>()
  let mergeTimer: ReturnType<typeof setTimeout> | null = null
  const tasks = new Map<string, TaskState>()
  /** 上一次补「发送失败」应用内提示的时刻（去重冷却的锚点；null = 从未） */
  let lastFailedNoticeAt: number | null = null
  const stateOf = (taskId: string): TaskState => {
    let st = tasks.get(taskId)
    if (st === undefined) {
      st = {}
      tasks.set(taskId, st)
    }
    return st
  }

  /** 开关每次发送前现读（设置改动即时生效） */
  const flags = (): DesktopNotifyFlags => resolveDesktopNotifyFlags(deps.storedFlags?.())

  /** 元数据留痕（不含任务内容 / 任务 id / 主机 / 账号） */
  const trace = (msg: string): void => deps.log?.(`[desktop-notify] ${msg}`)

  /**
   * 通知器是尽力而为的旁路：任何异常都不得外溢到 hook 管线 / 定时器 / Electron 事件
   * （未捕获异常会写崩溃日志；桌面提醒挂了不能拖垮注意力广播）。
   */
  const guard = (label: string, fn: () => void): void => {
    try {
      fn()
    } catch {
      trace(`${label} threw`)
    }
  }

  /** 工厂与窗口探针齐备才可能发通知（二者由 main.ts 成对注入；缺一即静默） */
  const usableProbe = (): WindowStateProbe | undefined =>
    deps.notificationFactory === undefined ? undefined : deps.windowState

  /** 通用闸门：该种类的开关开着 ∧ 不在全屏（1.25 不弹不响） */
  const gateOpen = (kind: AttentionKind, w: WindowStateProbe): boolean =>
    flags()[FLAG_KEY[kind]] && !w.isFullScreen()

  /** 1.21：该任务此刻就在用户眼前 = 有焦点 ∧ 未最小化 ∧ 可见 ∧ 前台任务就是它 */
  const awaitingTaskInView = (taskId: string, w: WindowStateProbe): boolean =>
    w.isFocused() && !w.isMinimized() && w.isVisible() && foregroundTaskId === taskId

  /** 待答复类的任务级条件：running ∧ 未挂起 */
  const awaitingTaskEligible = (taskId: string): boolean =>
    deps.isRunning?.(taskId) !== false && deps.isHeld?.(taskId) !== true

  /** 仍待答复：running ∧ 未挂起 ∧ 活动态此刻仍是 awaiting（尾随补发与窗口到期前的复核） */
  const stillAwaiting = (taskId: string): boolean =>
    awaitingTaskEligible(taskId) && deps.isAwaiting?.(taskId) !== false

  /** 1.31：发送失败 → 应用内提示 + 留元数据痕。taskId=null 表示合并通知（落收件箱） */
  const reportFailure = (taskId: string | null, reason: NotifyFailReason): void => {
    trace(`send failed reason=${reason} scope=${taskId === null ? 'merged' : 'single'}`)
    const now = Date.now()
    if (lastFailedNoticeAt !== null && now - lastFailedNoticeAt < FAILED_NOTICE_DEDUP_MS) return
    lastFailedNoticeAt = now
    deps.onFailed?.({ taskId, reason })
  }

  /** 1.26：先显示并聚焦窗口（通知只在失焦 / 最小化 / 隐藏时才发），再落点 */
  const openFromNotice = (taskId: string | null): void => {
    // 还原窗口失败（如窗口已销毁）不吞掉点击意图：留痕后仍把落点发给 renderer
    guard('reveal', () => deps.windowState?.revealWindow())
    deps.onOpen?.(taskId)
  }

  /** 造实例 → 挂 click / failed → show；构造与 show 抛错都按失败回落，不外溢 */
  const deliver = (input: NotifyInput, taskId: string | null): void => {
    const factory = deps.notificationFactory
    if (factory === undefined) return
    let handle: NotifyHandle
    try {
      handle = factory(input)
    } catch {
      reportFailure(taskId, 'create-threw')
      return
    }
    // 落点回调用闭包持有 taskId：任务终结后的 forgetTask 不影响已弹出的通知
    handle.on('click', () => guard('click', () => openFromNotice(taskId)))
    handle.on('failed', () => guard('failed-event', () => reportFailure(taskId, 'failed')))
    try {
      handle.show()
    } catch {
      reportFailure(taskId, 'show-threw')
    }
  }

  /** 发通知即记时刻：合并批里的每个成员都算「通知过」（限频按任务计） */
  const markNotified = (taskIds: readonly string[], at: number): void => {
    for (const taskId of taskIds) stateOf(taskId).lastNotifiedAt = at
  }

  /**
   * 单任务通知：正文 = 任务名 · 项目名 · 种类（1.23，不含任何任务内容）。
   * 不记限频锚点——完成类也走这里，而限频只按「上一次待答复通知」计（1.3）。
   */
  const sendSingle = (taskId: string, kind: AttentionKind): void => {
    const meta = deps.taskMetaOf?.(taskId)
    if (meta === undefined) return // 任务已删 / 无从命名：不发
    const lang = deps.language?.() ?? 'zh'
    deliver({
      title: translate(lang, TITLE_KEY[kind]),
      body: [meta.taskName, meta.projectName, translate(lang, KIND_KEY[kind])]
        .filter((part) => part !== '')
        .join(' · ')
    }, taskId)
  }

  /** 待答复类的单任务通知：发即记时刻（之后的同任务事件进入 10 秒限频） */
  const sendAwaiting = (taskId: string, kind: AttentionKind): void => {
    markNotified([taskId], Date.now())
    sendSingle(taskId, kind)
  }

  /** 1.24：≥ 2 个任务 → 一条合并通知（不点名，点击落收件箱） */
  const sendMerged = (taskIds: readonly string[]): void => {
    markNotified(taskIds, Date.now())
    const lang = deps.language?.() ?? 'zh'
    deliver({
      title: translate(lang, AWAITING_TITLE_KEY),
      body: translate(lang, 'notify.merged', { n: taskIds.length })
    }, null)
  }

  /** 待答复类的事件级闸门（事件到达时与尾随到期时共用）：开关 ∧ 非全屏 ∧ running ∧ 未挂起 ∧ 不在用户眼前 */
  const awaitingGatesPass = (taskId: string, kind: AttentionKind): boolean => {
    const w = usableProbe()
    return (
      w !== undefined &&
      gateOpen(kind, w) &&
      awaitingTaskEligible(taskId) &&
      !awaitingTaskInView(taskId, w)
    )
  }

  /** 合并窗口到期：发送前逐任务复核（2 秒里可能已不待答复 / 被挂起 / 用户正看着它 / 关了开关） */
  const flushMerge = (): void => {
    mergeTimer = null
    const batch = [...mergeKinds]
    mergeKinds.clear()
    const eligible = batch.filter(
      ([taskId, kind]) => stillAwaiting(taskId) && awaitingGatesPass(taskId, kind)
    )
    const [only] = eligible
    if (eligible.length === 1 && only !== undefined) {
      sendAwaiting(only[0], only[1])
      return
    }
    if (eligible.length >= 2) sendMerged(eligible.map(([taskId]) => taskId))
  }

  /** 进入合并窗口：第一条事件开启 2 秒窗口（锚在第一条上，不顺延），窗口内后续事件并入 */
  const enqueue = (taskId: string, kind: AttentionKind): void => {
    mergeKinds.set(taskId, kind)
    if (mergeTimer !== null) return
    mergeTimer = setTimeout(() => guard('merge-flush', flushMerge), AWAITING_MERGE_MS)
    mergeTimer.unref?.()
  }

  /**
   * 1.3 尾随补发：限频期内被压下的事件不丢——到「上次通知 + 10 秒」复核，仍待答复才补发
   * 一条；已不待答复（含已停止 / 已挂起）就不发。同一任务同时至多排一个，种类取最新。
   */
  const scheduleTrailing = (taskId: string, kind: AttentionKind, lastNotifiedAt: number): void => {
    const st = stateOf(taskId)
    st.pendingKind = kind
    if (st.trailing !== undefined) return
    const timer = setTimeout(
      () =>
        guard('trailing', () => {
          const cur = tasks.get(taskId)
          if (cur === undefined) return
          const pendingKind = cur.pendingKind
          cur.trailing = undefined
          cur.pendingKind = undefined
          if (pendingKind === undefined) return
          if (!stillAwaiting(taskId) || !awaitingGatesPass(taskId, pendingKind)) return
          // 恰有合并窗口开着就并入（与别的任务合成一条），否则直接补发、不再等 2 秒
          if (mergeTimer !== null) enqueue(taskId, pendingKind)
          else sendAwaiting(taskId, pendingKind)
        }),
      lastNotifiedAt + AWAITING_RATE_LIMIT_MS - Date.now()
    )
    timer.unref?.()
    st.trailing = timer
  }

  const handleAwaiting = (e: TaskAttentionEvent): void => {
    if (!awaitingGatesPass(e.taskId, e.kind)) return
    const last = tasks.get(e.taskId)?.lastNotifiedAt
    if (last !== undefined && Date.now() - last < AWAITING_RATE_LIMIT_MS) {
      scheduleTrailing(e.taskId, e.kind, last)
      return
    }
    enqueue(e.taskId, e.kind)
  }

  /** 1.22：完成类仅窗口失焦 / 最小化 / 隐藏时通知——人在看别的任务时弹「某某完成」是噪音 */
  const handleCompletion = (e: TaskAttentionEvent): void => {
    const w = usableProbe()
    if (w === undefined || !gateOpen(e.kind, w)) return
    if (w.isFocused() && !w.isMinimized() && w.isVisible()) return
    sendSingle(e.taskId, e.kind)
  }

  /**
   * 任务终结 / 删除：清掉限频锚点、未触发的尾随定时器、合并窗口里的席位；窗口空了就连
   * 窗口定时器一起清（所有定时器在不需要时即清，不靠 unref 兜底）。
   */
  const forgetTask = (taskId: string): void => {
    const st = tasks.get(taskId)
    if (st !== undefined) {
      if (st.trailing !== undefined) clearTimeout(st.trailing)
      tasks.delete(taskId)
    }
    if (mergeKinds.delete(taskId) && mergeKinds.size === 0 && mergeTimer !== null) {
      clearTimeout(mergeTimer)
      mergeTimer = null
    }
  }

  // 普通对象 + 闭包函数（不依赖 this）：既有用例对 ctx.desktopNotify.forgetTask 做 spyOn
  return {
    onAttention: (e) =>
      guard('attention', () => {
        if (AWAITING_KINDS.has(e.kind)) handleAwaiting(e)
        else handleCompletion(e)
      }),
    setForeground: (taskId) => {
      foregroundTaskId = taskId
    },
    forgetTask
  }
}
