import { Fragment, useRef } from 'react'
import type { ReactElement } from 'react'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { AnswerNoticeToast } from './AnswerBanner'
import { ReviewHintToast } from './DiffReview'
import { HandoffToast } from './HandoffToast'

type ToastKind = 'review' | 'answer' | 'notify' | 'handoff'

/**
 * v2.3.0 统一浮层宿主（确认单 5.5；S8a）：右下角的提示都在这一处纵向堆叠，后到在上。
 * 此前审查提示与「已由手机答复」提示各自 position: fixed 在同一个坐标，同时出现会完全重叠。
 *
 * - 审查提示 / 手机答复提示直接复用既有组件（它们的文件不改）：定位由宿主负责——它们自身的
 *   .review-hint-toast 在宿主内被 shell.css 覆盖成静态定位。手机应答行为不变（OA-11），只是归位；
 * - 「系统通知发送失败」提示是新的（1.31：系统通知发不出去时补一条应用内提示）：
 *   notifyFailedNotice 为 null 时不渲染，关闭即 dismissNotifyFailed()；
 * - 宿主常驻，一条提示都没有时也在；
 * - 宿主自身是普通容器，不带 role：两条既有提示各自带 role="status"，新的那条也自带——
 *   嵌套的 live region 会让读屏重复播报，所以 live region 只落在每条提示自己身上；
 * - 到场序（后到在上）由宿主自己记：三条提示的数据里没有可比的时间戳（审查提示根本没有），
 *   所以按各提示的数据对象首次出现的先后编号。记在组件实例上（卸载重挂从头记）；
 *   编号是按对象幂等的惰性初始化，同一次提交里重复渲染得到同一个序。
 */
export function ToastHost(): ReactElement {
  const t = useI18n()
  const reviewHint = useAppStore((s) => s.reviewHint)
  const answerNotice = useAppStore((s) => s.answerNotice)
  const notifyFailedNotice = useAppStore((s) => s.notifyFailedNotice)
  const handoffSuggest = useAppStore((s) => s.handoffSuggest)
  const dismissNotifyFailed = useAppStore((s) => s.dismissNotifyFailed)

  const arrival = useRef({ seq: 0, seen: new WeakMap<object, number>() })
  const arrivalOf = (key: object): number => {
    const memo = arrival.current
    const known = memo.seen.get(key)
    if (known !== undefined) return known
    memo.seq += 1
    memo.seen.set(key, memo.seq)
    return memo.seq
  }

  const items: Array<{ kind: ToastKind; arrivedAt: number; node: ReactElement }> = []
  if (reviewHint !== null) {
    items.push({ kind: 'review', arrivedAt: arrivalOf(reviewHint), node: <ReviewHintToast /> })
  }
  if (answerNotice !== null) {
    items.push({ kind: 'answer', arrivedAt: arrivalOf(answerNotice), node: <AnswerNoticeToast /> })
  }
  if (notifyFailedNotice !== null) {
    items.push({
      kind: 'notify',
      arrivedAt: arrivalOf(notifyFailedNotice),
      node: (
        <div
          className="review-hint-toast toast-notify-failed"
          role="status"
          data-testid="notify-failed-toast"
        >
          <span>{t('notify.failedHint')}</span>
          <button type="button" className="btn small" onClick={dismissNotifyFailed}>
            {t('common.close')}
          </button>
        </div>
      )
    })
  }
  if (handoffSuggest !== null) {
    items.push({ kind: 'handoff', arrivedAt: arrivalOf(handoffSuggest), node: <HandoffToast /> })
  }
  // 后到在前（DOM 序 = 视觉自上而下）；key 取提示种类，重排时 React 只挪节点、不重挂——
  // 既有提示的 10s 自动收起计时不会因为又来了一条而重新开始
  items.sort((a, b) => b.arrivedAt - a.arrivedAt)
  return (
    <div className="toast-host" data-testid="toast-host">
      {items.map((item) => (
        <Fragment key={item.kind}>{item.node}</Fragment>
      ))}
    </div>
  )
}
