import { useEffect, useRef } from 'react'
import { pushEscape } from './escape-stack'

/**
 * A1 Escape 统一修复：document 级 keydown 监听 Escape → onClose。
 *
 * 旧实现是 overlay div 的 React onKeyDown——合成事件只在焦点位于弹窗子树内才
 * 触发；焦点留在触发按钮（侧栏/版本按钮）上时 Escape 完全失效。document 级
 * 监听不依赖焦点位置，覆盖鼠标点开、键盘全键盘路径。
 *
 * v2.3.0（确认单 2.12）改为走 Esc 栈（./escape-stack）：多层同开时 Esc 只关最上层。
 * 入栈以**挂载**为单位（空依赖 effect）——调用点多传内联回调，若按回调入栈，
 * 下层对话框一次重渲染就会抢到栈顶；因此回调经 ref 取最新值，仅卸载时出栈。
 * 11 处既有调用点零改动受益。行内重命名等非弹窗 Escape 处理不受影响。
 *
 * `active=false` 时不出现在栈里：给「常驻挂载、无内容时返回 null」的组件用
 * （HostKeyConfirmDialog）——否则栈里永远有一条幽灵记录，栈外监听与「有浮层打开」
 * 的判定全部失真。钩子必须在任何提前 return 之前调用，所以用参数而不是条件调用。
 */
export function useEscapeClose(onClose: () => void, active: boolean = true): void {
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })
  useEffect(() => {
    if (!active) return
    return pushEscape(() => onCloseRef.current())
  }, [active])
}
