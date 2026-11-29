/**
 * v2.3.0 Esc 栈（确认单 2.12：Esc 只关最上层；契约 C-10）。
 *
 * 旧实现是每个 useEscapeClose 各挂一个 document keydown，多层同开会一起关。
 * 现在改为模块级栈 + 单一监听（window 捕获阶段）：Esc 只由栈顶消费，栈顶消费后截断传播，
 * 栈顶卸载后下一层才接手。
 *
 * 栈的两种用法：
 * - `useEscapeClose(onClose)`：对话框 / 浮层组件的 hook（入栈以挂载为单位，见该文件）；
 * - `escapeStackSize()`：栈外监听（右键菜单、DiffReview 的 window 级监听等）据此让位；
 *   renderer store 与 ShortcutHost 据此得出「有浮层打开」（前台上报的遮挡判定、
 *   页面级快捷键不分发、命令面板不打开）。
 */

type CloseHandler = () => void

interface StackEntry {
  close: CloseHandler
}

const stack: StackEntry[] = []
const sizeListeners = new Set<() => void>()
let listenerAttached = false

function notifySize(): void {
  for (const listener of sizeListeners) listener()
}

/** 当前打开的浮层数（栈深度） */
export function escapeStackSize(): number {
  return stack.length
}

/** 订阅栈深度变化；返回退订函数 */
export function subscribeEscapeStack(cb: () => void): () => void {
  sizeListeners.add(cb)
  return () => {
    sizeListeners.delete(cb)
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  // 输入法组合期：Esc 用于取消候选词，不当作「关闭」（Chromium 在 Windows IME 下
  // 可能派发 isComposing 或 keyCode 229 的 Escape）
  if (e.isComposing || e.keyCode === 229) return
  const top = stack[stack.length - 1]
  if (top === undefined) return
  // 栈顶消费了这次 Esc：在 window 捕获阶段截断传播，其它监听（审查视图的 window 级
  // 监听、右键菜单、终端本身）一律收不到。不能靠「它们自己看栈深再让位」——浏览器会在
  // 每个监听回调之间跑微任务，React 的同步刷新也在其中，面板卸载出栈可能发生在两个
  // 监听之间，后到的监听看到的是空栈，会跟着再关一层（波 3 装配评审发现）
  e.stopPropagation()
  top.close()
}

function ensureListener(): void {
  if (listenerAttached) return
  listenerAttached = true
  // 捕获阶段 + window：先于任何目标上的监听运行，与注册先后无关
  window.addEventListener('keydown', onKeydown, true)
}

/**
 * 入栈并返回出栈函数（幂等）。栈非空才挂监听——没有任何浮层时零开销，
 * 且完全不改变既有 Esc 行为。
 */
export function pushEscape(close: CloseHandler): () => void {
  ensureListener()
  const entry: StackEntry = { close }
  stack.push(entry)
  notifySize()
  let popped = false
  return () => {
    if (popped) return
    popped = true
    const index = stack.indexOf(entry)
    if (index >= 0) stack.splice(index, 1)
    notifySize()
  }
}

/** 仅供测试：清空栈与监听（jsdom 每个文件独立，测试间复位用） */
export function resetEscapeStackForTest(): void {
  stack.length = 0
  sizeListeners.clear()
  if (listenerAttached) window.removeEventListener('keydown', onKeydown, true)
  listenerAttached = false
}
