import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, RefObject } from 'react'
import type { ConnectionRuntimeState, TaskRecord } from '../../../shared/types'
import { resolveTerminalTarget, selectPendingTasks, selectTabSequence, sidCidOf, sidIndexOf, useAppStore } from '../store'
import type { TabSeqItem, TermLocalRecord } from '../store'
import { useI18n } from '../i18n'
import { beginTabStripNavigation, endTabStripNavigation } from '../hooks/tab-strip-nav'
import { AttentionInbox } from './AttentionInbox'
import { CloseTerminalDialog } from './CloseTerminalDialog'
import { openGitWorkbench, resolveGitWorkbenchTarget } from './CommandPalette'
import { SurfaceBoundary } from './ErrorBoundary'
import { SidebarMenu } from './SidebarMenu'
import { Icon } from './icons'
import { TaskStatusDot } from './TaskStatusDot'
import { AgentLogo } from './AgentLogo'
import { connStateText } from './statusVisual'
import '../styles/tabbar-shell.css'

type StoreState = ReturnType<typeof useAppStore.getState>

/**
 * 已打开任务 tab：名称 + 状态色；点击切换 active；× 关闭（**运行中的任务一并停止**，
 * 与 Windows Terminal 关标签的直觉一致——v1.1.0 用户反馈「关了窗口退出仍提示有任务
 * 在运行」，根因是 × 只关视图、PTY 仍在后台跑）。
 * A4 键盘可达（roving tabindex）：前台 tab tabIndex=0、其余 -1；左右方向键切换相邻
 * （wrap）；切换后焦点随前台 tab 移动（提交后由 effect 聚焦新 tab）。
 *
 * v2.3.0 壳层改版（确认单 1.12 / 1.13 / 2.4 / 3.6 / 3.7）：tab 列表取自 store 的统一序列
 * `selectTabSequence`（任务 → Git → 每台 SSH → 零台空态占位），与 cycleTab / jumpToTab
 * （Ctrl+Tab / Ctrl+1..9）同一份顺序；整栏不再因「零 tab」早退——右端胶囊区是注意力的入口，
 * 没有 tab 时也必须留着。
 */

/** 前台下标推断所需的 store 切片 */
interface ForegroundInput {
  activeTaskId: string | null
  reviewActive: boolean
  gitActive: boolean
  sshActive: boolean
  sshConsoleCid: string | null
}

/**
 * 统一序列里此刻在前台的 tab 下标——aria-selected、roving tabindex 与「谁被滚入可视区」
 * 都以它为准（与 store 里 cycleTab 的当前位置同口径）：
 * SSH 前台按当前台找（零台空态找占位）→ Git / 审查前台找合并 tab → 任务前台找 activeTaskId。
 * 前台是哪一类就只在那一类里找；对不上返回 -1——没有 tab 被选中（3.7：Git / SSH 前台下
 * 任务 tab 不算在前台，哪怕状态不一致也不回落到它），tabIndex 0 落到首个 tab 上（键盘仍进得来）。
 */
function foregroundIndexOf(seq: readonly TabSeqItem[], s: ForegroundInput): number {
  if (s.sshActive) {
    return s.sshConsoleCid !== null
      ? seq.findIndex((x) => x.kind === 'ssh' && x.connectionId === s.sshConsoleCid)
      : seq.findIndex((x) => x.kind === 'ssh-empty')
  }
  if (s.gitActive || s.reviewActive) return seq.findIndex((x) => x.kind === 'git')
  if (s.activeTaskId !== null) {
    return seq.findIndex((x) => x.kind === 'task' && x.taskId === s.activeTaskId)
  }
  return -1
}

/** 各 tab 共用的 props：下标（data-seq-index 供聚焦 / 滚动定位）、是否在前台、是否在 Tab 键序里 */
interface TabShellProps {
  index: number
  selected: boolean
  tabbable: boolean
  onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void
}

export function TabBar() {
  const tr = useI18n()
  const tasks = useAppStore((s) => s.tasks)
  const openTaskIds = useAppStore((s) => s.openTaskIds)
  const activeTaskId = useAppStore((s) => s.activeTaskId)
  const cycleTab = useAppStore((s) => s.cycleTab)
  // 审查 / Git 合并虚拟 tab 与 SSH tab 的出现条件
  const reviewState = useAppStore((s) => s.reviewState)
  const reviewActive = useAppStore((s) => s.reviewActive)
  const gitPanel = useAppStore((s) => s.gitPanel)
  const gitActive = useAppStore((s) => s.gitActive)
  const termLocals = useAppStore((s) => s.termLocals)
  // W6：SSH tab 右键「复制连接开新终端」菜单锚点
  const [sshDupMenu, setSshDupMenu] = useState<{ x: number; y: number; sid: string } | null>(null)
  const sshDupNullBtn = useRef<HTMLButtonElement>(null)
  const termById = useMemo(() => new Map(termLocals.map((t) => [t.id, t])), [termLocals])
  const [closeConfirmId, setCloseConfirmId] = useState<string | null>(null)
  const sshConsoleCid = useAppStore((s) => s.sshConsoleCid)
  const sshActive = useAppStore((s) => s.sshActive)
  const sshOpenCids = useAppStore((s) => s.sshOpenCids)
  // 待处理计数（与收件箱同源：running ∧ awaiting ∧ 未被手机应答挂起）
  const activityMap = useAppStore((s) => s.activityMap)
  const attention = useAppStore((s) => s.attention)
  const answerPendings = useAppStore((s) => s.answerPendings)

  // 与 store 的 selectTabSequence(get()) 逐项同源：这里把它读的每个切片都订阅了，任一变化即重算
  const seq = useMemo<TabSeqItem[]>(
    () =>
      selectTabSequence({
        tasks,
        openTaskIds,
        reviewState,
        gitPanel,
        sshOpenCids,
        sshConsoleCid,
        sshActive,
        termLocals
      }),
    [tasks, openTaskIds, reviewState, gitPanel, sshOpenCids, sshConsoleCid, sshActive, termLocals]
  )
  const pendingCount = useMemo(
    () => selectPendingTasks({ tasks, activityMap, attention, answerPendings }).length,
    [tasks, activityMap, attention, answerPendings]
  )
  const fgIndex = foregroundIndexOf(seq, { activeTaskId, reviewActive, gitActive, sshActive, sshConsoleCid })
  // 选择器只取原数组（稳定引用），查找在 memo 里做——tab 多时不必每个 tab 再扫一遍 tasks
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t] as const)), [tasks])

  const listRef = useRef<HTMLDivElement>(null)
  /** 待处理胶囊：收件箱关闭时把焦点还给它（触发器） */
  const capsuleRef = useRef<HTMLButtonElement>(null)
  /** 方向键切走后「焦点跟到新前台 tab」的请求号（每次方向键 +1）与已处理到的请求号 */
  const [focusReq, setFocusReq] = useState(0)
  const focusDone = useRef(0)

  // 3.6：前台 tab 变化即滚入可视区（键盘切换、点击、Ctrl+Tab、通知跳转都走这里）。
  // scrollIntoView 可选调用：jsdom 没有这个 API。block 也取 nearest——只做最小滚动，
  // 不为了对齐 tab 把整页 / 终端区带着滚。
  // 方向键的移焦请求与 cycleTab 的 store 更新落在同一次提交里：请求号与已处理号不等才聚焦，
  // 之后鼠标点击等别的原因改变前台时不会残留着一次待处理的聚焦（那会抢走焦点）。
  useEffect(() => {
    if (fgIndex < 0) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-seq-index="${fgIndex}"]`)
    if (el === undefined || el === null) return
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    if (focusReq !== focusDone.current) {
      focusDone.current = focusReq
      el.focus({ preventScroll: true })
    }
  }, [fgIndex, focusReq])

  // 收口评审 V-5：方向键导航信号的生命周期——方向键在 onTabKeyDown 里置位；任何非方向键的
  // 按键与指针按下清零（见 hooks/tab-strip-nav）。任务终端与 SSH 终端的自动聚焦据此让位
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') endTabStripNavigation()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', endTabStripNavigation, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', endTabStripNavigation, true)
      endTabStripNavigation()
    }
  }, [])

  // 1.15：收件箱不在 SSH 视图内展开。鼠标点 SSH tab 时「点外部关闭」已经把它收了；键盘等方式
  // （Ctrl+Shift+S）进入 SSH 视图时若它还开着，就地收起——否则离开 SSH 视图那一刻会突然弹回并抢焦点
  const inboxOpen = useAppStore((s) => s.inboxOpen)
  useEffect(() => {
    if (sshActive && inboxOpen) useAppStore.getState().setInboxOpen(false)
  }, [sshActive, inboxOpen])

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLElement>): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    if (seq.length < 2) return
    e.preventDefault()
    // 2.4：方向键与 Ctrl+Tab 共用统一序列（任务 → Git → SSH）。焦点不在这里直接移——
    // store 更新、DOM 提交后由上面的 effect 落到新的前台 tab（roving tabindex 已翻转）
    beginTabStripNavigation() // 收口评审 V-5：这次切换来自方向键，终端不抢焦
    setFocusReq((n) => n + 1)
    cycleTab(e.key === 'ArrowLeft' ? -1 : 1)
  }

  const shell = (index: number): Omit<TabShellProps, 'onKeyDown'> => ({
    index,
    selected: index === fgIndex,
    tabbable: index === fgIndex || (fgIndex < 0 && index === 0)
  })

  // 分组判定用的「上一个任务 tab 的项目」——只对序列里的任务项更新
  let prevProjectId: string | null = null

  return (
    <div className="tabbar" data-testid="tabbar">
      {/* 5.4：tab 区、胶囊区各自隔离——tab 渲染抛错只塌 tab 区，注意力的入口（胶囊区）仍在 */}
      <SurfaceBoundary>
        <div className="tabbar-tabs" role="tablist" ref={listRef}>
          {seq.map((item, i) => {
            if (item.kind === 'task') {
              const task = taskById.get(item.taskId)
              if (task === undefined) return null
              // 3.1：同项目的连续 tab 只在首个显示项目名（任务 tab 在序列里连续，虚拟 tab 不打断分组）
              const showProject = task.projectId !== prevProjectId
              prevProjectId = task.projectId
              // 3.2：与待答复形状同一口径（running ∧ awaiting）——「等手机」挂起的任务确实在等，
              // tab 上照常标识；它只是不进待处理集（selectPendingTasks 负责排除）
              const awaiting = task.status === 'running' && activityMap[task.id] === 'awaiting'
              return (
                <TaskTab
                  key={item.taskId}
                  task={task}
                  showProject={showProject}
                  awaiting={awaiting}
                  {...shell(i)}
                  onKeyDown={onTabKeyDown}
                />
              )
            }
            if (item.kind === 'git') return <GitTab key="git" {...shell(i)} onKeyDown={onTabKeyDown} />
            if (item.kind === 'term') {
              const rec = termById.get(item.id)
              if (rec === undefined) return null
              return (
                <TermTab
                  key={item.id}
                  record={rec}
                  onRequestClose={(tid) => setCloseConfirmId(tid)}
                  {...shell(i)}
                  onKeyDown={onTabKeyDown}
                />
              )
            }
            if (item.kind === 'ssh') {
              return (
                <SshTab
                  key={item.connectionId}
                  connectionId={item.connectionId}
                  current={sshConsoleCid === item.connectionId}
                  {...shell(i)}
                  onKeyDown={onTabKeyDown}
                  onDuplicate={(sid, e) => {
                    e.preventDefault()
                    setSshDupMenu({ x: e.clientX, y: e.clientY, sid })
                  }}
                />
              )
            }
            return <SshEmptyTab key="ssh-empty" {...shell(i)} onKeyDown={onTabKeyDown} />
          })}
        </div>
      </SurfaceBoundary>
      {/* 6.6：全应用唯一的礼貌级 live region——只播报计数，各徽标自身不做 live region。
          放在错误边界之外：胶囊区塌了，播报也还在 */}
      <span className="tabbar-live" aria-live="polite" data-testid="attention-live">
        {tr('attention.liveCount', { n: pendingCount })}
      </span>
      <SurfaceBoundary>
        <CapsuleZone
          pendingCount={pendingCount}
          inboxOpen={inboxOpen}
          sshActive={sshActive}
          capsuleRef={capsuleRef}
        />
      </SurfaceBoundary>
      {/* 待处理收件箱：自带入 Esc 栈与错误边界，经 portal 挂 body（层级 160，契约 C-13）；关闭时返回 null */}
      <AttentionInbox triggerRef={capsuleRef} />
      {/* W6：SSH tab 右键菜单（复制连接开新实例） */}
      <button ref={sshDupNullBtn} style={{ display: 'none' }} aria-hidden="true" tabIndex={-1} />
      {sshDupMenu !== null && (
        <SidebarMenu
          triggerRef={sshDupNullBtn}
          anchor={{ x: sshDupMenu.x, y: sshDupMenu.y }}
          onClose={() => setSshDupMenu(null)}
          items={[
            {
              label: tr('ssh.dupTab'),
              onClick: () => {
                void useAppStore.getState().duplicateSshConsole(sshDupMenu.sid)
              }
            }
          ]}
        />
      )}
      {closeConfirmId !== null && termById.get(closeConfirmId) !== undefined && (
        <CloseTerminalDialog
          record={termById.get(closeConfirmId) as TermLocalRecord}
          onDismiss={() => setCloseConfirmId(null)}
        />
      )}
    </div>
  )
}

/** 胶囊区的 props：计数与开合由 TabBar 算好传入；capsuleRef 供收件箱把焦点还给胶囊 */
interface CapsuleZoneProps {
  pendingCount: number
  inboxOpen: boolean
  sshActive: boolean
  capsuleRef: RefObject<HTMLButtonElement | null>
}

/** 胶囊里「当前作用域」的连接：远程连接（四态之一）/ 本机 / 没有活动任务 */
type ScopeConnection =
  | { kind: 'remote'; state: ConnectionRuntimeState; attempt: number | undefined; name: string }
  | { kind: 'local' }

/**
 * 当前前台任务所属连接的状态（3.3 的「连接状态」）。本地任务 = 本机；没有活动任务（或其项目已不存在）
 * 返回 null——没有「当前作用域」可报。还没有收到过状态事件按 offline（与侧栏服务器行的取法一致）。
 */
function scopeConnectionOf(
  s: Pick<StoreState, 'projects' | 'connections' | 'connectionStates'>,
  tasks: TaskRecord[],
  activeTaskId: string | null
): ScopeConnection | null {
  const task = tasks.find((x) => x.id === activeTaskId)
  const project = task === undefined ? undefined : s.projects.find((p) => p.id === task.projectId)
  if (project === undefined) return null
  const cid = project.connectionId
  if (cid === undefined) return { kind: 'local' }
  const entry = s.connectionStates[cid]
  return {
    kind: 'remote',
    state: entry?.state ?? 'offline',
    attempt: entry?.attempt,
    name: s.connections.find((c) => c.id === cid)?.name ?? cid
  }
}

/**
 * 胶囊区（3.3 / 3.4 / 1.12 / 1.15）：Git 入口 + 连接状态 + 待处理计数，固定在 tab 栏右端。
 * SSH 前台只留待处理计数——Git 与连接状态是任务 / 项目元素，SSH 视图里没有；此时胶囊只显示纯数字。
 */
function CapsuleZone({ pendingCount, inboxOpen, sshActive, capsuleRef }: CapsuleZoneProps): React.JSX.Element {
  const tr = useI18n()
  const projects = useAppStore((s) => s.projects)
  const selectedProjectId = useAppStore((s) => s.selectedProjectId)
  const gitPanel = useAppStore((s) => s.gitPanel)
  const tasks = useAppStore((s) => s.tasks)
  const activeTaskId = useAppStore((s) => s.activeTaskId)
  const connections = useAppStore((s) => s.connections)
  const connectionStates = useAppStore((s) => s.connectionStates)

  const gitDisabled =
    resolveGitWorkbenchTarget({ projects, selectedProjectId, gitPanel, tasks, activeTaskId }) === null
  const scope = sshActive
    ? null
    : scopeConnectionOf({ projects, connections, connectionStates }, tasks, activeTaskId)
  // 胶囊的「待处理」文字段：独立的键，不从 attention.capsule 模板里抠字（模板一换结构就会碎）。
  // 数字与文字分两段，窄窗口才能只留图标 + 数字（3.5）。现行中英文案都是「数字在前」，
  // 所以拼出来与 attention.capsule {n} 逐字相同（「2 待处理」/「2 pending」）
  const unit = tr('attention.capsuleLabel')

  const onGitClick = (): void => {
    // 与 App.tsx 的 Ctrl+Shift+D、命令面板的「打开 Git 工作台」同一份（S7a 导出）：未开 → openGitPanel(目标)，
    // 已开 → activateGit 置前。按钮的名义是「打开」，不做快捷键那条「已在前台 → 回终端」的切换
    if (gitDisabled) return
    openGitWorkbench(useAppStore.getState())
  }

  // 第 2 步 W1（确认单 2.5 / E2）：终端按钮目标解析——SSH 前台=纯 SSH；前台任务=本机/上下文；无前台=选中项目→置灰
  const sshConsoleCid = useAppStore((s) => s.sshConsoleCid)
  const termTarget = resolveTerminalTarget({ tasks, activeTaskId, projects, selectedProjectId, sshActive, sshConsoleCid })
  const onTermClick = (): void => {
    if (termTarget === null) return
    const s = useAppStore.getState()
    if (termTarget.kind === 'local') void s.openTermLocal(termTarget.projectId)
    else void s.openSshConsole(termTarget.connectionId, termTarget.dir)
  }

  const onCapsuleClick = (): void => {
    const s = useAppStore.getState()
    if (s.sshActive) {
      // 1.15：SSH 视图下点计数 = 切回开发视图并打开收件箱（收件箱不在 SSH 视图内展开）——
      // 走通知落点 / 托盘「收件箱」同一个动作：只换前台，SSH 台留存、不断 shell
      s.focusTaskFromNotice(null)
      return
    }
    s.setInboxOpen(!s.inboxOpen)
  }

  const scopeText = (state: ConnectionRuntimeState): string => connStateText(tr, state, scope?.kind === 'remote' ? scope.attempt : undefined)

  return (
    <div className="tab-cap" data-testid="tab-capsules">
      {/* 2026-12-01 所有者验收 + ui-ux-pro-max §9（persistent-nav/nav-label-icon）：SSH 前台的可见返回途径。
          放胶囊区（全局常驻主导航带）而非 SSH 侧栏——第一步确认单 4.3 钉死侧栏纯服务器列表零项目元素；
          只换前台、不断 shell、控制台 tab 保留（与「从 SSH 切回任务只换前台」同哲学） */}
      {sshActive && (
        <button
          type="button"
          className="tab-cap-btn"
          data-testid="tab-projects"
          title={tr('ssh.backToProjects')}
          aria-label={tr('ssh.backToProjects')}
          onClick={() => useAppStore.setState({ sshActive: false })}
        >
          <Icon name="folder" size={14} />
          <span className="tab-cap-text">{tr('ssh.backToProjects')}</span>
        </button>
      )}
      {!sshActive && (
        <button
          type="button"
          className="tab-cap-btn"
          data-testid="tab-git"
          title={tr('tab.gitButtonTitle')}
          aria-label={tr('tab.gitButtonTitle')}
          aria-disabled={gitDisabled || undefined}
          onClick={onGitClick}
        >
          <Icon name="git-branch" size={14} />
          <span className="tab-cap-text">{tr('tab.gitButton')}</span>
        </button>
      )}
      {/* 第 2 步 W1（确认单 2.5 / 1.2）：终端按钮在 Git 之后；SSH 前台=当前连接纯 SSH，只留图标 */}
      <button
        type="button"
        className="tab-cap-btn"
        data-testid="tab-term"
        title={tr('term.capTitle')}
        aria-label={tr('term.capTitle')}
        aria-disabled={termTarget === null || undefined}
        onClick={onTermClick}
      >
        <Icon name="terminal" size={14} />
        {!sshActive && <span className="tab-cap-text">{tr('term.capButton')}</span>}
      </button>
      {!sshActive && scope !== null && (
        <span
          className="tab-cap-conn"
          data-state={scope.kind === 'local' ? 'local' : scope.state}
          data-testid="tab-conn"
          title={tr('tab.connTitle')}
        >
          <span className="tab-cap-dot" aria-hidden="true" />
          <span className="tab-cap-conn-text">
            {scope.kind === 'local'
              ? tr('sidebar.scopeLocal')
              : scope.state === 'connected'
                ? scope.name
                : scopeText(scope.state)}
          </span>
          {/* 已连接时可见文字是连接名，状态只靠圆点颜色——给读屏补一份状态文案 */}
          {scope.kind === 'remote' && scope.state === 'connected' && (
            <span className="tab-cap-sr">{scopeText('connected')}</span>
          )}
        </span>
      )}
      <button
        ref={capsuleRef}
        type="button"
        className={
          'tab-cap-btn tab-cap-attn' +
          (pendingCount > 0 ? ' has-pending' : '') +
          (inboxOpen ? ' is-open' : '')
        }
        data-testid="attention-capsule"
        // 不设 aria-label：可访问名称由可见内容得出（「2 待处理」/ SSH 视图与窄窗口下的「2」），
        // 与屏幕上的文字一致（语音控制照着念才匹配得上）；title 取 attention.capsuleTitle，作描述
        title={tr('attention.capsuleTitle', { n: pendingCount })}
        aria-haspopup="dialog"
        aria-expanded={inboxOpen}
        onClick={onCapsuleClick}
      >
        {/* 1.15：SSH 视图下只显示纯数字（不含任何项目 / 任务内容）；数字与文字分段，供窄窗口降级（3.5） */}
        {sshActive ? null : <Icon name="alert" size={14} />}
        <span className="tab-cap-n">{pendingCount}</span>
        {sshActive || unit === '' ? null : (
          <>
            {' '}
            <span className="tab-cap-label">{unit}</span>
          </>
        )}
      </button>
    </div>
  )
}

/**
 * 关 tab：运行中先停任务再关视图（停止失败也关视图——后台孤儿会话不该占着 tab；
 * 任务行仍可「恢复」）。非 running（stopped/exited）只需关视图。
 * v2.2.2：quiet 停止——关窗口是用户本人在场的动作，「已停止」不推手机（2026-11-17 指令）。
 */
function closeTabAndStop(task: TaskRecord): void {
  const { closeTab, stopTaskFlow } = useAppStore.getState()
  closeTab(task.id)
  if (task.status === 'running') void stopTaskFlow(task.id, { quiet: true })
}

function TaskTab({
  task,
  index,
  selected,
  tabbable,
  onKeyDown,
  showProject,
  awaiting
}: TabShellProps & { task: TaskRecord; showProject: boolean; awaiting: boolean }) {
  const tr = useI18n()
  const projects = useAppStore((s) => s.projects)
  const setActive = useAppStore((s) => s.setActive)
  // v2.1.6：完整标题=项目名-任务名（项目缺失回落任务名）。3.1：项目名在空间不足时整体隐藏、
  // 同组只在首个 tab 显示——但悬停（title）与可访问名称始终是这一份完整文本：
  // 读屏不靠显示出来的项目名，既有的 /项目-任务/ 名称查询也照旧可用
  const projectName = projects.find((p) => p.id === task.projectId)?.name
  const hasProject = projectName !== undefined && projectName !== ''
  const fullTitle = hasProject && projectName !== undefined ? `${projectName}-${task.name}` : task.name
  // agent logo 紧贴项目名之前；完整类型名进 title，读屏仍由 tab 的 aria-label 承担
  const agentId = task.agentId ?? 'claude'
  const agentLabel =
    agentId === 'claude'
      ? tr('tree.agentClaude')
      : agentId === 'codebuddy'
        ? tr('tree.agentCodebuddy')
        : agentId
  const className = ['tab', 'task-tab', selected ? 'active' : '', awaiting ? 'awaiting' : '']
    .filter((c) => c !== '')
    .join(' ')
  return (
    <div
      role="tab"
      aria-selected={selected}
      className={className}
      aria-label={awaiting ? `${fullTitle} ${tr('tab.awaitLabel')}` : fullTitle}
      data-task-id={task.id}
      data-seq-index={index}
      tabIndex={tabbable ? 0 : -1}
      title={fullTitle}
      onClick={() => setActive(task.id)}
      onKeyDown={onKeyDown}
    >
      {/* 3.2 / 4.28：顶部红条——轻微脉冲，受 prefers-reduced-motion 门控（见 tabbar-shell.css） */}
      {awaiting && <span className="tab-await-bar" aria-hidden="true" />}
      <TaskStatusDot task={task} />
      <span className="tab-name">
        <AgentLogo
          agentId={agentId}
          size={13}
          className="tab-agent-logo"
          data-testid="tab-agent-logo"
          title={tr('tree.agentBadgeTitle', { name: agentLabel })}
        />
        {showProject && hasProject && projectName !== undefined ? (
          <>
            <span className="tab-proj">{projectName}</span>
            <span className="tab-sep2" aria-hidden="true">
              ›
            </span>
          </>
        ) : null}
        <span className="tab-task">{task.name}</span>
      </span>
      {awaiting && <span className="tab-await-label">{tr('tab.awaitLabel')}</span>}
      <button
        type="button"
        className="tab-close"
        title={tr(task.status === 'running' ? 'tab.closeStop' : 'tab.close')}
        onClick={(e) => {
          e.stopPropagation()
          closeTabAndStop(task)
        }}
      >
        ×
      </button>
    </div>
  )
}

/** v2.2.5 Git 虚拟 tab（合并原审查 tab——用户指令：审查窗口移除并入 Git 面板）：
 *  工作区模式=变更文件数角标；点击=工作区模式（无 reviewState 则进历史）；
 *  × 同时关 reviewState 与 gitPanel。 */
function GitTab({ index, selected, tabbable, onKeyDown }: TabShellProps) {
  const tr = useI18n()
  const reviewState = useAppStore((s) => s.reviewState)
  const gitPanel = useAppStore((s) => s.gitPanel)
  const projects = useAppStore((s) => s.projects)
  const activateReview = useAppStore((s) => s.activateReview)
  const pid = gitPanel?.projectId ?? reviewState?.projectId ?? ''
  const project = projects.find((p) => p.id === pid)
  const wcCount = reviewState !== null && reviewState.projectId === pid ? reviewState.files.length : 0
  return (
    <div
      role="tab"
      aria-selected={selected}
      className={selected ? 'tab review-tab active' : 'tab review-tab'}
      data-testid="git-tab"
      data-seq-index={index}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => {
        if (reviewState !== null && reviewState.projectId === pid) activateReview()
        else if (gitPanel !== null) useAppStore.getState().activateGit()
        else if (pid !== '') void useAppStore.getState().openGitPanel(pid)
      }}
      onKeyDown={onKeyDown}
      title={project?.dir ?? ''}
    >
      <span className="review-tab-icon" aria-hidden="true">
        ⑂
      </span>
      <span className="tab-name">{tr('git.tabLabel', { name: project?.name ?? '' })}</span>
      {wcCount > 0 && (
        <span className="review-tab-count" aria-label={tr('review.tabCountAria', { count: wcCount })}>
          {wcCount}
        </span>
      )}
      <button
        type="button"
        className="tab-close"
        title={tr('review.close')}
        onClick={(e) => {
          e.stopPropagation()
          useAppStore.getState().closeReview()
          useAppStore.getState().closeGitPanel()
        }}
      >
        ×
      </button>
    </div>
  )
}

/** v2.1.6 SSH 终端 tab：每台（连接）一个——▣ 图标 + 连接名，点击切台（不重开 shell），
 *  × 只关该台；关的是当前台由 store 切换 / 退出视图。 */
function SshTab({
  connectionId,
  current,
  index,
  selected,
  tabbable,
  onKeyDown,
  onDuplicate
}: TabShellProps & { connectionId: string; current: boolean; onDuplicate: (sid: string, e: ReactMouseEvent) => void }) {
  // W6（2026-12-01）：connectionId 实为实例 sid；首实例单级名，第二实例起两级名「连接 › 终端 n」
  const sid = connectionId
  const cid = sidCidOf(sid)
  const n = sidIndexOf(sid)
  const tr = useI18n()
  const conn = useAppStore((s) => s.connections.find((c) => c.id === cid))
  const activateSshConsoleCid = useAppStore((s) => s.activateSshConsoleCid)
  return (
    <div
      role="tab"
      aria-selected={selected}
      className={selected ? 'tab ssh-tab active' : 'tab ssh-tab'}
      data-testid={current ? 'ssh-tab' : undefined}
      data-connection-id={sid}
      data-seq-index={index}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => activateSshConsoleCid(sid)}
      onContextMenu={(e) => onDuplicate(sid, e)}
      onKeyDown={onKeyDown}
      title={
        conn !== undefined
          ? `${conn.user}@${conn.host}:${conn.port}${n > 1 ? ` · ${tr('ssh.tabInstance', { n: String(n) })}` : ''}`
          : sid
      }
    >
      <span className="ssh-tab-icon" aria-hidden="true">
        ▣
      </span>
      <span className="tab-name">
        {n > 1 ? (
          <>
            <span className="tab-proj">{conn?.name ?? cid}</span>
            <span className="tab-sep2" aria-hidden="true">
              ›
            </span>
            <span className="tab-task">{tr('ssh.tabInstance', { n: String(n) })}</span>
          </>
        ) : (
          tr('ssh.tabLabel', { name: conn?.name ?? cid })
        )}
      </span>
      <button
        type="button"
        className="tab-close"
        title={tr('ssh.railToggleTitle')}
        onClick={(e) => {
          e.stopPropagation()
          useAppStore.getState().closeSshConsoleFor(connectionId)
        }}
      >
        ×
      </button>
    </div>
  )
}

/** v2.1.2 空态保留：零台但 SSH 视图前台（cid=null）时渲染单个占位 tab */
function SshEmptyTab({ index, selected, tabbable, onKeyDown }: TabShellProps) {
  const tr = useI18n()
  return (
    <div
      role="tab"
      aria-selected={selected}
      className={selected ? 'tab ssh-tab active' : 'tab ssh-tab'}
      data-testid="ssh-tab"
      data-seq-index={index}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => useAppStore.getState().activateSshConsole()}
      onKeyDown={onKeyDown}
      title={tr('ssh.viewEmptyTitle')}
    >
      <span className="ssh-tab-icon" aria-hidden="true">
        ▣
      </span>
      <span className="tab-name">SSH</span>
      <button
        type="button"
        className="tab-close"
        title={tr('ssh.railToggleTitle')}
        onClick={(e) => {
          e.stopPropagation()
          useAppStore.getState().closeSshConsole()
        }}
      >
        ×
      </button>
    </div>
  )
}

/**
 * 第 2 步 W1 本机终端 tab（确认单 2.3/2.4/3.2）：两级名「项目 › 终端」；状态点 running=绿/exited=灰环；
 * × 关闭：running → 关闭确认（2.6），exited → 直接关。键盘 roving tabindex 与方向键同任务 tab。
 */
function TermTab({
  record,
  onRequestClose,
  index,
  selected,
  tabbable,
  onKeyDown
}: TabShellProps & { record: TermLocalRecord; onRequestClose: (id: string) => void }) {
  const tr = useI18n()
  const projects = useAppStore((s) => s.projects)
  const activate = useAppStore((s) => s.activateTermLocal)
  const close = useAppStore((s) => s.closeTermLocal)
  const projectName = projects.find((p) => p.id === record.projectId)?.name
  const label = projectName !== undefined ? `${projectName}-${tr('term.tabSuffix')}` : tr('term.tabSuffix')
  return (
    <div
      role="tab"
      aria-selected={selected}
      className={selected ? 'tab task-tab active' : 'tab task-tab'}
      data-testid="term-tab"
      data-term-id={record.id}
      data-seq-index={index}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => activate(record.id)}
      onKeyDown={onKeyDown}
      title={label}
      aria-label={label}
    >
      <span className="status-dot" data-visual={record.status === 'running' ? 'idle' : 'exited'} aria-hidden="true" />
      <span className="tab-name">
        {projectName !== undefined && (
          <>
            <span className="tab-proj">{projectName}</span>
            <span className="tab-sep2" aria-hidden="true">
              ›
            </span>
          </>
        )}
        <span className="tab-task">{tr('term.tabSuffix')}</span>
      </span>
      <button
        type="button"
        className="tab-close"
        title={tr('tab.close')}
        aria-label={tr('tab.close')}
        onClick={(e) => {
          e.stopPropagation()
          if (record.status === 'running') onRequestClose(record.id)
          else void close(record.id)
        }}
      >
        ×
      </button>
    </div>
  )
}
