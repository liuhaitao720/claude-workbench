/**
 * T1 上下文交接提示（与 ReviewHintToast 同族，挂在 ToastHost）：
 * - 4s 自动收起（toast-dismiss 3–5s 区间），role=status 让读屏礼貌播报，不抢焦点
 * - 状态不只靠颜色：warn 图标 + 标题文字 + 数值（tabular mono）
 * - 只有一个主操作「切换并交接」，「稍后」「仅压缩」为次级动作
 */
import { useEffect } from 'react'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { Icon } from './icons'

export function HandoffToast(): React.JSX.Element | null {
  const t = useI18n()
  const hint = useAppStore((s) => s.handoffSuggest)
  const dismiss = useAppStore((s) => s.dismissHandoff)
  const createFlow = useAppStore((s) => s.handoffCreateFlow)
  const snoozeFlow = useAppStore((s) => s.handoffSnoozeFlow)
  const compactFlow = useAppStore((s) => s.handoffCompactFlow)

  useEffect(() => {
    if (hint === null) return
    const timer = window.setTimeout(dismiss, 4_000)
    return () => window.clearTimeout(timer)
  }, [hint, dismiss])

  if (hint === null) return null
  const body =
    hint.reason === 'frequent-compaction'
      ? t('handoff.reasonFrequent')
      : t('handoff.body', {
          ratio: String(hint.ratio),
          tokens: String(hint.tokens),
          baseline: String(hint.baseline)
        })

  const act = (fn: () => Promise<void>): void => {
    fn().then(dismiss).catch(dismiss)
  }

  return (
    <div
      className="review-hint-toast handoff-toast"
      role="status"
      aria-live="polite"
      data-testid="handoff-toast"
    >
      <span className="handoff-icon" aria-hidden="true">
        <Icon name="warn" size={16} />
      </span>
      <span className="handoff-body">
        <strong>{t('handoff.title')}</strong>
        <span className="handoff-detail mono">{body}</span>
      </span>
      <span className="diff-toolbar-acts">
        <button
          type="button"
          className="btn small primary"
          data-testid="handoff-create"
          onClick={() => act(() => createFlow(hint.taskId))}
        >
          {t('handoff.create')}
        </button>
        <button
          type="button"
          className="btn small"
          data-testid="handoff-snooze"
          onClick={() => act(() => snoozeFlow(hint.taskId))}
        >
          {t('handoff.snooze')}
        </button>
        <button
          type="button"
          className="btn small"
          data-testid="handoff-compact"
          onClick={() => act(() => compactFlow(hint.taskId))}
        >
          {t('handoff.compact')}
        </button>
      </span>
    </div>
  )
}
