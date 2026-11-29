import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { AttentionKind } from '../../../shared/types'
import { useI18n } from '../i18n'
import type { MessageKey, TFn } from '../i18n'
import { useEscapeClose } from '../hooks/useEscapeClose'
import { useSharedClock } from '../hooks/use-shared-clock'
import { selectPendingTasks, useAppStore } from '../store'
import type { PendingTask } from '../store'
import { SurfaceBoundary } from './ErrorBoundary'
import { Icon } from './icons'
import { TaskStatusDot } from './TaskStatusDot'
import '../styles/tabbar-shell.css'

/**
 * 待处理收件箱（v2.3.0 确认单 1.8 / 1.12 / 1.14 / 1.15 / 5.4；效果图 design/workbench-shell-v1.html 第 2 页）。
 *
 * 点 tab 栏右端的待处理胶囊弹出的下拉浮层：谁在等、等了多久、一键到达。条目来自 store 的纯派生
 * `selectPendingTasks`（running ∧ awaiting ∧ 未被手机应答挂起），本组件不另存列表——派生集变化
 * （答复 / 停止 / 删除）即自然增减。行里只放任务名、项目名、事件种类、等待时长、问题数（1.8）：
 * 不显示问题原文、命令或回复摘要。
 *
 * - 经 useEscapeClose 入 Esc 栈：Esc 只关最上层；store 的 overlayDepth 据此得出「有浮层打开」，
 *   前台上报变 null、页面级快捷键让位（确认单 2.12）。
 * - 经 portal 挂 document.body、position: fixed 定位到胶囊下方：层级 160（契约 C-13）落在根层叠上下文，
 *   与右键菜单（200）、对话框（300）直接可比；也不受 tab 栏容器的层叠 / 裁剪影响。
 * - 「前往」走 focusTaskFromNotice——与系统通知点击同一落点（1.26 / 1.27）：开 tab、切过去、
 *   不自动恢复、关收件箱并请求装配层聚焦终端。
 */

/** 浮层宽度（与 tabbar-shell.css 的 .inbox { width } 一致；定位计算按它右缘对齐胶囊） */
const INBOX_WIDTH = 400
const HOUR_MS = 3_600_000
const MIN_MS = 60_000

/** 事件种类 → 文案键（1.8 的三类：权限确认 / 提问或计划 / 表单） */
const KIND_KEYS: Partial<Record<AttentionKind, MessageKey>> = {
  permission: 'attention.kind.permission',
  question: 'attention.kind.question',
  plan: 'attention.kind.question',
  form: 'attention.kind.form'
}

/** 条目的事件种类文案（保持出现顺序；question 与 plan 同文案，并列显示时去重） */
function kindLabels(t: TFn, kinds: readonly AttentionKind[]): string[] {
  const out: string[] = []
  for (const kind of kinds) {
    const key = KIND_KEYS[kind]
    if (key === undefined) continue // stop / stopFailure / exit 是一段 awaiting 的结束，不在待处理条目里
    const label = t(key)
    if (!out.includes(label)) out.push(label)
  }
  return out
}

/**
 * 「已等」文案（1.5：从裁决时刻 firstAt 起算）：≥ 1 小时 / ≥ 1 分钟 / 不足 1 分钟。
 * firstAt 无效（0 或非有限数——还没收到 attention 条目）返回空串：不知道等了多久就不显示；
 * firstAt 略晚于本地时钟（偏差）按已等 0 秒，不出负数。
 */
function waitedLabel(t: TFn, firstAt: number, now: number): string {
  if (!Number.isFinite(firstAt) || firstAt <= 0) return ''
  const elapsed = Math.max(0, now - firstAt)
  if (elapsed >= HOUR_MS) return t('attention.waitedHour', { n: Math.floor(elapsed / HOUR_MS) })
  if (elapsed >= MIN_MS) return t('attention.waitedMin', { n: Math.floor(elapsed / MIN_MS) })
  return t('attention.waitedSec', { n: Math.floor(elapsed / 1_000) })
}

const optionId = (taskId: string): string => `attention-option-${taskId}`

/** 浮层贴在触发器下方、右缘对齐；左侧不出视口（jsdom 下 rect 全 0，退到安全原点） */
function positionBelow(trigger: HTMLElement | null): { top: number; left: number } {
  const width = Math.min(INBOX_WIDTH, window.innerWidth - 16)
  const rect = trigger?.getBoundingClientRect()
  return {
    top: Math.max(4, (rect?.bottom ?? 0) + 4),
    left: Math.max(4, (rect?.right ?? width + 4) - width)
  }
}

/**
 * 收件箱（无开合 props：受 store 的 inboxOpen 控制）。关闭时返回 null，所以宿主可以常驻挂载。
 * `triggerRef` 是待处理胶囊——关闭时焦点还给它。
 */
export function AttentionInbox({ triggerRef }: { triggerRef: RefObject<HTMLElement | null> }): ReactElement | null {
  const inboxOpen = useAppStore((s) => s.inboxOpen)
  const sshActive = useAppStore((s) => s.sshActive)
  // 1.15：收件箱不在 SSH 视图内展开（TabBar 进入 SSH 视图时会把 inboxOpen 复位，这里是渲染侧的兜底）
  const open = inboxOpen && !sshActive
  const close = useCallback((): void => {
    useAppStore.getState().setInboxOpen(false)
  }, [])
  // 经 useEscapeClose 入 Esc 栈（active = open）：关闭时不占栈位
  useEscapeClose(close, open)
  if (!open) return null
  return createPortal(
    // 5.4：浮层内抛错只塌浮层并给「重试」；降级面落在 portal 里，位置与外观仍是浮层的
    <SurfaceBoundary>
      <InboxDialog onClose={close} triggerRef={triggerRef} />
    </SurfaceBoundary>,
    document.body
  )
}

/** 浮层本体：只在打开期间挂载，所以「挂载」=「打开」、「卸载」=「关闭」 */
function InboxDialog({
  onClose,
  triggerRef
}: {
  onClose: () => void
  triggerRef: RefObject<HTMLElement | null>
}): ReactElement {
  const t = useI18n()
  // 「已等」随时间走：订阅共享时钟（模块级按间隔分桶）。本浮层关闭即卸载，不留定时器（6.9）
  useSharedClock(1_000)
  const tasks = useAppStore((s) => s.tasks)
  const projects = useAppStore((s) => s.projects)
  const activityMap = useAppStore((s) => s.activityMap)
  const attention = useAppStore((s) => s.attention)
  const answerPendings = useAppStore((s) => s.answerPendings)
  // 待处理集一律走 selectPendingTasks——不直读 attention[id]（任务转 stopped 后那里可能留陈旧条目）
  const pending = useMemo(
    () => selectPendingTasks({ tasks, activityMap, attention, answerPendings }),
    [tasks, activityMap, attention, answerPendings]
  )
  const taskById = useMemo(() => new Map(tasks.map((x) => [x.id, x] as const)), [tasks])
  const projectNameOf = useMemo(() => new Map(projects.map((p) => [p.id, p.name] as const)), [projects])

  const dialogRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  /** 「点外部关闭」时置真：这种关闭不把焦点塞回胶囊（焦点应留给被点的元素） */
  const skipRestore = useRef(false)
  // 当前项按任务 id 记：列表因 store 变化增减时不串行；已不在列表里 → 回到首行
  const [activeId, setActiveId] = useState<string | null>(null)
  const empty = pending.length === 0
  const activeIndex = pending.findIndex((p) => p.taskId === activeId)
  const currentIndex = activeIndex >= 0 ? activeIndex : empty ? -1 : 0

  // 定位到胶囊下方；窗口缩放时重算（胶囊位置随布局变）
  const [pos, setPos] = useState(() => positionBelow(triggerRef.current))
  useEffect(() => {
    const update = (): void => setPos(positionBelow(triggerRef.current))
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [triggerRef])

  // 打开：焦点移入浮层（有行 → 列表；空态 → 浮层本体）。关闭（卸载）：焦点还给胶囊——
  // 触发器已不在文档里就不聚焦（游离节点），点外部关闭的那种也不聚焦
  useEffect(() => {
    const target = listRef.current ?? dialogRef.current
    if (target !== null) target.focus({ preventScroll: true })
    return () => {
      const el = triggerRef.current
      if (!skipRestore.current && el !== null && el !== undefined && el.isConnected) {
        el.focus({ preventScroll: true })
      }
    }
  }, [triggerRef])

  // 空态 ↔ 有行 之间切换时焦点跟着走：列表没了不落到 body（Esc 仍经 document 监听可达）；
  // 列表回来了焦点回列表——否则方向键没处落
  useEffect(() => {
    if (empty) dialogRef.current?.focus({ preventScroll: true })
    else if (document.activeElement === dialogRef.current || document.activeElement === document.body) {
      listRef.current?.focus({ preventScroll: true })
    }
  }, [empty])

  // 点外部关闭（与 SidebarMenu 的「点外部关闭」同为 mousedown 语义）。浮层打开即移焦，而终端会把 Esc
  // 发给 TUI——没有这一条，点回终端后浮层就关不掉了。触发器不算外部：开合由它的 click 接管
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node | null
      if (target === null) return
      if (dialogRef.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      skipRestore.current = true
      onClose()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [onClose, triggerRef])

  // 当前项跟随滚动（列表超高时键盘移到可视区外要能看见）；scrollIntoView 可选调用：jsdom 没有这个 API
  const currentTaskId = currentIndex >= 0 ? pending[currentIndex].taskId : null
  useEffect(() => {
    if (currentTaskId === null) return
    document.getElementById(optionId(currentTaskId))?.scrollIntoView?.({ block: 'nearest' })
  }, [currentTaskId])

  const go = (taskId: string): void => {
    // 与系统通知点击同一落点（1.26 / 1.27）：它自己会关收件箱、切到该任务并请求聚焦终端
    useAppStore.getState().focusTaskFromNotice(taskId)
  }

  const move = (dir: 1 | -1): void => {
    if (empty) return
    // 两端环绕
    const next = (currentIndex + dir + pending.length) % pending.length
    setActiveId(pending[next].taskId)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLUListElement>): void => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        move(1)
        break
      case 'ArrowUp':
        e.preventDefault()
        move(-1)
        break
      case 'Home':
      case 'End': {
        if (empty) return
        e.preventDefault()
        // 到首尾（不环绕）
        const edge: PendingTask | undefined = e.key === 'Home' ? pending[0] : pending[pending.length - 1]
        if (edge !== undefined) setActiveId(edge.taskId)
        break
      }
      case 'Enter':
        e.preventDefault()
        if (currentTaskId !== null) go(currentTaskId)
        break
      case 'Tab':
        // 浮层里只有列表一个可聚焦控件：放行 Tab 焦点会穿到背后的终端。当作上 / 下移动（照命令面板）
        e.preventDefault()
        move(e.shiftKey ? -1 : 1)
        break
      default:
        break
    }
  }

  return (
    <div
      className="inbox"
      role="dialog"
      aria-label={t('attention.inboxTitle')}
      data-testid="attention-inbox"
      ref={dialogRef}
      tabIndex={-1}
      style={pos}
    >
      <div className="inbox-head">
        <Icon name="alert" size={16} />
        <span className="inbox-title">{t('attention.inboxTitle')}</span>
        {pending.length > 0 && (
          <span className="inbox-count">{t('attention.inboxCount', { n: pending.length })}</span>
        )}
      </div>
      {empty ? (
        <div className="inbox-empty" data-testid="attention-inbox-empty">
          {t('attention.empty')}
        </div>
      ) : (
        <ul
          className="inbox-list"
          role="listbox"
          aria-label={t('attention.inboxTitle')}
          aria-activedescendant={currentTaskId !== null ? optionId(currentTaskId) : undefined}
          ref={listRef}
          tabIndex={0}
          onKeyDown={onKeyDown}
          // 列表上按下鼠标不让列表失焦（点了行之后键盘仍然可用）
          onMouseDown={(e) => e.preventDefault()}
        >
          {pending.map((p, i) => {
            const task = taskById.get(p.taskId)
            // selectPendingTasks 只从 tasks 里选，查不到只是防御
            if (task === undefined) return null
            const projectName = projectNameOf.get(task.projectId)
            // 只拼白名单字段（1.8）：种类文案（并列）+「N 个问题」（> 1 才有）
            const kindLine = [
              kindLabels(t, p.kinds).join(' · '),
              p.episodeQuestions > 1 ? t('attention.questions', { n: p.episodeQuestions }) : ''
            ]
              .filter((x) => x !== '')
              .join(' · ')
            const wait = waitedLabel(t, p.firstAt, Date.now())
            return (
              <li
                key={p.taskId}
                id={optionId(p.taskId)}
                role="option"
                aria-selected={i === currentIndex}
                className="inbox-row"
                data-testid="attention-row"
                data-inbox-task-id={p.taskId}
                onMouseEnter={() => setActiveId(p.taskId)}
                onClick={() => go(p.taskId)}
              >
                <TaskStatusDot task={task} />
                <span className="inbox-main">
                  <span className="inbox-name">
                    {task.name}
                    {projectName !== undefined && projectName !== '' && (
                      <span className="inbox-proj"> · {projectName}</span>
                    )}
                  </span>
                  {kindLine !== '' && <span className="inbox-kind">{kindLine}</span>}
                </span>
                <span className="inbox-wait">{wait}</span>
              </li>
            )
          })}
        </ul>
      )}
      <div className="inbox-foot">
        {pending.length > 0 && (
          <>
            <span>{t('attention.hintNav')}</span>
            <span>{t('attention.hintGo')}</span>
          </>
        )}
        <span>{t('attention.hintClose')}</span>
      </div>
    </div>
  )
}
