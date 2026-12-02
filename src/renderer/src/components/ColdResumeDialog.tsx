/**
 * R1 冷回放防护：陈旧会话恢复前的三选一确认。
 * 用摘要替代仍在生长的现场会丢信息，所以「先交接开新任务」是默认推荐项；
 * 「仍要恢复」保留用户选择权，并走 main 侧的冷恢复宽限（首采样不进基线/60s 不压缩）。
 * 与 ConfirmDialog 同套 a11y 口径：alertdialog + aria-modal + Esc 栈 + Tab 循环 + 焦点归位。
 */
import { useEffect, useId, useRef } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n'
import { useEscapeClose } from '../hooks/useEscapeClose'
import { SurfaceBoundary } from './ErrorBoundary'

const FOCUSABLE = "button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])"

export interface ColdResumeDialogProps {
  tokens: number | null
  idleMs: number
  onHandoff: () => void
  onResumeAnyway: () => void
  onClose: () => void
}

export function ColdResumeDialog({
  tokens,
  idleMs,
  onHandoff,
  onResumeAnyway,
  onClose
}: ColdResumeDialogProps): ReactElement {
  const t = useI18n()
  const titleId = useId()
  const bodyId = useId()
  const overlayRef = useRef<HTMLDivElement>(null)
  const handoffRef = useRef<HTMLButtonElement>(null)
  useEscapeClose(onClose)

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    handoffRef.current?.focus()
    return () => {
      if (opener !== null && opener.isConnected && opener !== document.body) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Tab') return
    const items = overlayRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE)
    if (items === undefined || items.length === 0) return
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && (document.activeElement === first || !overlayRef.current?.contains(document.activeElement))) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div
      ref={overlayRef}
      className="dialog-overlay confirm-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={onKeyDown}
    >
      <SurfaceBoundary>
        <div
          className="dialog confirm-dialog cold-resume-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={bodyId}
          data-testid="cold-resume-dialog"
        >
          <p className="dialog-title" id={titleId}>{t('cold.title')}</p>
          <p className="dialog-hint confirm-body" id={bodyId}>
            {t('cold.body', {
              minutes: Math.round(idleMs / 60_000),
              tokens: tokens === null ? '—' : Math.round(tokens / 1000) + 'k'
            })}
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={onClose}>{t('common.cancel')}</button>
            <button type="button" className="btn" data-testid="cold-resume-anyway" onClick={onResumeAnyway}>
              {t('cold.resumeAnyway')}
            </button>
            <button
              type="button"
              className="btn primary"
              ref={handoffRef}
              data-testid="cold-handoff"
              onClick={onHandoff}
            >
              {t('cold.handoff')}
            </button>
          </div>
        </div>
      </SurfaceBoundary>
    </div>,
    document.body
  )
}
