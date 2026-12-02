/**
 * 输入草稿追踪（v2.4.0）：判断任务终端输入框里是否有「已键入但尚未提交」的内容。
 *
 * 背景：自动交接后的新窗口，用户正在慢慢输入需求、还没有启动任务时，TokenGovernor
 * 只按「任务空闲」判定就会把 /compact 写进 PTY，直接插进用户正在输入的文字里。
 * 解法：注入闸门同时要求输入框为空——有未提交内容就等提交（或取消）后再说。
 *
 * 数据源是 renderer 的 PtyWrite（xterm onData / 粘贴），只记用户键入流；
 * 治理器注入的 /compact 直接走 pty.write，不经过本模块，不会污染计数。
 * 纯逻辑 + 单例，不依赖 electron，便于单测。
 */

/** CSI/OSC 转义序列（方向键、括号粘贴包装等）——不是可见字符 */
const ESCAPE_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export class InputDraftTracker {
  /** taskId → 当前未提交的可见字符数（0 视为空，不占条目） */
  private readonly pending = new Map<string, number>()

  /**
   * 记录一次键入/粘贴字节流，返回更新后的未提交字符数。
   * - 回车/换行（含粘贴里的换行）与 Ctrl+C：提交或取消 → 清空；
   * - 单独的 Esc（取消当前输入）→ 清空；方向键等多字节转义序列不清空；
   * - 可见字符累加，退格/Backspace 减一，下限 0。
   */
  note(taskId: string, data: string): number {
    if (data.includes('\r') || data.includes('\n') || data.includes('\x03') || data === '\x1b') {
      this.pending.delete(taskId)
      return 0
    }
    const text = data.replace(ESCAPE_SEQUENCE, '')
    const visible = (text.match(/[^\x00-\x1f\x7f]/g) ?? []).length
    const backspaces = (text.match(/[\x08\x7f]/g) ?? []).length
    if (visible === 0 && backspaces === 0) return this.pending.get(taskId) ?? 0
    const next = Math.max(0, (this.pending.get(taskId) ?? 0) + visible - backspaces)
    if (next === 0) this.pending.delete(taskId)
    else this.pending.set(taskId, next)
    return next
  }

  /** 输入框是否有未提交内容 */
  hasDraft(taskId: string): boolean {
    return (this.pending.get(taskId) ?? 0) > 0
  }

  /** 任务退出/停止时丢弃残留状态 */
  clear(taskId: string): void {
    this.pending.delete(taskId)
  }
}

/** 主进程全局单例（ipc.ts 的 PtyWrite 与 TokenGovernor 共用） */
export const inputDraft = new InputDraftTracker()
