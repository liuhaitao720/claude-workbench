/// <reference types="node" />
import './test-setup'
// 样式红线断言走 node fs 直读源文本（jsdom 不加载 CSS；vitest 对 css 导入一律 no-op，见 tabbar-shell.test 同款说明）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AnswerResolvedEvent, ProjectRecord, ReviewHintEvent, TaskRecord } from '../../shared/types'
import { App } from './App'
import { terminalCache } from './components/TerminalPanel'
import { resetEscapeStackForTest } from './hooks/escape-stack'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import type { CwbApiMock } from './test-helpers'
import { useAppStore } from './store'

/**
 * v2.3.0 壳层装配（S8a）：把前序子任务产出的件接到一起——终端聚焦信号、错误边界、零项目引导卡、
 * 统一浮层宿主、页面级快捷键原子切换与侧栏信号消费。整份文件渲染真实的 <App />，
 * 断言用原生匹配器（本仓库不引 jest-dom）。
 *
 * 「面内抛错只塌本面」用例的注入口（确认单 5.4）：被包的组件在渲染时抛错。平时是透明转发
 * （<actual.X /> 原样渲染，不影响其它用例）；只在对应的错误边界用例里 arm。
 * vi.mock 会被提升到文件顶部，所以开关必须经 vi.hoisted 提供。
 */
const bomb = vi.hoisted(() => ({
  sidebar: false,
  terminal: false,
  settings: false,
  statusDot: false,
  serverInstall: false,
  shortcutHost: false,
  hostKey: false,
  connectError: false,
  /**
   * 常驻挂载型组件（无内容时返回 null）的抛错条件：只在它的开合状态非空时才炸——状态复位后
   * 真组件返回 null、不该再炸，否则「关闭后降级面消失」永远测不到。用例里按各自的 store 字段设置。
   */
  hostKeyOpen: (): boolean => true,
  connectErrorOpen: (): boolean => true,
  shortcutHostOpen: (): boolean => true
}))

vi.mock('./components/ProjectSidebar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/ProjectSidebar')>()
  return {
    ...actual,
    ProjectSidebar: (): ReactElement => {
      if (bomb.sidebar) throw new Error('boom in sidebar')
      return <actual.ProjectSidebar />
    }
  }
})
vi.mock('./components/SshServerSidebar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/SshServerSidebar')>()
  return {
    ...actual,
    SshServerSidebar: (): ReactElement => {
      if (bomb.sidebar) throw new Error('boom in sidebar')
      return <actual.SshServerSidebar />
    }
  }
})
vi.mock('./components/TerminalPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/TerminalPanel')>()
  return {
    ...actual,
    TerminalPanel: (): ReactElement => {
      if (bomb.terminal) throw new Error('boom in terminal')
      return <actual.TerminalPanel />
    }
  }
})
vi.mock('./components/SettingsDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/SettingsDialog')>()
  return {
    ...actual,
    SettingsDialog: ({ onClose }: { onClose: () => void }): ReactElement => {
      if (bomb.settings) throw new Error('boom in settings')
      return <actual.SettingsDialog onClose={onClose} />
    }
  }
})
vi.mock('./components/ServerInstallDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/ServerInstallDialog')>()
  return {
    ...actual,
    ServerInstallDialog: ({ onClose }: { onClose: () => void }): ReactElement => {
      if (bomb.serverInstall) throw new Error('boom in server install')
      return <actual.ServerInstallDialog onClose={onClose} />
    }
  }
})
vi.mock('./components/ShortcutHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/ShortcutHost')>()
  return {
    ...actual,
    ShortcutHost: (): ReactElement => {
      if (bomb.shortcutHost && bomb.shortcutHostOpen()) throw new Error('boom in shortcut host')
      return <actual.ShortcutHost />
    }
  }
})
vi.mock('./components/HostKeyConfirmDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/HostKeyConfirmDialog')>()
  return {
    ...actual,
    HostKeyConfirmDialog: (): ReactElement => {
      if (bomb.hostKey && bomb.hostKeyOpen()) throw new Error('boom in host key')
      return <actual.HostKeyConfirmDialog />
    },
    ConnectErrorToast: (): ReactElement => {
      if (bomb.connectError && bomb.connectErrorOpen()) throw new Error('boom in connect error')
      return <actual.ConnectErrorToast />
    }
  }
})
// TabBar 的 tab 区边界（S5 已在组件内部包好）：只炸 id 为 boom 的任务的状态点——
// 该任务的项目在夹具里不存在，侧栏「最近」区块不会渲染它，抛错面就只剩 tab 区
vi.mock('./components/TaskStatusDot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/TaskStatusDot')>()
  return {
    ...actual,
    TaskStatusDot: ({ task }: { task: TaskRecord }): ReactElement => {
      if (bomb.statusDot && task.id === 'boom') throw new Error('boom in tab')
      return <actual.TaskStatusDot task={task} />
    }
  }
})

type StoreState = ReturnType<typeof useAppStore.getState>

/** 每个用例前复位本文件触达的字段（store 是模块级单例，setState 只做浅合并；照 tabbar-shell.test） */
const BASE: Partial<StoreState> = {
  projects: [],
  tasks: [],
  connections: [],
  connectionStates: {},
  selectedProjectId: null,
  openTaskIds: [],
  activeTaskId: null,
  activityMap: {},
  attention: {},
  answerPendings: [],
  inboxOpen: false,
  paletteOpen: false,
  shortcutSheetOpen: false,
  overlayDepth: 0,
  recentTaskIds: [],
  terminalFocusTick: 0,
  notifyFailedNotice: null,
  newTaskRequest: null,
  sidebarSearchFocusTick: 0,
  pageShortcutsEnabled: false,
  settingsOpen: false,
  settingsScope: 'local',
  reviewState: null,
  reviewActive: false,
  reviewHint: null,
  answerNotice: null,
  gitPanel: null,
  gitActive: false,
  sshConsoleCid: null,
  sshActive: false,
  sshSessionDead: false,
  sshOpenCids: [],
  sshDeadCids: [],
  sshBootVeiling: [],
  sshBootOkCids: [],
  pendingServerInstall: null,
  // 常驻挂载型浮层的开合状态：不复位的话上一例的待确认弹窗会进 Esc 栈，页面级键随之不分发
  pendingHostKeyConfirm: null,
  connectError: null,
  uiSettings: {}
}

/** 用例里被换成计数包装的 store 动作——结束后还原（BASE 只复位数据字段，不含动作） */
const restoreActions: Array<() => void> = []

beforeEach(() => {
  resetEscapeStackForTest()
  installCwbMock()
  useAppStore.setState(BASE)
})

afterEach(() => {
  cleanup()
  resetEscapeStackForTest()
  for (const t of terminalCache.values()) t.dispose()
  terminalCache.clear()
  for (const restore of restoreActions.splice(0)) restore()
  vi.restoreAllMocks()
  bomb.sidebar = false
  bomb.terminal = false
  bomb.settings = false
  bomb.statusDot = false
  bomb.serverInstall = false
  bomb.shortcutHost = false
  bomb.hostKey = false
  bomb.connectError = false
  bomb.hostKeyOpen = () => true
  bomb.connectErrorOpen = () => true
  bomb.shortcutHostOpen = () => true
})

/**
 * 挂真实的 <App /> 并等首轮加载落地（loadAll → loadSidebarPrefs）：
 * 持久化键的回写晚于按键到达会把折叠态冲掉，所以这里等它落完再交还给用例。
 */
async function mountApp(opts: Parameters<typeof installCwbMock>[0] = {}): Promise<CwbApiMock> {
  const api = installCwbMock(opts)
  render(<App />)
  await waitFor(() => expect(api.getAppSettings).toHaveBeenCalled())
  await act(async () => {})
  await act(async () => {})
  return api
}

/** 页面上的降级面（不含终端区变体）与终端区降级面——分开数，避免「恰一处」被另一种凑数 */
const fallbacks = (): NodeListOf<Element> => document.querySelectorAll('[data-testid="surface-boundary"]')
const terminalFallback = (): Element | null =>
  document.querySelector('[data-testid="surface-boundary-terminal"]')

/** 双态保挂载：rail 与展开态都常驻 DOM，以 display 判展开态可见性 */
const sidebarVisible = (): boolean => {
  const el = document.querySelector('.sidebar') as HTMLElement | null
  return el !== null && el.style.display !== 'none'
}
const newTaskDialog = (): HTMLElement | null =>
  screen.queryByRole('dialog', { name: '新建任务' })

/**
 * 没被点名的面都在。传 true 的那个面就是本例里崩的——它不该在（否则不是「只塌本面」）。
 * TabBar 壳与胶囊区、终端面板（或侧栏）逐项点名，避免「其余照常」被笼统的 not.toBeNull 凑数。
 */
function expectAlive(crashed: { sidebar?: boolean; terminal?: boolean } = {}): void {
  const sidebarThere =
    (document.querySelector('.sidebar') ?? document.querySelector('.sidebar-rail')) !== null
  expect(sidebarThere).toBe(crashed.sidebar !== true)
  expect(screen.getByTestId('tabbar')).toBeTruthy()
  expect(screen.getByTestId('attention-capsule')).toBeTruthy()
  expect(document.querySelector('.terminal-panel') !== null).toBe(crashed.terminal !== true)
}

// ── C：终端聚焦 ────────────────────────────────────────────────────────────

describe('终端聚焦：terminalFocusTick → focusActiveTerminal（C）', () => {
  const project = makeProject({ id: 'pg', name: 'TermProj', dir: 'D:\\pg' })
  const runner = makeTask({ id: 't1', projectId: 'pg', name: 'runner', status: 'running', cwd: 'D:\\pg' })

  /** 一台在前台的真实 xterm（挂载后才有实例）；返回它的 focus 间谍 */
  async function mountWithTerminal(): Promise<ReturnType<typeof vi.spyOn>> {
    useAppStore.setState({ projects: [project], tasks: [runner], openTaskIds: ['t1'], activeTaskId: 't1' })
    await mountApp({ projects: [project], tasks: [runner] })
    await waitFor(() => expect(terminalCache.get('t1')).toBeDefined())
    const term = terminalCache.get('t1')
    if (term === undefined) throw new Error('no xterm for t1')
    const focus = vi.spyOn(term, 'focus')
    focus.mockClear()
    return focus
  }

  it('tick 递增 → 活动终端的 focus() 恰被调一次', async () => {
    const focus = await mountWithTerminal()
    expect(useAppStore.getState().terminalFocusTick).toBe(0)
    act(() => useAppStore.getState().requestTerminalFocus())
    expect(useAppStore.getState().terminalFocusTick).toBe(1)
    expect(focus).toHaveBeenCalledTimes(1)
    act(() => useAppStore.getState().requestTerminalFocus())
    expect(focus).toHaveBeenCalledTimes(2)
  })

  it('通知落点走同一条链：已在前台的任务再点通知 → 不切 tab，但终端聚焦', async () => {
    const focus = await mountWithTerminal()
    act(() => useAppStore.getState().focusTaskFromNotice('t1'))
    // 没有发生前台切换：TerminalView 自己的聚焦 effect 没有参与，这一次 focus 只能来自 tick 的消费方
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    expect(useAppStore.getState().terminalFocusTick).toBe(1)
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('tab 条上的方向键切 tab：焦点留在 tab 条上，任务终端不抢焦（收口评审 V-5）', async () => {
    const second = makeTask({ id: 't2', projectId: 'pg', name: 'second', status: 'running', cwd: 'D:\\pg' })
    useAppStore.setState({ projects: [project], tasks: [runner, second], openTaskIds: ['t1', 't2'], activeTaskId: 't1' })
    await mountApp({ projects: [project], tasks: [runner, second] })
    await waitFor(() => expect(terminalCache.get('t2')).toBeDefined())
    const term2 = terminalCache.get('t2')
    if (term2 === undefined) throw new Error('no xterm for t2')
    const focus2 = vi.spyOn(term2, 'focus')
    focus2.mockClear()
    const tabAt = (index: number): HTMLElement => {
      const el = screen.getByTestId('tabbar').querySelector<HTMLElement>(`[data-seq-index="${index}"]`)
      if (el === null) throw new Error(`no tab #${index}`)
      return el
    }
    tabAt(0).focus()
    fireEvent.keyDown(tabAt(0), { key: 'ArrowRight' })
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    // 「激活即聚焦」在 50ms 之后——过了这个点，焦点仍在新的前台 tab 上，终端的 focus() 没被调
    await act(async () => {
      await new Promise((r) => setTimeout(r, 130))
    })
    expect(document.activeElement?.getAttribute('data-seq-index')).toBe('1')
    expect(focus2).not.toHaveBeenCalled()

    // 正向对照：指针按下即结束方向键导航——之后鼠标点别的 tab 切回来，终端照旧自动聚焦
    const term1 = terminalCache.get('t1')
    if (term1 === undefined) throw new Error('no xterm for t1')
    const focus1 = vi.spyOn(term1, 'focus')
    focus1.mockClear()
    fireEvent.pointerDown(document.body)
    act(() => useAppStore.getState().setActive('t1'))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 130))
    })
    expect(focus1).toHaveBeenCalledTimes(1)
  })

  it('Git 工作台在前台、焦点在页面本体时按 Ctrl+Tab → 环绕回首个任务，终端自动接住键盘（收口评审 V-2 的接续）', async () => {
    const second = makeTask({ id: 't2', projectId: 'pg', name: 'second', status: 'running', cwd: 'D:\\pg' })
    useAppStore.setState({
      projects: [project],
      tasks: [runner, second],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1',
      gitPanel: { projectId: 'pg' },
      gitActive: true
    })
    await mountApp({ projects: [project], tasks: [runner, second] })
    await waitFor(() => expect(terminalCache.get('t1')).toBeDefined())
    const term1 = terminalCache.get('t1')
    if (term1 === undefined) throw new Error('no xterm for t1')
    const focus1 = vi.spyOn(term1, 'focus')
    focus1.mockClear()
    // 序列 = t1, t2, Git；Git 在末位前台，任务终端被隐藏，焦点落在页面本体上
    expect(useAppStore.getState().gitActive).toBe(true)
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', ctrlKey: true })
    expect(useAppStore.getState().gitActive).toBe(false)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    // 切回任务后终端照旧自动聚焦——循环可以一直按下去，不会停在「没有焦点」的状态
    await act(async () => {
      await new Promise((r) => setTimeout(r, 130))
    })
    expect(focus1).toHaveBeenCalledTimes(1)
    // 再按一次 → t2（终端内的按键由 xterm 处理器拦截；这里页面本体上仍由页面级分发）
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', ctrlKey: true })
    expect(useAppStore.getState().activeTaskId).toBe('t2')

    // 鼠标路径同理：Git 在前台时点回原先那个任务的 tab，终端接住键盘（此前 activeTaskId 不变、不聚焦）
    act(() => useAppStore.setState({ activeTaskId: 't1', gitActive: true }))
    fireEvent.click(screen.getByTestId('tabbar').querySelector('[data-seq-index="0"]') as Element)
    expect(useAppStore.getState().gitActive).toBe(false)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 130))
    })
    expect(focus1).toHaveBeenCalledTimes(2)
  })
})

// ── D：错误边界 ────────────────────────────────────────────────────────────

describe('错误边界（5.4）：子面抛错只降级本面，其余照常', () => {
  it('侧栏抛错：只塌侧栏（占侧栏槽、给「重试」）；重试后恢复', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.sidebar = true
      await mountApp()
      const fallback = document.querySelector('.app > [data-testid="surface-boundary"]')
      expect(fallback).not.toBeNull()
      expect(fallback?.textContent).toContain('boom in sidebar')
      expect(fallback?.textContent).toContain('此面板出错')
      expect(fallbacks()).toHaveLength(1)
      expect(terminalFallback()).toBeNull()
      expectAlive({ sidebar: true })

      bomb.sidebar = false
      fireEvent.click(within(fallback as HTMLElement).getByTestId('boundary-retry'))
      expect(fallbacks()).toHaveLength(0)
      expect(document.querySelector('.sidebar')).not.toBeNull()
    } finally {
      silence.mockRestore()
    }
  })

  it('TabBar 的 tab 区抛错：只塌 tab 区（S5 的面内边界）；胶囊区仍可点开收件箱，侧栏与终端区不受影响', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.statusDot = true
      useAppStore.setState({
        tasks: [makeTask({ id: 'boom', projectId: 'ghost', name: 'boom', status: 'running' })],
        openTaskIds: ['boom'],
        activeTaskId: 'boom'
      })
      await mountApp()
      expect(fallbacks()).toHaveLength(1)
      const fallback = fallbacks()[0]
      expect(fallback?.textContent).toContain('boom in tab')
      expect(document.querySelector('.tabbar > [data-testid="surface-boundary"]')).not.toBeNull()
      expect(document.querySelectorAll('[role="tab"]').length).toBe(0)
      expectAlive()
      expect(terminalFallback()).toBeNull()

      fireEvent.click(screen.getByTestId('attention-capsule'))
      expect(useAppStore.getState().inboxOpen).toBe(true)
    } finally {
      silence.mockRestore()
    }
  })

  it('终端区抛错：降级为「界面出错 · 重新加载」（终端变体）；右缘按钮栈与其它面都在', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.terminal = true
      useAppStore.setState({ projects: [makeProject({ id: 'pg', name: 'GitProj', dir: 'D:\\pg' })] })
      await mountApp()
      expect(terminalFallback()).not.toBeNull()
      expect(terminalFallback()?.textContent).toContain('boom in terminal')
      expect(terminalFallback()?.textContent).toContain('界面出错')
      expect(within(terminalFallback() as HTMLElement).getByTestId('boundary-retry').textContent).toBe('重新加载')
      expect(document.querySelector('.main-workspace > [data-testid="surface-boundary-terminal"]')).not.toBeNull()
      expect(fallbacks()).toHaveLength(0)
      expectAlive({ terminal: true })
      // 主区边界只包终端面板：右缘竖条（SSH / Git 入口）留在边界外
      expect(screen.getByTestId('btn-ssh-rail')).toBeTruthy()
    } finally {
      silence.mockRestore()
    }
  })

  it('resetKey：切到另一个任务后终端区恢复（旧任务的错误不再压住新任务）', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const project = makeProject({ id: 'pg', name: 'GitProj', dir: 'D:\\pg' })
      const tasks = [
        makeTask({ id: 't1', projectId: 'pg', name: 'one', status: 'running', cwd: 'D:\\pg' }),
        makeTask({ id: 't2', projectId: 'pg', name: 'two', status: 'running', cwd: 'D:\\pg' })
      ]
      bomb.terminal = true
      useAppStore.setState({ projects: [project], tasks, openTaskIds: ['t1', 't2'], activeTaskId: 't1' })
      await mountApp({ projects: [project], tasks })
      expect(terminalFallback()).not.toBeNull()

      // 故障消失后切任务：resetKey（activeTaskId）变化 → 清错误态 → 终端面板回来
      bomb.terminal = false
      act(() => useAppStore.getState().setActive('t2'))
      expect(terminalFallback()).toBeNull()
      expect(document.querySelector('.terminal-panel')).not.toBeNull()
      expect(fallbacks()).toHaveLength(0)
    } finally {
      silence.mockRestore()
    }
  })

  it('浮层抛错（设置弹窗）：只塌这一个浮层；侧栏 / TabBar / 终端区照常；重试后弹窗回来', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.settings = true
      await mountApp()
      const header = document.querySelector('.sidebar-header') as HTMLElement
      fireEvent.click(within(header).getByRole('button', { name: '设置' }))
      expect(useAppStore.getState().settingsOpen).toBe(true)
      expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
      const fallback = document.querySelector('.shell-overlays > [data-testid="surface-boundary"]')
      expect(fallback).not.toBeNull()
      expect(fallback?.textContent).toContain('boom in settings')
      expect(fallbacks()).toHaveLength(1)
      expect(terminalFallback()).toBeNull()
      expectAlive()

      bomb.settings = false
      fireEvent.click(within(fallback as HTMLElement).getByTestId('boundary-retry'))
      expect(fallbacks()).toHaveLength(0)
      expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy()
    } finally {
      silence.mockRestore()
    }
  })

  it('SSH 视图下侧栏抛错同样只塌侧栏；切回开发视图即恢复（不必点重试）', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.sidebar = true
      useAppStore.setState({ sshActive: true })
      await mountApp()
      expect(fallbacks()).toHaveLength(1)
      expect(fallbacks()[0]?.textContent).toContain('boom in sidebar')
      expectAlive({ sidebar: true })

      bomb.sidebar = false
      act(() => useAppStore.setState({ sshActive: false }))
      expect(fallbacks()).toHaveLength(0)
      expect(document.querySelector('.sidebar')).not.toBeNull()
    } finally {
      silence.mockRestore()
    }
  })
})

// ── 浮层边界的「关闭」：崩了之后开合状态能复位 ────────────────────────────

describe('浮层边界的「关闭」（dismiss）：崩了之后开合状态能复位', () => {
  const overlayFallback = (): HTMLElement | null =>
    document.querySelector('.shell-overlays > [data-testid="surface-boundary"]')
  const silenceConsole = (): { mockRestore: () => void } =>
    vi.spyOn(console, 'error').mockImplementation(() => {})

  /** 降级面上「关闭」与「重试」两个入口都在，点「关闭」 */
  function dismiss(fallback: HTMLElement): void {
    const dismissButton = within(fallback).getByTestId('boundary-dismiss')
    expect(dismissButton.textContent).toBe('关闭')
    expect(within(fallback).getByTestId('boundary-retry')).toBeTruthy()
    fireEvent.click(dismissButton)
  }

  it('设置弹窗的子组件抛错 → 降级面有「关闭」→ 点击后 settingsOpen 为 false、降级面消失，作用域一并还原', async () => {
    const silence = silenceConsole()
    try {
      bomb.settings = true
      await mountApp()
      // 从引导卡进设置（作用域被切到「＋新建」伪作用域）——「关闭」走的应是同一个 closeSettings
      fireEvent.click(screen.getByRole('button', { name: '连接远程服务器' }))
      expect(useAppStore.getState().settingsOpen).toBe(true)
      const fallback = overlayFallback()
      expect(fallback).not.toBeNull()
      expect(fallback?.textContent).toContain('boom in settings')

      dismiss(fallback as HTMLElement)
      expect(useAppStore.getState().settingsOpen).toBe(false)
      expect(useAppStore.getState().settingsScope).toBe('local')
      expect(overlayFallback()).toBeNull()
      expect(fallbacks()).toHaveLength(0)
      expectAlive()
    } finally {
      silence.mockRestore()
    }
  })

  it('server 安装确认弹窗抛错 → 关闭：pendingServerInstall 复位', async () => {
    const silence = silenceConsole()
    try {
      bomb.serverInstall = true
      useAppStore.setState({ pendingServerInstall: { connectionId: 'c1' } })
      await mountApp()
      const fallback = overlayFallback()
      expect(fallback?.textContent).toContain('boom in server install')
      dismiss(fallback as HTMLElement)
      expect(useAppStore.getState().pendingServerInstall).toBeNull()
      expect(overlayFallback()).toBeNull()
    } finally {
      silence.mockRestore()
    }
  })

  it('快捷键宿主自身抛错（命令面板开着）→ 关闭复位开合状态、宿主恢复，Ctrl+K 重新可用', async () => {
    const silence = silenceConsole()
    try {
      bomb.shortcutHost = true
      // 真宿主在面板与一览都关着时什么都不渲染、不会抛错——替身照此
      bomb.shortcutHostOpen = () => {
        const s = useAppStore.getState()
        return s.paletteOpen || s.shortcutSheetOpen
      }
      useAppStore.setState({ paletteOpen: true })
      await mountApp()
      const fallback = overlayFallback()
      expect(fallback?.textContent).toContain('boom in shortcut host')
      expect(screen.queryByTestId('command-palette')).toBeNull() // 宿主没渲染出来

      dismiss(fallback as HTMLElement)
      expect(useAppStore.getState().paletteOpen).toBe(false)
      expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
      // 开合状态变了（resetKey）→ 错误态清掉 → 宿主回来
      expect(overlayFallback()).toBeNull()

      // 故障消失后再按 Ctrl+K：宿主已恢复分发，面板照常打开
      bomb.shortcutHost = false
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(screen.getByTestId('command-palette')).toBeTruthy()
    } finally {
      silence.mockRestore()
    }
  })

  it('常驻挂载的连接失败提示抛错 → 关闭：connectError 复位，降级面随 resetKey 消失', async () => {
    const silence = silenceConsole()
    try {
      bomb.connectError = true
      bomb.connectErrorOpen = () => useAppStore.getState().connectError !== null
      useAppStore.setState({ connectError: { connectionId: 'c1', message: 'boom' } })
      await mountApp()
      const fallback = overlayFallback()
      expect(fallback?.textContent).toContain('boom in connect error')
      dismiss(fallback as HTMLElement)
      expect(useAppStore.getState().connectError).toBeNull()
      expect(overlayFallback()).toBeNull()
    } finally {
      silence.mockRestore()
    }
  })

  it('TOFU 首连确认弹窗抛错 → 关闭：pendingHostKeyConfirm 复位', async () => {
    const silence = silenceConsole()
    try {
      bomb.hostKey = true
      bomb.hostKeyOpen = () => useAppStore.getState().pendingHostKeyConfirm !== null
      useAppStore.setState({
        pendingHostKeyConfirm: { connectionId: 'c1', fingerprint: 'SHA256:AAAA' }
      })
      await mountApp()
      const fallback = overlayFallback()
      expect(fallback?.textContent).toContain('boom in host key')
      dismiss(fallback as HTMLElement)
      expect(useAppStore.getState().pendingHostKeyConfirm).toBeNull()
      expect(overlayFallback()).toBeNull()
    } finally {
      silence.mockRestore()
    }
  })

  it('侧栏与主区的降级面不带「关闭」（它们不是开合状态，关掉就没有入口了），「重试」仍在', async () => {
    const silence = silenceConsole()
    try {
      bomb.sidebar = true
      await mountApp()
      const sidebarFallback = document.querySelector('.app > [data-testid="surface-boundary"]')
      expect(sidebarFallback?.querySelector('[data-testid="boundary-dismiss"]')).toBeNull()
      expect(sidebarFallback?.querySelector('[data-testid="boundary-retry"]')).not.toBeNull()
      cleanup()

      bomb.sidebar = false
      bomb.terminal = true
      await mountApp()
      expect(terminalFallback()?.querySelector('[data-testid="boundary-dismiss"]')).toBeNull()
      expect(terminalFallback()?.querySelector('[data-testid="boundary-retry"]')).not.toBeNull()
    } finally {
      silence.mockRestore()
    }
  })
})

// ── E：零项目引导卡 ────────────────────────────────────────────────────────

describe('零项目引导卡（6.7）', () => {
  const openDirButton = (): HTMLElement => screen.getByRole('button', { name: '打开本机目录' })
  const connectButton = (): HTMLElement => screen.getByRole('button', { name: '连接远程服务器' })

  it('零项目且无 tab：标题 / 说明 / 两个动作都在；替代原先那行灰字；TerminalPanel 的空态不叠加', async () => {
    await mountApp()
    const guide = screen.getByTestId('empty-guide')
    expect(guide.querySelector('.empty-guide-title')?.textContent).toBe('还没有任务')
    expect(guide.querySelector('.empty-guide-hint')?.textContent).toBe(
      '打开一个本机目录，或连接远程服务器开始'
    )
    expect(within(guide).getByRole('button', { name: '打开本机目录' })).toBeTruthy()
    expect(within(guide).getByRole('button', { name: '连接远程服务器' })).toBeTruthy()
    expect(document.querySelector('.empty-hint')).toBeNull()
    expect(document.querySelector('.terminal-empty')).toBeNull()
  })

  it('「打开本机目录」走既有的选目录加项目流程：pickDirectory → addProject → 选中新项目，引导卡随之消失', async () => {
    const api = await mountApp()
    vi.mocked(api.pickDirectory).mockResolvedValue('D:\\newproj')
    await act(async () => {
      fireEvent.click(openDirButton())
    })
    await waitFor(() => expect(api.addProject).toHaveBeenCalledWith('D:\\newproj'))
    const s = useAppStore.getState()
    expect(s.projects.some((p) => p.dir === 'D:\\newproj' && p.id === s.selectedProjectId)).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('empty-guide')).toBeNull())
  })

  it('「连接远程服务器」→ 本机作用域的「连接与自检」，可从页面内新增连接', async () => {
    await mountApp()
    fireEvent.click(connectButton())
    const s = useAppStore.getState()
    expect(s.settingsOpen).toBe(true)
    expect(s.settingsOpenSection).toBe('connections')
    // v2.4.1：连接与自检只在本机作用域，不再有「＋新建」伪作用域
    expect(s.settingsScope).toBe('local')
    const dialog = screen.getByRole('dialog', { name: '设置' })
    expect(within(dialog).getByRole('button', { name: '连接与自检' }).getAttribute('aria-current')).toBe(
      'true'
    )
    expect(within(dialog).queryByRole('form', { name: '远程连接' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '新增连接' }))
    expect(within(dialog).getByRole('form', { name: '远程连接' })).toBeTruthy()
  })

  it('设置关闭后仍在本机作用域：之后从 ⚙ 打开回到通用分类', async () => {
    await mountApp()
    fireEvent.click(connectButton())
    expect(useAppStore.getState().settingsScope).toBe('local')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull())
    expect(useAppStore.getState().settingsScope).toBe('local')

    const header = document.querySelector('.sidebar-header') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '设置' }))
    const dialog = screen.getByRole('dialog', { name: '设置' })
    expect(within(dialog).getByRole('button', { name: '通用' }).getAttribute('aria-current')).toBe('true')
    expect(within(dialog).queryByRole('form', { name: '远程连接' })).toBeNull()
  })

  it('不显示的三种情形：有项目 / 零项目但有打开的 tab / SSH 视图在前台（回到开发视图即出现）', async () => {
    await mountApp({ projects: [makeProject({ id: 'pg', name: 'GitProj', dir: 'D:\\pg' })] })
    await waitFor(() => expect(useAppStore.getState().projects).toHaveLength(1))
    expect(screen.queryByTestId('empty-guide')).toBeNull()
    cleanup()

    useAppStore.setState({
      projects: [],
      tasks: [makeTask({ id: 'boom', projectId: 'ghost', name: 'boom' })],
      openTaskIds: ['boom'],
      activeTaskId: 'boom'
    })
    await mountApp()
    expect(screen.queryByTestId('empty-guide')).toBeNull()
    cleanup()

    useAppStore.setState({ tasks: [], openTaskIds: [], activeTaskId: null, sshActive: true })
    await mountApp()
    expect(screen.queryByTestId('empty-guide')).toBeNull()
    act(() => useAppStore.setState({ sshActive: false }))
    expect(screen.getByTestId('empty-guide')).toBeTruthy()
  })

  it('首轮加载落定前不显示：挂载那一刻 store 还是空的，有项目的用户不该看到卡片闪一下', async () => {
    const api = installCwbMock()
    let release: (list: ProjectRecord[]) => void = () => {}
    vi.mocked(api.listProjects).mockReturnValue(
      new Promise<ProjectRecord[]>((resolve) => {
        release = resolve
      })
    )
    render(<App />)
    await act(async () => {})
    expect(api.listProjects).toHaveBeenCalled()
    expect(screen.queryByTestId('empty-guide')).toBeNull()

    await act(async () => {
      release([])
    })
    await waitFor(() => expect(screen.getByTestId('empty-guide')).toBeTruthy())
  })
})

// ── F：统一浮层宿主 ────────────────────────────────────────────────────────

describe('统一浮层宿主 ToastHost（5.5）', () => {
  const project = makeProject({ id: 'pg', name: 'GitProj', dir: 'D:\\pg' })
  const reviewHint: ReviewHintEvent = { projectId: 'pg', cwd: 'D:\\pg', files: 3, add: 10, del: 2 }
  const answerNotice: AnswerResolvedEvent = { taskId: 't1', by: 'phone', action: 'answered' }

  /** 宿主里各提示的先后（DOM 序 = 视觉自上而下） */
  const stacked = (): string[] =>
    Array.from(screen.getByTestId('toast-host').children).map(
      (el) => el.getAttribute('data-testid') ?? ''
    )

  it('三个提示同时存在时都渲染、同在一个宿主容器里（宿主不带 role，每条提示自己是 live region），各只有一份；通知失败提示关闭后消失', async () => {
    useAppStore.setState({
      projects: [project],
      reviewHint,
      answerNotice,
      notifyFailedNotice: { taskId: null, at: 1 }
    })
    await mountApp({ projects: [project] })
    const host = screen.getByTestId('toast-host')
    // 宿主是普通容器（不带 role）：嵌套的 live region 会让读屏重复播报——每条提示自己的 role="status" 生效
    expect(host.getAttribute('role')).toBeNull()
    const review = screen.getByTestId('review-hint-toast')
    const answer = screen.getByTestId('answer-notice-toast')
    const failed = screen.getByTestId('notify-failed-toast')
    expect(host.contains(review)).toBe(true)
    expect(host.contains(answer)).toBe(true)
    expect(host.contains(failed)).toBe(true)
    for (const toast of [review, answer, failed]) {
      expect(toast.getAttribute('role')).toBe('status')
      expect(toast.closest('[role="status"]')).toBe(toast) // 自己就是最内层的 live region，外面没有再套一层
    }
    // App 不再单独挂这两个提示：每个提示只有一份
    expect(document.querySelectorAll('[data-testid="review-hint-toast"]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-testid="answer-notice-toast"]')).toHaveLength(1)

    expect(failed.textContent).toContain('系统通知发送失败，已改用应用内提示')
    fireEvent.click(within(failed).getByRole('button', { name: '关闭' }))
    expect(useAppStore.getState().notifyFailedNotice).toBeNull()
    expect(screen.queryByTestId('notify-failed-toast')).toBeNull()
    expect(screen.getByTestId('review-hint-toast')).toBeTruthy()
  })

  it('notifyFailedNotice 为 null 时不渲染通知失败提示；一条提示都没有时宿主照样在（live region 先于内容存在）', async () => {
    await mountApp()
    expect(screen.getByTestId('toast-host').children.length).toBe(0)
    expect(screen.queryByTestId('notify-failed-toast')).toBeNull()
    act(() => useAppStore.setState({ notifyFailedNotice: { taskId: 't1', at: 5 } }))
    expect(screen.getByTestId('notify-failed-toast')).toBeTruthy()
  })

  it('后到在上：先到通知失败、再到审查提示 → 审查提示在上方；之后到的手机答复提示排最上', async () => {
    useAppStore.setState({ projects: [project], notifyFailedNotice: { taskId: null, at: 1 } })
    await mountApp({ projects: [project] })
    expect(stacked()).toEqual(['notify-failed-toast'])
    act(() => useAppStore.setState({ reviewHint }))
    expect(stacked()).toEqual(['review-hint-toast', 'notify-failed-toast'])
    act(() => useAppStore.setState({ answerNotice }))
    expect(stacked()).toEqual([
      'answer-notice-toast',
      'review-hint-toast',
      'notify-failed-toast'
    ])
  })

  it('后到在上（反序）：先有审查提示、后到通知失败 → 通知失败提示在上方', async () => {
    useAppStore.setState({ projects: [project], reviewHint })
    await mountApp({ projects: [project] })
    act(() => useAppStore.setState({ notifyFailedNotice: { taskId: null, at: 2 } }))
    expect(stacked()).toEqual(['notify-failed-toast', 'review-hint-toast'])
  })
})

// ── B：侧栏消费 store 的请求信号 ───────────────────────────────────────────

describe('侧栏消费 store 请求信号（B；A-9 的消费侧验证）', () => {
  const alpha = makeProject({ id: 'pa', name: 'Alpha', dir: 'D:\\alpha' })
  const beta = makeProject({ id: 'pb', name: 'Beta', dir: 'D:\\beta' })
  const runner = makeTask({ id: 'tr', projectId: 'pa', name: 'runner', status: 'running' })
  const projects = [alpha, beta]
  const tasks = [runner]
  const searchBox = (): HTMLElement => screen.getByPlaceholderText('搜索任务/项目…')

  it('requestNewTask(projectId) → 新建任务对话框出现（不经任何按键）', async () => {
    await mountApp({ projects, tasks })
    expect(newTaskDialog()).toBeNull()
    act(() => useAppStore.getState().requestNewTask('pa'))
    expect(newTaskDialog()).not.toBeNull()
    expect(screen.getByText('在 “Alpha” 新建任务')).toBeTruthy()
  })

  it('与原局部 Ctrl+N 同一动作：选中该项目 + 展开侧栏 + 开对话框', async () => {
    await mountApp({ projects, tasks, appSettings: { sidebarCollapsedPersist: true } })
    expect(sidebarVisible()).toBe(false)
    act(() => useAppStore.getState().requestNewTask('pb'))
    expect(useAppStore.getState().selectedProjectId).toBe('pb')
    expect(sidebarVisible()).toBe(true)
    expect(screen.getByText('在 “Beta” 新建任务')).toBeTruthy()
  })

  it('请求里的项目不存在、或没有项目（null）时不动作', async () => {
    await mountApp({ projects, tasks })
    act(() => useAppStore.getState().requestNewTask('ghost'))
    act(() => useAppStore.getState().requestNewTask(null))
    expect(newTaskDialog()).toBeNull()
  })

  it('挂载时已有的请求不重放：SSH 视图期间发出的请求留在 store 里，回到开发视图不弹对话框；之后的请求照常', async () => {
    useAppStore.setState({ sshActive: true })
    await mountApp({ projects, tasks })
    // SSH 视图下开发侧栏是卸载的：这个请求此刻没有消费者
    act(() => useAppStore.getState().requestNewTask('pa'))
    expect(newTaskDialog()).toBeNull()
    act(() => useAppStore.setState({ sshActive: false }))
    expect(newTaskDialog()).toBeNull()
    act(() => useAppStore.getState().requestNewTask('pa'))
    expect(newTaskDialog()).not.toBeNull()
  })

  it('requestSidebarSearchFocus() → 侧栏搜索框获得焦点', async () => {
    await mountApp({ projects, tasks })
    expect(document.activeElement).not.toBe(searchBox())
    act(() => useAppStore.getState().requestSidebarSearchFocus())
    expect(document.activeElement).toBe(searchBox())
  })

  it('折叠态下的聚焦请求：先展开侧栏，展开后再聚焦搜索框（原 Ctrl+F 的两拍）', async () => {
    await mountApp({ projects, tasks, appSettings: { sidebarCollapsedPersist: true } })
    expect(sidebarVisible()).toBe(false)
    act(() => useAppStore.getState().requestSidebarSearchFocus())
    expect(sidebarVisible()).toBe(true)
    expect(document.activeElement).toBe(searchBox())
  })

  it('SSH 视图：聚焦请求由 SSH 服务器侧栏消费（过滤框获得焦点、侧栏展开）', async () => {
    useAppStore.setState({ sshActive: true })
    await mountApp({ projects, tasks, appSettings: { sidebarCollapsedPersist: true } })
    const filter = screen.getByPlaceholderText('搜索服务器…')
    act(() => useAppStore.getState().requestSidebarSearchFocus())
    expect(sidebarVisible()).toBe(true)
    expect(document.activeElement).toBe(filter)
  })
})

// ── A：页面级快捷键原子切换 ───────────────────────────────────────────────

type ActionKey = {
  [K in keyof StoreState]: StoreState[K] extends (...args: never[]) => unknown ? K : never
}[keyof StoreState]

/**
 * 把 store 动作换成计数包装（内部仍调原动作）——同一次按键分发了两次这里会看到 2。
 * 注册表经 getState() 取动作、侧栏经 hook 取动作，所以要在挂载之前换。
 * 用例结束后还原（BASE 只复位数据字段，不含动作）。
 */
function countAction<K extends ActionKey>(name: K) {
  const real = useAppStore.getState()[name]
  const spy = vi.fn(real)
  act(() => useAppStore.setState({ [name]: spy } as unknown as Partial<StoreState>))
  restoreActions.push(() => {
    useAppStore.setState({ [name]: real } as unknown as Partial<StoreState>)
  })
  return spy
}

describe('页面级快捷键：注册表是唯一执行者（A 原子切换）', () => {
  const git = makeProject({ id: 'pg', name: 'GitProj', dir: 'D:\\pg', isGit: true })
  const runner = makeTask({ id: 'tr', projectId: 'pg', name: 'runner', status: 'running', cwd: 'D:\\pg' })
  const conn = makeConnection({ id: 'c1', name: 'VM-Dev' })

  /** 页面上按键（焦点不在任何输入控件里）：事件目标落在 window 上，与既有测试的按法一致 */
  const press = (init: KeyboardEventInit): void => {
    fireEvent.keyDown(window, init)
  }
  const CTRL_SHIFT_D = { key: 'D', ctrlKey: true, shiftKey: true }
  const CTRL_SHIFT_S = { key: 'S', ctrlKey: true, shiftKey: true }
  const CTRL_N = { key: 'n', ctrlKey: true }
  const CTRL_F = { key: 'f', ctrlKey: true }
  const CTRL_B = { key: 'b', ctrlKey: true }

  it('App 挂载即把页面级快捷键总开关置真（注册表的五个既有条目由此生效）', async () => {
    expect(useAppStore.getState().pageShortcutsEnabled).toBe(false)
    await mountApp()
    expect(useAppStore.getState().pageShortcutsEnabled).toBe(true)
  })

  it('旧 effect 已删：三个文件里不再有 window 级 keydown 监听（留着就是同一次按键触发两次）', () => {
    for (const rel of ['App.tsx', 'components/ProjectSidebar.tsx', 'components/SshServerSidebar.tsx']) {
      const src = readFileSync(join(here, rel), 'utf8')
      expect(src, rel).not.toMatch(/addEventListener\(\s*['"]keydown['"]/)
    }
  })

  it('Ctrl+Shift+D：开 Git 工作台 → 在前台时再按回到任务终端 → 开着未活跃时再按激活；每次按键只推进一步', async () => {
    const openGitPanel = countAction('openGitPanel')
    const activateGit = countAction('activateGit')
    const setActive = countAction('setActive')
    useAppStore.setState({ projects: [git], tasks: [runner], openTaskIds: ['tr'], activeTaskId: 'tr' })
    await mountApp({ projects: [git], tasks: [runner] })
    expect(useAppStore.getState().gitPanel).toBeNull()

    // ① 未开 → 打开（目标：选中项目），并在前台
    press(CTRL_SHIFT_D)
    expect(useAppStore.getState().gitPanel?.projectId).toBe('pg')
    expect(useAppStore.getState().gitActive).toBe(true)
    expect(openGitPanel).toHaveBeenCalledTimes(1)
    expect(openGitPanel).toHaveBeenCalledWith('pg')

    // ② 在前台 → 回任务终端（面板留存为虚拟 tab）
    press(CTRL_SHIFT_D)
    expect(useAppStore.getState().gitActive).toBe(false)
    expect(useAppStore.getState().activeTaskId).toBe('tr')
    expect(useAppStore.getState().gitPanel?.projectId).toBe('pg')
    expect(setActive).toHaveBeenCalledTimes(1)

    // ③ 开着未活跃 → 激活（不重开）
    press(CTRL_SHIFT_D)
    expect(useAppStore.getState().gitActive).toBe(true)
    expect(activateGit).toHaveBeenCalledTimes(1)
    expect(openGitPanel).toHaveBeenCalledTimes(1)

    // ④ 再回终端
    press(CTRL_SHIFT_D)
    expect(useAppStore.getState().gitActive).toBe(false)
    expect(setActive).toHaveBeenCalledTimes(2)
  })

  it('Ctrl+N：打开新建任务对话框（当前选中项目）；选中项目与请求各恰一次', async () => {
    const requestNewTask = countAction('requestNewTask')
    const selectProject = countAction('selectProject')
    await mountApp({ projects: [git], tasks: [runner] })
    press(CTRL_N)
    expect(requestNewTask).toHaveBeenCalledTimes(1)
    expect(requestNewTask).toHaveBeenCalledWith('pg')
    expect(selectProject).toHaveBeenCalledTimes(1)
    expect(newTaskDialog()).not.toBeNull()
    expect(screen.getByText('在 “GitProj” 新建任务')).toBeTruthy()
  })

  it('Ctrl+F：聚焦侧栏搜索框；聚焦请求恰一次', async () => {
    const requestSidebarSearchFocus = countAction('requestSidebarSearchFocus')
    await mountApp({ projects: [git], tasks: [runner] })
    expect(document.activeElement).not.toBe(screen.getByPlaceholderText('搜索任务/项目…'))
    press(CTRL_F)
    expect(requestSidebarSearchFocus).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByPlaceholderText('搜索任务/项目…'))
  })

  it('Ctrl+B：折叠 / 展开侧栏；每次按键只切一次', async () => {
    const setSidebarCollapsed = countAction('setSidebarCollapsed')
    await mountApp({ projects: [git], tasks: [runner] })
    expect(sidebarVisible()).toBe(true)
    press(CTRL_B)
    expect(sidebarVisible()).toBe(false)
    expect(setSidebarCollapsed).toHaveBeenCalledTimes(1)
    press(CTRL_B)
    expect(sidebarVisible()).toBe(true)
    expect(setSidebarCollapsed).toHaveBeenCalledTimes(2)
  })

  it('Ctrl+Shift+S：进 SSH 视图（首个已连接）→ 在前台时再按回到任务终端（台留存、不重开）', async () => {
    useAppStore.setState({
      projects: [git],
      tasks: [runner],
      openTaskIds: ['tr'],
      activeTaskId: 'tr',
      connections: [conn],
      connectionStates: { c1: { state: 'connected' } }
    })
    const api = await mountApp({ projects: [git], tasks: [runner], connections: [conn] })
    act(() => useAppStore.setState({ connectionStates: { c1: { state: 'connected' } } }))

    press(CTRL_SHIFT_S)
    await waitFor(() => expect(useAppStore.getState().sshActive).toBe(true))
    expect(api.openSshShell).toHaveBeenCalledTimes(1)
    expect(api.openSshShell).toHaveBeenCalledWith('c1')
    expect(screen.getByTestId('ssh-srv-new')).toBeTruthy() // 左侧已换成 SSH 服务器列表

    press(CTRL_SHIFT_S)
    await waitFor(() => expect(useAppStore.getState().sshActive).toBe(false))
    expect(useAppStore.getState().activeTaskId).toBe('tr')
    expect(useAppStore.getState().sshConsoleCid).toBe('c1')
    expect(api.openSshShell).toHaveBeenCalledTimes(1)
  })

  it('SSH 视图下 Ctrl+B / Ctrl+F 由 SSH 服务器侧栏消费：折叠，再展开并聚焦过滤框', async () => {
    useAppStore.setState({ connections: [conn], sshActive: true })
    await mountApp({ connections: [conn] })
    expect(sidebarVisible()).toBe(true)
    press(CTRL_B)
    expect(sidebarVisible()).toBe(false)
    press(CTRL_F)
    expect(sidebarVisible()).toBe(true)
    expect(document.activeElement).toBe(screen.getByPlaceholderText('搜索服务器…'))
  })

  it('负例：焦点在输入框内时 Ctrl+N 不触发（输入控件里的按键原样放行）', async () => {
    const requestNewTask = countAction('requestNewTask')
    const selectProject = countAction('selectProject')
    await mountApp({ projects: [git], tasks: [runner] })
    const input = screen.getByPlaceholderText('搜索任务/项目…')
    input.focus()
    fireEvent.keyDown(input, CTRL_N)
    expect(requestNewTask).not.toHaveBeenCalled()
    expect(selectProject).not.toHaveBeenCalled()
    expect(newTaskDialog()).toBeNull()
  })

  it('负例：有浮层打开时页面级键不分发——设置弹窗开着时按 Ctrl+N / Ctrl+B 都不动作', async () => {
    const requestNewTask = countAction('requestNewTask')
    const setSidebarCollapsed = countAction('setSidebarCollapsed')
    await mountApp({ projects: [git], tasks: [runner] })
    const header = document.querySelector('.sidebar-header') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '设置' }))
    await waitFor(() => expect(useAppStore.getState().overlayDepth).toBe(1))

    press(CTRL_N)
    press(CTRL_B)
    expect(requestNewTask).not.toHaveBeenCalled()
    expect(setSidebarCollapsed).not.toHaveBeenCalled()
    expect(newTaskDialog()).toBeNull()
  })

  it('双层 Esc：审查前台 + 命令面板 → 第一次 Esc 只关面板，第二次才关审查', async () => {
    useAppStore.setState({ projects: [git], tasks: [runner], openTaskIds: ['tr'], activeTaskId: 'tr' })
    const api = await mountApp({ projects: [git], tasks: [runner] })
    vi.mocked(api.listDiff).mockResolvedValue({
      base: 'HEAD',
      files: [{ path: 'src/a.ts', status: 'M', add: 3, del: 1 }]
    })
    await act(async () => {
      await useAppStore.getState().openReview('pg')
    })
    await waitFor(() => expect(screen.getByTestId('diff-review')).toBeTruthy())
    expect(useAppStore.getState().reviewActive).toBe(true)

    press({ key: 'k', ctrlKey: true })
    await screen.findByTestId('command-palette')
    expect(useAppStore.getState().overlayDepth).toBe(1)

    // 第一次 Esc：只关最上层（命令面板）；DiffReview 的 window 级监听在栈非空时让位
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull())
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(useAppStore.getState().reviewActive).toBe(true)
    expect(screen.getByTestId('diff-review')).toBeTruthy()

    // 第二次 Esc：栈已空，审查才关
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(useAppStore.getState().reviewActive).toBe(false))
    expect(screen.queryByTestId('diff-review')).toBeNull()
  })
})

// ── shell.css 红线（jsdom 不加载 CSS：fs 直读源文本）────────────────────────
// 读取放在用例内调用——样式文件缺位时只有这几条红，不影响上面 DOM 用例的红绿判定。

const here = dirname(fileURLToPath(import.meta.url))

/** 读样式表并剥掉注释（注释里的说明、示例值都不算规则本体） */
function readCss(rel: string): string {
  return readFileSync(join(here, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * 选择器命中的全部规则体，按出现顺序拼接（层叠：后面的覆盖前面的，断言看的是并集）。
 * 选择器列表按逗号拆分后精确比对——`.shell-overlays {` 与 `.shell-overlays > .x {` 是两条规则。
 */
function ruleBodies(css: string, selector: string): string {
  const out: string[] = []
  let i = 0
  while (i < css.length) {
    const open = css.indexOf('{', i)
    if (open < 0) break
    const selectors = css.slice(i, open).split(',').map((s) => s.trim())
    let depth = 0
    let end = -1
    for (let j = open; j < css.length; j++) {
      if (css[j] === '{') depth++
      else if (css[j] === '}') {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end < 0) break
    if (selectors.includes(selector)) out.push(css.slice(open + 1, end))
    i = end + 1
  }
  return out.join(';')
}

/** 块里某属性的值（前面的边界排除 min-width / max-width 这类同后缀属性） */
function prop(body: string, name: string): string | null {
  return new RegExp(`(?:^|[;\\s{])${name}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim() ?? null
}

describe('shell.css 红线（fs 直读）', () => {
  const shellCss = (): string => readCss('styles/shell.css')

  it('浮层槽容器不生成盒子，且不带定位 / pointer-events / z-index：浮层的布局、层叠与可点性同直接挂在 .app 下一致', () => {
    const body = ruleBodies(shellCss(), '.shell-overlays')
    expect(prop(body, 'display')).toBe('contents')
    expect(prop(body, 'position')).toBeNull()
    expect(prop(body, 'pointer-events')).toBeNull()
    expect(prop(body, 'z-index')).toBeNull()
  })

  it('浮层边界的降级面固定在屏幕中央，层级高于对话框遮罩（300）', () => {
    const body = ruleBodies(shellCss(), '.shell-overlays > .boundary-fallback')
    expect(prop(body, 'position')).toBe('fixed')
    const z = prop(body, 'z-index')
    expect(z).not.toBeNull()
    expect(Number(z)).toBeGreaterThan(300)
  })

  it('侧栏边界的降级面宽度同展开态侧栏（styles.css 的 .sidebar）：主区不跳版', () => {
    const body = ruleBodies(shellCss(), '.app > .boundary-fallback')
    const sidebar = ruleBodies(readCss('styles.css'), '.sidebar')
    expect(prop(body, 'width')).not.toBeNull()
    expect(prop(body, 'width')).toBe(prop(sidebar, 'width'))
  })

  it('主区边界的降级面顶替终端面板占满主区剩余宽度（flex: 1）', () => {
    const body = ruleBodies(shellCss(), '.main-workspace > .boundary-fallback')
    expect(prop(body, 'flex')).toBe('1')
  })

  it('引导卡：外层铺满主区但不接鼠标事件、排在终端面板之上；卡片本身可点', () => {
    const outer = ruleBodies(shellCss(), '.empty-guide')
    expect(prop(outer, 'position')).toBe('absolute')
    expect(prop(outer, 'pointer-events')).toBe('none')
    const z = prop(outer, 'z-index')
    expect(z).not.toBeNull()
    expect(Number(z)).toBeGreaterThanOrEqual(1)
    expect(prop(ruleBodies(shellCss(), '.empty-guide-card'), 'pointer-events')).toBe('auto')
  })

  it('引导卡的文字字号 ≥ 12px（6.3：新增组件的字号下限）', () => {
    for (const selector of ['.empty-guide-card', '.empty-guide-title']) {
      const size = prop(ruleBodies(shellCss(), selector), 'font-size')
      expect(size, selector).not.toBeNull()
      expect(parseFloat(size ?? '0'), selector).toBeGreaterThanOrEqual(12)
    }
  })

  it('浮层宿主：固定在右下角、纵向堆叠、容器自身不接鼠标事件（子提示接回来）', () => {
    const host = ruleBodies(shellCss(), '.toast-host')
    expect(prop(host, 'position')).toBe('fixed')
    expect(prop(host, 'bottom')).not.toBeNull()
    expect(prop(host, 'right')).not.toBeNull()
    expect(prop(host, 'flex-direction')).toBe('column')
    expect(prop(host, 'pointer-events')).toBe('none')
    expect(prop(ruleBodies(shellCss(), '.toast-host > *'), 'pointer-events')).toBe('auto')
  })

  it('宿主内的既有提示被覆盖为静态定位（styles.css 里它仍是 fixed：右下角的定位改由宿主负责）', () => {
    expect(prop(ruleBodies(shellCss(), '.toast-host .review-hint-toast'), 'position')).toBe('static')
    expect(prop(ruleBodies(readCss('styles.css'), '.review-hint-toast'), 'position')).toBe('fixed')
  })
})
