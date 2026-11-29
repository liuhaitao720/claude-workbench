import type { TaskAttentionEvent } from '../shared/types'

/**
 * v2.3.0 桌面提醒通知器（确认单 1.12–1.31）。
 *
 * 本文件是契约骨架（S0a）：只定义注入缝的类型与一个惰性桩——未注入
 * `notificationFactory` 时任何入口都不触碰 Electron API（ipc.test / smoke / 探针
 * 路径零副作用）。抑制矩阵、2 秒合并、10 秒限频、failed 回落在 S3a 实现。
 *
 * 注意与本仓库里「webhook 推送」的区别：推送走 notify.ts，门控是「客户端在场则静默」；
 * 桌面提醒是独立开关（settings.json 的 desktopNotify 段），门控是「窗口有焦点且该任务
 * 在前台可见才静默」。ipc.ts 里的 `desktopNotifyPresent()` 指的是前者的在场判定。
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

export interface DesktopNotifyDeps {
  /** 未注入 = 通知器静默不发 */
  notificationFactory?: NotificationFactory
  windowState?: WindowStateProbe
  /** 元数据留痕（NotifyFailed 时调用）；不注入则不留痕。消息不得含任务内容 / 主机 / 账号 */
  log?: (msg: string) => void
}

export interface DesktopNotifier {
  /** hook 级注意力事件入口（S2 在 task-activity 的 onAttention 处调用） */
  onAttention(e: TaskAttentionEvent): void
  /** renderer 前台任务上报（SEND ReportForeground；null = 无前台任务） */
  setForeground(taskId: string | null): void
  /** 任务终结 / 删除时清理限频与合并状态 */
  forgetTask(taskId: string): void
}

export function createDesktopNotifier(deps: DesktopNotifyDeps): DesktopNotifier {
  void deps
  return {
    onAttention: () => {},
    setForeground: () => {},
    forgetTask: () => {}
  }
}
