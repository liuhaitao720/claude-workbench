import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { initListeners, useAppStore } from './store'
import { ProjectSidebar } from './components/ProjectSidebar'
import { SshServerSidebar } from './components/SshServerSidebar'
import { TabBar } from './components/TabBar'
import { TerminalPanel, focusActiveTerminal } from './components/TerminalPanel'
import { SmokeBridge } from './components/SmokeBridge'
import { SettingsDialog } from './components/SettingsDialog'
import { ServerInstallDialog } from './components/ServerInstallDialog'
import { ConnectErrorToast, HostKeyConfirmDialog } from './components/HostKeyConfirmDialog'
import { AnswerBanner } from './components/AnswerBanner'
import { ShortcutHost } from './components/ShortcutHost'
import { SurfaceBoundary } from './components/ErrorBoundary'
import { Icon } from './components/icons'
import { NEW_SCOPE } from './components/SettingsScopeBar'
import { ToastHost } from './components/ToastHost'
import { useI18n, syncLanguageToMain } from './i18n'
// v2.3.0 壳层装配样式（错误边界降级面的槽位 / 零项目引导卡 / 浮层宿主）；styles.css 不动
import './styles/shell.css'

/** ?smoke=1：--smoke 冒烟模式下 main 注入的 URL query（模块加载时解析一次，运行期不变） */
const isSmokeMode = new URLSearchParams(window.location.search).get('smoke') === '1'

/**
 * 布局（v0.1.2 重构）：左 sidebar（项目树，任务为可折叠子节点）+ 右主区
 * （TabBar + 终端面板 + 底部状态栏——主区全部留给终端，任务管理不再占用上方空间）。
 * mount：loadAll + initListeners；unmount：全部退订。
 * v0.5①③：底部状态栏（仅版本号，点击开 About）；About/Skills 弹窗状态在 store
 * （StatusBar、折叠 rail、侧栏按钮多入口），onClose 统一关弹窗+焦点还终端。
 * v0.9：Settings 设置中心弹窗同族（About 瘦身为身份页 + 「打开设置」入口）。
 * v1.2.1：关于并入设置中心（左栏末项分类）——独立 AboutDialog 下线；
 * store 里只有 skillsOpen / settingsOpen 两个弹窗开关。
 * v1.2.2：侧栏 ⓘ 入口删除（版本号后只留 Skills / 设置两个图标），关于仍从设置左栏进。
 * v2.3.0 壳层装配（S8a）：各面错误边界、终端聚焦信号、零项目引导卡、统一浮层宿主；
 * 页面级快捷键改由 <ShortcutHost /> 的注册表分发（旧的 window 级 effect 已删）。
 */
export function App() {
  const t = useI18n()
  /**
   * 首轮加载落定前不显示零项目引导卡：挂载那一刻 store 还是空的，有项目的用户会看到卡片闪一下。
   * loadAll 自带 try/catch（失败也落定）；这里的 catch 只兜它外面的连接加载抛出的 rejection。
   */
  const [bootDone, setBootDone] = useState(false)
  useEffect(() => {
    let alive = true
    // v2.3.0（确认单 2.1）：页面级快捷键总开关——五个既有页面级键（Ctrl+N / F / B / Shift+D / Shift+S）
    // 改由 <ShortcutHost /> 的注册表分发；原先散在 App.tsx 与两个侧栏里的 window 级 effect 已删
    // （同一次改动，不留双触发），注册表是唯一执行者
    useAppStore.setState({ pageShortcutsEnabled: true })
    void useAppStore
      .getState()
      .loadAll()
      .catch(() => {})
      .finally(() => {
        if (alive) setBootDone(true)
      })
    const dispose = initListeners()
    // v1.2.0：启动把界面语言同步给 main（托盘/退出确认取同一语言）
    syncLanguageToMain()
    return () => {
      alive = false
      dispose()
    }
  }, [])

  // v1.1.0 启动静默检查应用更新：仅正常模式（smoke 不发网络请求）；结果落 store 供
  // 侧栏版本按钮角标消费，失败静默（手动检查入口在设置中心，会显示具体错误）。
  // v1.2.1：main 侧启动即自动检查（有新版本还会后台下载并在任务结束后自动升级），
  // 这里取的是同一份缓存结果，不会重复打网络。
  useEffect(() => {
    if (isSmokeMode) return
    void window.cwb
      .checkAppUpdate()
      .then((info) => {
        useAppStore.getState().setAppUpdateInfo(info)
      })
      .catch(() => {})
  }, [])

  // v2.3.0 终端聚焦信号：通知点击 / 收件箱「前往」/ 命令面板的任务跳转只切 store 状态
  // （focusTaskFromNotice → requestTerminalFocus），终端 DOM 的聚焦在这里落地——store 不碰 DOM。
  // 只在 tick 变化时聚焦，挂载那一次不算：挂载前已发出的请求不重放，免得一进界面就抢焦点。
  const terminalFocusTick = useAppStore((s) => s.terminalFocusTick)
  const terminalFocusSeen = useRef(terminalFocusTick)
  useEffect(() => {
    if (terminalFocusSeen.current === terminalFocusTick) return
    terminalFocusSeen.current = terminalFocusTick
    focusActiveTerminal()
  }, [terminalFocusTick])

  const projects = useAppStore((s) => s.projects)
  const openTaskIds = useAppStore((s) => s.openTaskIds)
  const settingsOpen = useAppStore((s) => s.settingsOpen)
  // v2.1.2 ①：SSH 视图分治——sshActive 时左侧整栏换「SSH 服务器」列表（零项目元素）
  const sshActive = useAppStore((s) => s.sshActive)
  /**
   * v2.1.1 SSH 竖条/快捷键目标与定位：当前任务所属远程项目（shell cd 注入 +
   * 文件面板直达其工作目录，worktree 任务带 worktree 路径）→ 已连接 → 首个。
   * v2.1.2：零连接不再空转——进 SSH 视图空态（引导新建纯 SSH 连接）。
   */
  const openSshFromContext = (): Promise<void> => {
    const st = useAppStore.getState()
    const task = st.tasks.find((x) => x.id === st.activeTaskId)
    const project = task !== undefined ? st.projects.find((p) => p.id === task.projectId) : undefined
    if (task !== undefined && project?.connectionId !== undefined) {
      return st.openSshConsole(project.connectionId, task.worktreePath ?? task.cwd)
    }
    const target =
      st.connections.find((c) => st.connectionStates[c.id]?.state === 'connected')?.id ??
      st.connections[0]?.id
    if (target === undefined) {
      st.openSshView()
      return Promise.resolve()
    }
    return st.openSshConsole(target)
  }
  /** 竖条按钮用——ref 防每渲染重建闭包过期（v2.3.0 起 Ctrl+Shift+S 走快捷键注册表，不再有 effect 消费它） */
  const openSshFromContextRef = useRef(openSshFromContext)
  openSshFromContextRef.current = openSshFromContext

  // v2.0.3 审查竖条入口目标：当前任务的项目（git——worktree 任务带 worktree 目录）
  // 优先，回落选中项目；两者皆非 git 则不显示
  const activeTaskId = useAppStore((s) => s.activeTaskId)
  const tasks = useAppStore((s) => s.tasks)
  const selectedProjectId = useAppStore((s) => s.selectedProjectId)
  const reviewEntry = useMemo(() => {
    const task = tasks.find((x) => x.id === activeTaskId)
    const byTask =
      task !== undefined ? projects.find((p) => p.id === task.projectId && p.isGit) : undefined
    if (byTask !== undefined && task !== undefined) {
      return { projectId: byTask.id, cwd: task.worktreePath ?? task.cwd }
    }
    const bySel = projects.find((p) => p.id === selectedProjectId && p.isGit)
    return bySel !== undefined ? { projectId: bySel.id, cwd: bySel.dir } : null
  }, [activeTaskId, tasks, projects, selectedProjectId])
  // S6（6.7=A）：连接流程触发 needInstall 时的 server 安装/升级确认弹窗
  const pendingServerInstall = useAppStore((s) => s.pendingServerInstall)
  // v2.3.0（6.7）：引导卡只在主区前台是任务区时显示
  const gitActive = useAppStore((s) => s.gitActive)
  const reviewActive = useAppStore((s) => s.reviewActive)

  /**
   * 引导卡「连接远程服务器」：直达设置中心的「连接与自检」。该分类只在远程作用域可见——本机作用域下
   * 会被分类重置效应弹回通用；零连接时唯一的远程作用域是「＋新建」伪作用域（新建表单直接展开）。
   * 记下原作用域，设置关闭时还原：否则之后从 ⚙ 再开设置会落在新建档单，而不是用户原来的分类。
   */
  const scopeBeforeConnect = useRef<string | null>(null)
  const openConnectSettings = (): void => {
    const st = useAppStore.getState()
    scopeBeforeConnect.current = st.settingsScope
    st.setSettingsScope(NEW_SCOPE)
    st.openSettings('connections')
  }
  const closeSettings = (): void => {
    const st = useAppStore.getState()
    st.closeSettings()
    const prev = scopeBeforeConnect.current
    if (prev !== null) {
      scopeBeforeConnect.current = null
      st.setSettingsScope(prev)
    }
    // v0.4.3 焦点管理③：对话框关闭把键盘焦点还给活跃终端
    focusActiveTerminal()
  }

  // 常驻挂载型浮层的开合状态：交给各自的错误边界做 resetKey（见浮层槽的注释）
  const pendingHostKeyConfirm = useAppStore((s) => s.pendingHostKeyConfirm)
  const connectError = useAppStore((s) => s.connectError)
  const answerPendings = useAppStore((s) => s.answerPendings)
  const paletteOpen = useAppStore((s) => s.paletteOpen)
  const shortcutSheetOpen = useAppStore((s) => s.shortcutSheetOpen)

  return (
    <div className="app">
      <SmokeBridge smoke={isSmokeMode} />
      {/* v2.3.0（5.4）：侧栏、主区、各浮层各包一层错误边界——子面抛错只降级本面，其余照常。
          TabBar 不在 App 级再包：S5 已在其内部给 tab 区、胶囊区、收件箱各包了边界（避免双层）。
          侧栏的 resetKey 取视图：SSH 视图与开发视图是两个侧栏组件，切换视图即换面，旧面的错误不该压住新面 */}
      <SurfaceBoundary resetKey={sshActive}>
        {sshActive ? <SshServerSidebar /> : <ProjectSidebar />}
      </SurfaceBoundary>
      <div className="main-area">
        {/* v2.3.0（6.7）零项目引导卡：替代原先 A3 那行灰字。显示条件沿用 A3（零项目且无打开 tab），
            另加两条：首轮加载已落定（挂载瞬间 store 是空的）、主区前台是任务区（SSH / Git / 审查在前台时
            不叠在它们上面）；有项目无 tab 时仍由 TerminalPanel 空态接管提示 */}
        {bootDone &&
          projects.length === 0 &&
          openTaskIds.length === 0 &&
          !sshActive &&
          !gitActive &&
          !reviewActive && (
            <EmptyGuide
              onOpenDir={() => void useAppStore.getState().openProjectFlow()}
              onConnect={openConnectSettings}
            />
          )}
        <TabBar />
        <div className="main-workspace">
        {/* 主区边界只包终端面板（含 Git 工作台 / SSH 控制台 / 文件面板）：右缘竖条留在边界外，
            终端区塌了 SSH / Git 入口还在。resetKey=活动任务：切任务后旧任务的错误不再压住新任务 */}
        <SurfaceBoundary variant="terminal" resetKey={activeTaskId}>
          <TerminalPanel />
        </SurfaceBoundary>
        {/* v2.0.3 右缘竖条：审查改动常驻入口（此前仅项目菜单⋯/快捷键/AI 完成 toast，
            用户实测「看不见进入方式」）+ 远程文件入口。任务窗口上下文优先：审查=当前
            任务的项目（worktree 任务带 worktree 目录）；文件面板=直达该任务项目工作目录 */}
        <div className="rail-stack">
          {/* v2.1.1 SSH 纯终端入口：任务上下文优先（当前任务所属远程项目——shell cd
              注入 + 文件面板直达其工作目录）；无任务回落已连接/首个连接。
              v2.1.2：无条件常驻——零连接点击进 SSH 视图空态（纯 SSH 创建唯一入口） */}
          <button
            type="button"
            className="files-rail-toggle"
            title={t('ssh.railToggleTitle')}
            data-testid="btn-ssh-rail"
            onClick={() => void openSshFromContextRef.current()}
          >
            {t('ssh.railToggle')}
          </button>
          {reviewEntry !== null && (
            <button
              type="button"
              className="files-rail-toggle"
              title={t('review.railToggleTitle')}
              data-testid="btn-review-rail"
              onClick={() => useAppStore.getState().openGitPanel(reviewEntry.projectId)}
            >
              {t('review.railToggle')}
            </button>
          )}
        </div>
        </div>
      </div>
      {/* v2.3.0（5.4）：浮层各自隔离，都挂在 .shell-overlays 里（该容器不生成盒子，布局与层叠
          同浮层直接挂在 .app 下一致，见 shell.css）——一个浮层抛错只塌这一个，不拖垮其它浮层与主界面。
          浮层的降级面带「关闭」（dismiss）：把它的开合状态复位，崩了之后不至于关不掉。
          条件挂载的两个（设置 / 安装确认）状态一复位边界就卸载；常驻挂载、无内容时返回 null 的几个
          另把开合状态交给 resetKey——状态一复位错误态就清掉，降级面随之消失（只传 dismiss 的话
          状态复位了、降级面还留着） */}
      <div className="shell-overlays">
        {settingsOpen && (
          <SurfaceBoundary dismiss={closeSettings}>
            <SettingsDialog onClose={closeSettings} />
          </SurfaceBoundary>
        )}
        {pendingServerInstall !== null && (
          <SurfaceBoundary dismiss={() => useAppStore.getState().dismissServerInstall()}>
            <ServerInstallDialog
              onClose={() => useAppStore.getState().dismissServerInstall()}
            />
          </SurfaceBoundary>
        )}
        {/* TOFU 首连确认（侧栏/终端直连入口；设置页测试连接路径已有同等 UI） */}
        <SurfaceBoundary
          resetKey={pendingHostKeyConfirm}
          dismiss={() => useAppStore.getState().dismissHostKeyConfirm()}
        >
          <HostKeyConfirmDialog />
        </SurfaceBoundary>
        {/* 连接失败具体文案浮出（此前仅 console.error——用户侧「点了没反应」） */}
        <SurfaceBoundary
          resetKey={connectError}
          dismiss={() => useAppStore.getState().dismissConnectError()}
        >
          <ConnectErrorToast />
        </SurfaceBoundary>
        {/* v2.2.0 手机答复：待答复横幅（左下角浮层，保持现状）。没有开合状态可复位，不给「关闭」；
            挂起集合一变（答复 / 取消 / 新挂起）即清错误态 */}
        <SurfaceBoundary resetKey={answerPendings}>
          <AnswerBanner />
        </SurfaceBoundary>
        {/* v2.3.0（5.5）统一浮层宿主：任务结束审查提示 / 「已由手机答复」提示 / 系统通知发送失败提示
            在右下角纵向堆叠（后到在上）——此前前两个各占同一个坐标，同时出现会完全重叠。
            提示各自会自动收起、没有开合状态，不给「关闭」 */}
        <SurfaceBoundary>
          <ToastHost />
        </SurfaceBoundary>
        {/* 快捷键宿主：命令面板与一览的开合只能经它复位（分发与 Esc 都在它里面）——崩了必须留关闭入口 */}
        <SurfaceBoundary
          resetKey={`${paletteOpen ? 1 : 0}${shortcutSheetOpen ? 1 : 0}`}
          dismiss={() => {
            const st = useAppStore.getState()
            st.setPaletteOpen(false)
            st.setShortcutSheetOpen(false)
          }}
        >
          <ShortcutHost />
        </SurfaceBoundary>
      </div>
    </div>
  )
}

/**
 * 零项目引导卡（确认单 6.7；效果图 design/workbench-shell-v1.html「零任务空态」）：
 * 替代原先主区中部那行灰字——零项目且无 tab 时告诉用户从哪开始，两个动作直达对应流程。
 * 外层铺满主区但不接鼠标事件（右缘竖条、胶囊区照常可点），只有卡片本身可点；层级见 shell.css。
 */
function EmptyGuide({
  onOpenDir,
  onConnect
}: {
  onOpenDir: () => void
  onConnect: () => void
}): ReactElement {
  const t = useI18n()
  return (
    <div className="empty-guide" data-testid="empty-guide">
      <div className="empty-guide-card">
        <Icon name="folder" size={24} className="empty-guide-icon" />
        <h2 className="empty-guide-title">{t('empty.title')}</h2>
        <span className="empty-guide-hint">{t('empty.hint')}</span>
        <span className="empty-guide-acts">
          <button type="button" className="btn primary" data-testid="empty-open-dir" onClick={onOpenDir}>
            <Icon name="folder" size={14} />
            {t('empty.openDir')}
          </button>
          <button type="button" className="btn" data-testid="empty-connect" onClick={onConnect}>
            <Icon name="server" size={14} />
            {t('empty.connect')}
          </button>
        </span>
      </div>
    </div>
  )
}
