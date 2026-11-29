import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import { escapeStackSize } from '../hooks/escape-stack'
import { Icon } from './icons'
import type { IconName } from './icons'
import '../styles/context-menu.css'

/** 菜单宽度（px）——定位计算与 context-menu.css 的 .ctx-menu { min-width } 必须一致（v2.3.0：160 → 200） */
export const MENU_WIDTH = 200
/** 翻转判定用的行高估算（实际约 26px，留余量宁可早翻） */
const EST_ITEM_H = 30
/** 分隔线估算高度（1px 线 + 上下 4px 外边距） */
const EST_SEP_H = 9

export interface MenuItemEntry {
  label: string
  onClick: () => void
  danger?: boolean
  /** 禁用（v2.3.0）：aria-disabled="true"，不触发 onClick、点击不关菜单；不用原生 disabled——仍可聚焦、读屏可发现 */
  disabled?: boolean
  /** 开关态（v2.3.0）：true 时左侧图标槽显示对勾；与 icon 同给时对勾优先 */
  checked?: boolean
  /** 右对齐弱化文字（v2.3.0，如快捷键）；aria-hidden——不进 menuitem 的可访问名称 */
  hint?: string
  /** 左侧图标（v2.3.0 内联图标集）；槽位固定 16px，无图标条目的文字与之对齐 */
  icon?: IconName
}

/** 菜单项：条目，或 '-' = 分隔线（v2.3.0 4.22：危险项置于分隔线下方）。新增字段全部可选，既有调用方零改动 */
export type MenuItemDef = MenuItemEntry | '-'

/**
 * 图标槽内容：对勾优先于图标（开关态比装饰图标更重要，且槽只放得下一个）。
 * data-icon 是观测锚——测试与下游样式据它取图标名，不耦合 path 数据。
 */
function slotIcon(it: MenuItemEntry): React.JSX.Element | null {
  if (it.checked) return <Icon name="check" data-icon="check" />
  if (it.icon !== undefined) return <Icon name={it.icon} data-icon={it.icon} />
  return null
}

/**
 * 轻量溢出菜单（S6-B）：项目/任务行 hover 出「⋯」触发。
 * - createPortal 挂 body + position:fixed 定位到触发按钮下方——逃出
 *   .project-list 的 overflow-y:auto 裁剪（评审 F8）
 * - 点击外部（含触发按钮自身——开合由按钮 click 语义接管）或 Escape 关闭
 * - 同树互斥由父级 MenuOpenCtx 控制（见 ProjectTree），本组件只管自关
 * - role=menu / menuitem 供测试与读屏锚定；'-' 渲染为 role=separator
 * - 键盘操作本期不做（v2.3.0 4.25）：只处理 Escape，无方向键导航
 */
export function SidebarMenu({
  triggerRef,
  items,
  onClose,
  anchor
}: {
  triggerRef: RefObject<HTMLButtonElement | null>
  items: MenuItemDef[]
  onClose: () => void
  /** v1.0.4：可选光标锚点（终端右键菜单）——提供时按此坐标定位，忽略 trigger 矩形 */
  anchor?: { x: number; y: number }
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  // 打开时按触发按钮位置算一次浮层坐标（jsdom 下 rect 全 0，退到安全原点）。
  // 评审 F3：下缘溢出翻到按钮上方；scroll/resize 期间浮层与按钮脱锚——直接关闭（重算成本高且场景少）
  useEffect(() => {
    const estHeight = items.reduce((h, it) => h + (it === '-' ? EST_SEP_H : EST_ITEM_H), 8)
    if (anchor) {
      let top = anchor.y + 2
      if (top + estHeight > window.innerHeight - 8) top = Math.max(8, anchor.y - estHeight - 2)
      setPos({ top, left: Math.min(Math.max(4, anchor.x), window.innerWidth - MENU_WIDTH - 4) })
      return
    }
    const rect = triggerRef.current?.getBoundingClientRect()
    if (rect) {
      let top = rect.bottom + 2
      if (top + estHeight > window.innerHeight - 8) {
        top = Math.max(8, rect.top - estHeight - 2) // 放不下 → 翻上方
      }
      setPos({ top, left: Math.max(4, rect.right - MENU_WIDTH) })
    } else {
      setPos({ top: 4, left: 4 })
    }
  }, [triggerRef, items.length, anchor])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target
      if (menuRef.current?.contains(t as Node)) return
      if (triggerRef.current?.contains(t as Node)) return // 触发按钮交给其 click 开合
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      // v2.3.0（2.12）：Esc 栈非空时让位——栈顶浮层自己消费 Esc，一次只关最上层
      if (escapeStackSize() > 0) return
      if (e.key === 'Escape') onClose()
    }
    // capture=true：捕获 .project-list 等滚动容器的 scroll（不冒泡）——滚动即关（评审 F3）
    const onReflow = () => onClose()
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    document.addEventListener('scroll', onReflow, true)
    window.addEventListener('resize', onReflow)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('scroll', onReflow, true)
      window.removeEventListener('resize', onReflow)
    }
  }, [onClose, triggerRef])

  if (!pos) return null

  return createPortal(
    <div className="ctx-menu" role="menu" ref={menuRef} style={pos}>
      {items.map((it, i) =>
        it === '-' ? (
          <div key={`sep-${i}`} role="separator" className="ctx-menu-sep" />
        ) : (
          <button
            key={it.label}
            type="button"
            // 开关项（给了 checked）用 menuitemcheckbox + aria-checked：读屏才播报得出「已勾选 / 未勾选」；
            // 没给 checked 的条目保持 menuitem。类名不变——既有样式与选择器不受影响
            role={it.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
            aria-checked={it.checked !== undefined ? (it.checked ? 'true' : 'false') : undefined}
            className={it.danger ? 'ctx-menu-item danger' : 'ctx-menu-item'}
            aria-disabled={it.disabled ? 'true' : undefined}
            onClick={() => {
              if (it.disabled) return // 禁用项：不动作，也不关菜单（同原生菜单）
              onClose() // 先关菜单再执行动作（动作可能开重命名/对话框）
              it.onClick()
            }}
          >
            <span className="ctx-menu-icon" aria-hidden="true">
              {slotIcon(it)}
            </span>
            <span className="ctx-menu-label">{it.label}</span>
            {it.hint !== undefined ? (
              <span className="ctx-menu-hint" aria-hidden="true">
                {it.hint}
              </span>
            ) : null}
          </button>
        )
      )}
    </div>,
    document.body
  )
}
