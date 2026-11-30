/**
 * tab 条方向键导航信号（v2.3.0 收口评审 V-5）。
 *
 * TabBar 上按 ← / → 切 tab 时，焦点要留在 tab 条上，用户才能接着按方向键走。但任务终端
 * （激活 50ms 后）与 SSH 终端（激活即）都有「切过去就聚焦」的自动聚焦——它们不感知这次
 * 切换来自方向键，会把焦点抢走，后续方向键直接进 TUI / 远端 shell。
 *
 * 口径：方向键在 tab 条上按下 → 置位；之后任何**非方向键**的按键（含从 tab 条按 Ctrl+Tab）
 * 或任何指针按下 → 清零。所以只有「在 tab 条上用方向键走」期间终端让位；鼠标点 tab、
 * 点任务行、Ctrl+Tab 切过去后，终端照旧自动聚焦（切过去就能打字）。
 *
 * 模块级状态（不进 store）：它只影响两处聚焦 effect 的判断，不需要触发重渲染。
 * TabBar 挂载时登记清零监听、卸载时移除并复位。
 */

let navigating = false

/** tab 条上的方向键已按下：终端的自动聚焦让位 */
export function beginTabStripNavigation(): void {
  navigating = true
}

/** 结束导航（非方向键按键 / 指针按下 / TabBar 卸载） */
export function endTabStripNavigation(): void {
  navigating = false
}

/** 终端「激活即聚焦」的 effect 调用：为真时本次不聚焦 */
export function inTabStripNavigation(): boolean {
  return navigating
}
