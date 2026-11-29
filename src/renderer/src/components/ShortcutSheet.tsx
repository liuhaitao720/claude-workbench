/**
 * v2.3.0 快捷键一览（确认单 2.13；效果图 design/workbench-shell-v1.html 第 3 页底部）。
 *
 * 把 2.1 的取舍直接摊给用户看：三列——快捷键 / 功能 / 「终端聚焦时」是生效、不劫持，还是终端
 * 自身的功能。行数据来自注册表（shortcuts.ts 的 sheetRows），这里不含任何手写文案。
 *
 * - 受 store 的 `shortcutSheetOpen` 控制，关闭时返回 null；
 * - 经 useEscapeClose 入 Esc 栈（active = 开合状态）：Esc 只关最上层，关闭后焦点回到打开前的
 *   元素（确认单 2.12），关闭时不占栈位；
 * - 经 portal 挂 document.body：层级 250 / 260（契约 C-13）落在根层叠上下文，不受宿主容器影响；
 * - 触发键、与命令面板的互斥、「有浮层时不打开」都在注册表 / 宿主，这里不管。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n'
import { useEscapeClose } from '../hooks/useEscapeClose'
import { TERMINAL_TAG_KEY, sheetRows } from '../shortcuts'
import type { SheetRow } from '../shortcuts'
import { useAppStore } from '../store'
import { SurfaceBoundary } from './ErrorBoundary'
import { Icon } from './icons'
import '../styles/shortcut-sheet.css'

/** 组合键按 '+' 拆成键帽：Ctrl+Shift+D → [Ctrl]+[Shift]+[D]（文本内容仍等于 combo） */
function Combo({ combo }: { combo: string }): ReactElement {
  const parts = combo.split('+')
  return (
    <>
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 && <span className="ssheet-plus">+</span>}
          <kbd>{part}</kbd>
        </span>
      ))}
    </>
  )
}

function SheetRowView({ row, tagText }: { row: SheetRow; tagText: string }): ReactElement {
  const t = useI18n()
  return (
    // data-tag 落在行上：本期新增（终端聚焦时生效）的行左侧画强调条
    <tr data-shortcut-id={row.key} data-tag={row.tag}>
      <td>
        <Combo combo={row.combo} />
      </td>
      <td>{t(row.labelKey)}</td>
      <td>
        <span className="ssheet-tag" data-tag={row.tag}>
          {tagText}
        </span>
      </td>
    </tr>
  )
}

/** 面板本体：只在打开期间挂载，所以「挂载」= 「打开」、「卸载」= 「关闭」 */
function SheetDialog({ onClose }: { onClose: () => void }): ReactElement {
  const t = useI18n()
  const closeRef = useRef<HTMLButtonElement>(null)
  // 挂载那一刻的焦点元素（此时关闭按钮还没被聚焦）：关闭时还给它（确认单 2.12）
  const [restoreTarget] = useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  )
  const rows = useMemo(() => sheetRows(), [])

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true })
    // 卸载 = 关闭（Esc / 关闭按钮 / 遮罩 / 宿主从外部关）：焦点还给打开前的元素
    return () => {
      if (restoreTarget !== null && restoreTarget.isConnected) {
        restoreTarget.focus({ preventScroll: true })
      }
    }
  }, [restoreTarget])

  return (
    <div
      className="ssheet"
      role="dialog"
      aria-modal="true"
      aria-label={t('sheet.title')}
      data-testid="shortcut-sheet"
      onKeyDown={(e) => {
        // 一览里只有关闭按钮一个可聚焦控件：放行 Tab 焦点会穿到遮罩背后的页面——留在面板里
        // （对齐命令面板）
        if (e.key === 'Tab') {
          e.preventDefault()
          closeRef.current?.focus()
        }
      }}
    >
      <div className="ssheet-head">
        <Icon name="keyboard" />
        <span className="ssheet-title">{t('sheet.title')}</span>
        <button
          ref={closeRef}
          type="button"
          className="btn-icon"
          title={t('common.close')}
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="ssheet-body">
        <table className="ssheet-keys">
          <thead>
            <tr>
              <th scope="col">{t('sheet.colKey')}</th>
              <th scope="col">{t('sheet.colAction')}</th>
              <th scope="col">{t('sheet.colTerminal')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <SheetRowView key={row.key} row={row} tagText={t(TERMINAL_TAG_KEY[row.tag])} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/**
 * 快捷键一览（无 props：状态全部来自 store）。受 `shortcutSheetOpen` 控制——关闭时返回 null。
 * 面板本体包在 SurfaceBoundary 里（5.4）：面板内抛错只塌面板并给「重试」，遮罩与 Esc 仍可用。
 */
export function ShortcutSheet(): ReactElement | null {
  const open = useAppStore((s) => s.shortcutSheetOpen)
  const close = useCallback((): void => {
    useAppStore.getState().setShortcutSheetOpen(false)
  }, [])
  useEscapeClose(close, open)
  if (!open) return null
  return createPortal(
    <>
      {/* 遮罩：按下即关（与命令面板同为 mousedown 语义）；焦点由面板卸载时还原 */}
      <div className="ssheet-scrim" onMouseDown={close} />
      <div className="ssheet-slot">
        <SurfaceBoundary>
          <SheetDialog onClose={close} />
        </SurfaceBoundary>
      </div>
    </>,
    document.body
  )
}
