import type { ConnectionRuntimeState, TaskActivityEvent, TaskRecord } from '../../../shared/types'
import type { MessageKey } from '../../../shared/i18n'
import { getLastDataAt } from '../store'

/**
 * v3.2 任务视觉状态（事件驱动，四视觉态）：
 * - busy 🟡 黄色转圈：执行中（UserPromptSubmit hook；兜底=PTY 字节活跃）
 * - awaiting 🔴 红：待答复（PermissionRequest/AskUserQuestion/ExitPlanMode/Elicitation）
 * - idle 🟢 绿：空闲就绪（spawn/resume/Stop/Esc——默认态）
 * - stopped 🟢 绿：已停止（可恢复）——与 idle 同色不同 tooltip（data-visual 保留两值）
 * - exited ○ 灰空心环：会话自行退出
 *
 * running 任务优先取 activityMap（main 侧裁决广播：hooks + 本地合成 + 字节兜底）；
 * 无条目时回退字节启发（黄/绿 only——兜底永不产生红）。
 * v2.3.0（1.16）：running 且 awaiting 不受「tab 未打开 → closed」影响（见函数内注释）。
 */
export type VisualState = 'busy' | 'awaiting' | 'idle' | 'stopped' | 'exited' | 'closed'

/** 字节启发兜底：最近有 PTY 输出 → busy，否则 idle */
const BYTE_ACTIVE_WINDOW_MS = 4_000

export function visualStateOf(
  task: TaskRecord,
  activity?: TaskActivityEvent['activity'],
  tabOpen = true,
  now = Date.now()
): VisualState {
  // exited（灰空心环）优先于 closed——会话已终结的信息不受 tab 开合影响
  if (task.status === 'exited') return 'exited'
  // v2.3.0（1.16）：running 且待答复——先于 closed。v0.4.5 的「tab 未开恒灰」在此让位：
  // 重启后 tab 集合清空而远程任务仍在跑，否则会出现「角标 2、树上全灰」；
  // 待答复是用户必须知道的事，不受 tab 开合影响。仅限 awaiting——busy/idle 仍随 tab 变灰
  if (task.status === 'running' && activity === 'awaiting') return 'awaiting'
  // v0.4.5：任务终端 tab 未打开（或已从标题栏关闭）→ 灰色（无视图不展示活动色）
  if (!tabOpen) return 'closed'
  if (task.status !== 'running') return 'stopped' // 已停止（可恢复）→ 绿
  if (activity !== undefined) return activity // v3.2 事件驱动裁决优先
  const lastDataAt = getLastDataAt(task.id)
  return lastDataAt !== undefined && now - lastDataAt < BYTE_ACTIVE_WINDOW_MS ? 'busy' : 'idle'
}

export const VISUAL_TITLE_KEYS: Record<VisualState, MessageKey> = {
  busy: 'status.busy',
  awaiting: 'status.awaiting',
  idle: 'status.idle',
  stopped: 'status.stopped',
  exited: 'status.exited',
  closed: 'status.closed'
}

// ── S6 连接状态视觉（5.5：四态胶囊；3.11=a 状态色规范——绿=正常/黄=进行中/灰=断连）──

/** 连接四态 → 文案键（conn.state.*，S6 填值区） */
export const CONN_STATE_TITLE_KEYS: Record<ConnectionRuntimeState, MessageKey> = {
  connected: 'conn.state.connected',
  connecting: 'conn.state.connecting',
  reconnecting: 'conn.state.reconnecting',
  offline: 'conn.state.offline'
}

/** 连接状态短文案（reconnecting 附尝试序号）——胶囊/冻结层/状态点 title 共用 */
export function connStateText(
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  state: ConnectionRuntimeState,
  attempt?: number
): string {
  return state === 'reconnecting'
    ? t(CONN_STATE_TITLE_KEYS[state], { attempt: attempt ?? 1 })
    : t(CONN_STATE_TITLE_KEYS[state])
}

// v2.3.0（6.9）：原先此处的 useNow（每个状态点一个 1 秒 setInterval）已删除——
// 需要 tick 的行级组件一律订阅 hooks/use-shared-clock 的 useSharedClock。
