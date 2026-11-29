import type { TaskActivityEvent, TaskRecord } from '../../../shared/types'
import { connectionStateOfTask, useAppStore } from '../store'
import type { ConnectionStateEntry } from '../store'
import { useI18n } from '../i18n'
import { useSharedClock } from '../hooks/use-shared-clock'
import { connStateText, visualStateOf, VISUAL_TITLE_KEYS } from './statusVisual'
import '../styles/status-shapes.css'

/** 状态点渲染所需的全部输入（决策层读一次 store，两种模式共用） */
interface StatusDotState {
  task: TaskRecord
  activity: TaskActivityEvent['activity'] | undefined
  tabOpen: boolean
  connEntry: ConnectionStateEntry | undefined
}

/**
 * 任务状态点（v0.3.3 统一组件：任务行/Tab/最近区块行共用；v3.2 改事件驱动）。
 * data-status=持久状态（running/stopped/exited，语义与测试锚定）；
 * data-visual=视觉状态（busy/awaiting/idle/stopped/exited，配色见 styles.css）——
 * running 时优先 activityMap（onTaskActivity 广播），无条目回退字节启发。
 * S6 5.5：远程任务叠加连接态着色（data-conn；非 connected 时加环+title 后缀）。
 * title 随界面语言（v1.2.0）。
 *
 * v2.3.0（6.9）决策与订阅两层：外层判断视觉是否依赖字节兜底（running ∧ tab 已开 ∧
 * activityMap 无条目），依赖才渲染订阅共享时钟的内层；否则渲染静态形状、不订阅——
 * 取代此前每行一个的 1 秒 setInterval。hook 不能条件调用，所以用「渲染哪个组件」切换。
 * 注意：模式切换时根 span 会重建（组件类型变了），调用方与测试不要跨断言持有节点引用。
 *
 * v2.3.0（4.27）待答复形状「12px 圆 + 感叹号」：圆面是根节点（styles.css 的
 * data-visual='awaiting' 配色 + status-shapes.css 的 12px 尺寸），感叹号是子节点
 * .status-dot-mark（内联 SVG）；不靠颜色区分、静态无动画（4.28）。
 */
export function TaskStatusDot({ task }: { task: TaskRecord }) {
  const activity = useAppStore((s) => s.activityMap[task.id])
  // v0.4.5：tab 未打开（含从标题栏关闭）→ 灰色 closed 态（v2.3.0 1.16：running 且待答复除外）
  const tabOpen = useAppStore((s) => s.openTaskIds.includes(task.id))
  const connEntry = useAppStore((s) => connectionStateOfTask(s, task))
  // 与 visualStateOf 走到字节启发的前置条件严格一致：少一个条件就是白订阅——
  // 例如 tab 未开时视觉恒为 closed / awaiting、根本不读字节表；而重启后 tab 集合为空，
  // 若照订，导入的全部 running 行都会每秒重渲
  const needsTick = task.status === 'running' && tabOpen && activity === undefined
  const state: StatusDotState = { task, activity, tabOpen, connEntry }
  return needsTick ? <TickingStatusDot {...state} /> : <StatusDotBody {...state} />
}

/** 订阅层：只为「tick 变化即重渲染」而存在——每秒的版本号变化驱动下方重算字节启发（黄→绿迁移） */
function TickingStatusDot(state: StatusDotState): React.JSX.Element {
  useSharedClock(1_000)
  return <StatusDotBody {...state} />
}

/** 形状本体（自身没有任何定时器）：决策层判定不依赖字节兜底时由外层直接渲染 */
function StatusDotBody({ task, activity, tabOpen, connEntry }: StatusDotState): React.JSX.Element {
  const t = useI18n()
  const visual = visualStateOf(task, activity, tabOpen)
  const connState = connEntry?.state
  const title =
    connState !== undefined && connState !== 'connected'
      ? `${t(VISUAL_TITLE_KEYS[visual])} · ${connStateText(t, connState, connEntry?.attempt)}`
      : t(VISUAL_TITLE_KEYS[visual])
  return (
    <span
      className="status-dot"
      data-status={task.status}
      data-visual={visual}
      data-conn={connState}
      title={title}
    >
      {visual === 'awaiting' ? <AwaitingMark /> : null}
    </span>
  )
}

/**
 * 待答复形状的感叹号：12×12 视口内的竖条 + 圆点，fill 取 currentColor
 * （.status-dot-mark 的 color）。不携带语义（aria-hidden）——可访问信息由根节点的 title 提供。
 */
function AwaitingMark(): React.JSX.Element {
  return (
    <svg
      className="status-dot-mark"
      viewBox="0 0 12 12"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="5.2" y="2.1" width="1.6" height="4.6" rx="0.8" fill="currentColor" />
      <circle cx="6" cy="8.9" r="1" fill="currentColor" />
    </svg>
  )
}
