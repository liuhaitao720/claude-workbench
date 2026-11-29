import { useEffect, useId, useRef } from 'react'
import type { KeyboardEvent, ReactElement, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n'
import { useEscapeClose } from '../hooks/useEscapeClose'
import { SurfaceBoundary } from './ErrorBoundary'
import '../styles/confirm-dialog.css'

export interface ConfirmDialogProps {
  /** 标题（已翻译的文案）——经 aria-labelledby 成为对话框的可访问名称 */
  title: string
  /** 正文（已翻译的文案）——经 aria-describedby 关联，读屏接着标题念 */
  body: string
  /** 确认按钮文案；缺省「确认」（common.confirm） */
  confirmLabel?: string
  /** 确认按钮用危险样式（缺省 true）：本组件为「安全姿态变更」而生，缺省取更保守的一档 */
  danger?: boolean
  /** 点「确认」：组件先调 onClose 关框、再调 onConfirm——调用方不必在这里再关一次 */
  onConfirm: () => void
  /**
   * 关框（Esc / 取消 / 遮罩空白 / 确认之后都会调）。本组件只在被卸载时才真正消失，
   * 调用方用它把 open 置假（`{open && <ConfirmDialog … />}`）。
   */
  onClose: () => void
  /**
   * 关闭后焦点回到的元素。不给时退回「挂载那一刻的活动元素」——但从菜单项打开时菜单项
   * 已随菜单卸载、活动元素是 body，还原会落空；所以菜单入口请显式给一个仍在文档里的元素
   * （如所在行的主按钮——别给菜单的触发按钮，菜单一关它多半又隐藏了，focus 不生效）。
   */
  returnFocusTo?: RefObject<HTMLElement | null>
}

/** 对话框内可聚焦控件——Tab 循环的两端（顺序即文档顺序） */
const FOCUSABLE =
  "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"

/**
 * 二次确认对话框（v2.3.0 确认单 4.24；通用的 alertdialog，首个调用点是任务行菜单的
 * 「跳过权限确认」关 → 开——那是安全姿态变更，下次恢复将以 --dangerously-skip-permissions 启动）。
 *
 * - role=alertdialog + aria-modal：读屏按「需要立刻回应的警示」播报，而不是普通对话框。
 * - 初始焦点落「取消」（默认动作）：回车 / 空格的直接后果是「什么都没变」；要开必须先移到「确认」。
 * - Tab / Shift+Tab 只拦截会走出对话框的两端（首 Shift+Tab、末 Tab），中间方向交给浏览器。
 * - Esc 经 useEscapeClose（挂载即入 Esc 栈：多层同开时只关最上层，store 的 overlayDepth 据此 +1）。
 * - 经 portal 挂 document.body：层级（契约 C-13，300）落在根层叠上下文，不受宿主容器影响。
 * - 对话框盒包在 SurfaceBoundary 里（5.4）：盒内抛错只塌盒子并给「重试」，遮罩与 Esc 仍可用。
 */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger = true,
  onConfirm,
  onClose,
  returnFocusTo
}: ConfirmDialogProps): ReactElement {
  const t = useI18n()
  const titleId = useId()
  const bodyId = useId()
  const overlayRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEscapeClose(onClose)

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    // 卸载 = 关闭（Esc / 取消 / 确认 / 宿主从外部关）：焦点还给打开前的元素
    return () => {
      const preferred = returnFocusTo?.current ?? null
      const target = preferred !== null && preferred.isConnected ? preferred : opener
      // 游离节点不聚焦（打开它的菜单项已随菜单卸载是常态）；落在 body 上不算「还原」
      if (target !== null && target.isConnected && target !== document.body) {
        target.focus({ preventScroll: true })
      }
    }
  }, [returnFocusTo])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Tab') return
    const overlay = overlayRef.current
    if (overlay === null) return
    const focusable = overlay.querySelectorAll<HTMLElement>(FOCUSABLE)
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const inside = overlay.contains(document.activeElement)
    // 查的是遮罩而不是对话框盒：盒内出错降级成「重试」面时，焦点约束照样成立
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div
      ref={overlayRef}
      className="dialog-overlay confirm-overlay"
      onMouseDown={(e) => {
        // 与既有对话框同一语义：遮罩空白按下即关（= 取消）；盒内按下不算
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={onKeyDown}
    >
      <SurfaceBoundary>
        <div
          className="dialog confirm-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={bodyId}
        >
          <p className="dialog-title" id={titleId}>
            {title}
          </p>
          <p className="dialog-hint confirm-body" id={bodyId}>
            {body}
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn" ref={cancelRef} onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={danger ? 'btn danger' : 'btn primary'}
              onClick={() => {
                onClose() // 先关再执行——与 SidebarMenu 同序，动作可以接着开下一个浮层
                onConfirm()
              }}
            >
              {confirmLabel ?? t('common.confirm')}
            </button>
          </div>
        </div>
      </SurfaceBoundary>
    </div>,
    document.body
  )
}
