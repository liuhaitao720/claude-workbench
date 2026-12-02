/// <reference types="node" />
import './test-setup'
// 样式红线断言走 node fs 直读源文本（jsdom 不加载 CSS；vitest 对 css 导入一律 no-op，见 theme.test.tsx 同款说明）。
// import 是静态的，「惰性」的是读文件这个动作：放在用例内调用，样式文件缺位时只有那几条红。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AnswerPendingInfo, ProjectRecord, TaskRecord } from '../../shared/types'
import { TabBar } from './components/TabBar'
import type { IconProps } from './components/icons'
import { resetEscapeStackForTest } from './hooks/escape-stack'
import { translate, useLanguageStore } from './i18n'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import { selectPendingTasks, selectTabSequence, useAppStore } from './store'

/**
 * 「面内抛错只塌本面」用例的注入口（确认单 5.4）：胶囊区里的图标、tab 里的状态点各自在渲染时抛错。
 * 平时是透明转发（不影响其它用例）；只在对应的错误边界用例里 arm。
 * vi.mock 会被提升到文件顶部，所以开关必须经 vi.hoisted 提供。
 */
const bomb = vi.hoisted(() => ({ icon: false, dot: false }))
vi.mock('./components/icons', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/icons')>()
  return {
    ...actual,
    Icon: (props: IconProps): ReactElement => {
      // 只炸胶囊区用到的两个图标：SurfaceBoundary 的降级面自己也渲染 Icon（warn），炸到它会让降级面再抛一次
      if (bomb.icon && (props.name === 'git-branch' || props.name === 'alert')) {
        throw new Error('boom in capsule')
      }
      return actual.Icon(props)
    }
  }
})
vi.mock('./components/TaskStatusDot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/TaskStatusDot')>()
  return {
    ...actual,
    TaskStatusDot: (props: { task: TaskRecord }): ReactElement => {
      if (bomb.dot) throw new Error('boom in tab')
      return actual.TaskStatusDot(props)
    }
  }
})

/**
 * S5（v2.3.0）：TabBar 壳层——统一 tab 序列渲染 / 零 tab 胶囊区 / 3.7 选中态 / 两级标题 /
 * 待答复标识 / 方向键 / 胶囊区三件套与 SSH 视图规则 / 样式红线。
 * 只渲染 <TabBar />（不挂 App）；断言用原生匹配器（本仓库不引 jest-dom）。
 */

const pAlpha: ProjectRecord = makeProject({ id: 'pa', name: 'Alpha', dir: 'D:\\alpha', isGit: true })
const pBeta: ProjectRecord = makeProject({ id: 'pb', name: 'Beta', dir: 'D:\\beta', isGit: true })
const conn1 = makeConnection({ id: 'c1', name: 'VM-Dev' })
const conn2 = makeConnection({ id: 'c2', name: 'VM-Test' })

function running(id: string, projectId: string, name: string): TaskRecord {
  return makeTask({ id, projectId, name, status: 'running' })
}

type StoreState = ReturnType<typeof useAppStore.getState>

/**
 * 每个用例前复位本文件触达的字段（store 是模块级单例，setState 只做浅合并；照 command-palette.test）。
 * 夹具循环里也要从这一份基线出发再叠加——浅合并会让上一组的 gitPanel / sshOpenCids 漏进下一组。
 * 类型标成 Partial<StoreState>：按字面量推断会把 tasks 推成 never[]、activeTaskId 推成 null，夹具就放不进真实值。
 */
const BASE_STATE: Partial<StoreState> = {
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
  settingsOpen: false,
  reviewState: null,
  gitPanel: null,
  reviewActive: false,
  gitActive: false,
  sshConsoleCid: null,
  sshActive: false,
  sshSessionDead: false,
  sshOpenCids: [],
  sshDeadCids: []
}

beforeEach(() => {
  resetEscapeStackForTest()
  installCwbMock()
  useAppStore.setState(BASE_STATE)
})

afterEach(() => {
  cleanup()
  resetEscapeStackForTest()
  vi.restoreAllMocks()
})

// ── 渲染结果的 tab 描述（与 selectTabSequence 的判别联合同形，便于逐项对照）──────

type RenderedTab =
  | { kind: 'task'; id: string }
  | { kind: 'git' }
  | { kind: 'ssh'; id: string }
  | { kind: 'ssh-empty' }

/** tablist 里按 DOM 顺序取每个 tab，还原成序列条目 */
function renderedTabs(): RenderedTab[] {
  const list = document.querySelector('[role="tablist"]')
  if (list === null) return []
  return Array.from(list.querySelectorAll('[role="tab"]')).map((el): RenderedTab => {
    const taskId = el.getAttribute('data-task-id')
    if (taskId !== null) return { kind: 'task', id: taskId }
    if (el.getAttribute('data-testid') === 'git-tab') return { kind: 'git' }
    const cid = el.getAttribute('data-connection-id')
    return cid !== null ? { kind: 'ssh', id: cid } : { kind: 'ssh-empty' }
  })
}

function labelOf(tab: RenderedTab): string {
  return tab.kind === 'task' || tab.kind === 'ssh' ? `${tab.kind}:${tab.id}` : tab.kind
}

/** 渲染出的 tab 描述序列（字符串化，便于 toEqual 打印差异） */
function renderedLabels(): string[] {
  return renderedTabs().map(labelOf)
}

/** store 统一序列的同一字符串化（独立的第二份期望） */
function storeLabels(): string[] {
  return selectTabSequence(useAppStore.getState()).map((x) =>
    x.kind === 'task' ? `task:${x.taskId}` : x.kind === 'ssh' ? `ssh:${x.connectionId}` : x.kind
  )
}

function taskTab(id: string): HTMLElement {
  return document.querySelector(`[role="tab"][data-task-id="${id}"]`) as HTMLElement
}

function capsule(): HTMLElement {
  return screen.getByTestId('attention-capsule')
}

const REVIEW_STATE = {
  projectId: 'pa',
  cwd: 'D:\\alpha',
  files: [],
  selectedPath: null,
  detail: null,
  detailLoading: false,
  loading: false,
  error: ''
}

describe('TabBar 从统一序列渲染（确认单 2.4 / 1.13）', () => {
  it('五组 fixture：渲染顺序与 selectTabSequence 逐项一致，且等于字面期望（任务 → Git → SSH → 空态占位）', () => {
    const t1 = running('t1', 'pa', '登录页改造')
    const t2 = running('t2', 'pb', '核对接口')
    const fixtures: Array<{ name: string; state: Partial<StoreState>; expected: string[] }> = [
      { name: '仅任务', state: { tasks: [t1, t2], openTaskIds: ['t1', 't2'], activeTaskId: 't1' }, expected: ['task:t1', 'task:t2'] },
      {
        name: '任务 + Git',
        state: { tasks: [t1], openTaskIds: ['t1'], activeTaskId: 't1', gitPanel: { projectId: 'pa' } },
        expected: ['task:t1', 'git']
      },
      {
        name: '任务 + SSH（每连接一个 tab）',
        state: { tasks: [t1], openTaskIds: ['t1'], activeTaskId: 't1', connections: [conn1, conn2], sshOpenCids: ['c1', 'c2'], sshConsoleCid: 'c2', sshActive: true },
        expected: ['task:t1', 'ssh:c1', 'ssh:c2']
      },
      {
        name: '仅 ssh-empty（零台但 SSH 视图前台）',
        state: { connections: [conn1], sshConsoleCid: null, sshActive: true },
        expected: ['ssh-empty']
      },
      { name: '零 tab', state: {}, expected: [] }
    ]
    for (const f of fixtures) {
      cleanup()
      // 每组都从基线出发（setState 是浅合并——否则上一组的 gitPanel / sshOpenCids 会漏进下一组）
      useAppStore.setState({ ...BASE_STATE, ...f.state })
      render(<TabBar />)
      expect(renderedLabels(), f.name).toEqual(f.expected)
      expect(storeLabels(), f.name).toEqual(f.expected)
    }
  })

  it('全类型并存：字面顺序 = 任务 → Git → 每台 SSH；tasks 里已不存在的 id 不渲染', () => {
    useAppStore.setState({
      projects: [pAlpha, pBeta],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pb', '二')],
      connections: [conn1, conn2],
      openTaskIds: ['t1', 'ghost', 't2'],
      activeTaskId: 't2',
      reviewState: { ...REVIEW_STATE, files: [] },
      gitPanel: { projectId: 'pb' },
      sshOpenCids: ['c1', 'c2'],
      sshConsoleCid: 'c1'
    })
    render(<TabBar />)
    expect(renderedLabels()).toEqual(['task:t1', 'task:t2', 'git', 'ssh:c1', 'ssh:c2'])
    expect(document.querySelector('[data-task-id="ghost"]')).toBeNull()
  })

  it('1.13：零 tab 时整栏不再早退——壳与胶囊区仍在，且没有任何 role="tab"', () => {
    render(<TabBar />)
    expect(document.querySelector('.tabbar')).not.toBeNull()
    expect(document.querySelectorAll('[role="tab"]').length).toBe(0)
    expect(capsule()).toBeTruthy()
  })

  it('胶囊区在 tablist 之外：tablist 只含 tab；胶囊区里没有 role="tab"（探针靠 tab 个数与顺序反推状态）', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      gitPanel: { projectId: 'pa' }
    })
    render(<TabBar />)
    const capZone = screen.getByTestId('tab-capsules')
    expect(capZone.querySelectorAll('[role="tab"]').length).toBe(0)
    const tablist = document.querySelector('[role="tablist"]') as HTMLElement
    expect(tablist.querySelectorAll('[role="tab"]').length).toBe(2)
    expect(within(capZone).getByTestId('attention-capsule')).toBeTruthy()
  })
})

describe('3.7：任务 tab 的 aria-selected 以「任务终端真正在前台」为准', () => {
  it('Git 面板前台：任务 tab aria-selected=false（存量缺陷是两个 tab 同时高亮）；回任务终端恢复 true', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      gitPanel: { projectId: 'pa' },
      gitActive: true
    })
    render(<TabBar />)
    expect(taskTab('t1').getAttribute('aria-selected')).toBe('false')
    expect(taskTab('t1').className).not.toContain('active')
    expect(screen.getByTestId('git-tab').getAttribute('aria-selected')).toBe('true')
    act(() => useAppStore.getState().setActive('t1'))
    expect(taskTab('t1').getAttribute('aria-selected')).toBe('true')
    expect(taskTab('t1').className).toContain('active')
    expect(screen.getByTestId('git-tab').getAttribute('aria-selected')).toBe('false')
  })

  it('审查前台：任务 tab aria-selected=false（回归护栏）；点任务 tab 回前台恢复 true', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      reviewState: REVIEW_STATE,
      reviewActive: true
    })
    render(<TabBar />)
    expect(taskTab('t1').getAttribute('aria-selected')).toBe('false')
    fireEvent.click(taskTab('t1'))
    expect(taskTab('t1').getAttribute('aria-selected')).toBe('true')
  })

  it('SSH 前台：任务 tab aria-selected=false（回归护栏）；点任务 tab 回前台恢复 true', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      connections: [conn1],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      sshOpenCids: ['c1'],
      sshConsoleCid: 'c1',
      sshActive: true
    })
    render(<TabBar />)
    expect(taskTab('t1').getAttribute('aria-selected')).toBe('false')
    expect(screen.getByTestId('ssh-tab').getAttribute('aria-selected')).toBe('true')
    fireEvent.click(taskTab('t1'))
    expect(taskTab('t1').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('ssh-tab').getAttribute('aria-selected')).toBe('false')
  })

  it('任一前台下 aria-selected="true" 至多一个（探针取第一个命中反推 activeTaskId）；roving tabindex 恰有一个 0 且与选中 tab 同一个', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      connections: [conn1],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't2',
      gitPanel: { projectId: 'pa' },
      sshOpenCids: ['c1'],
      sshConsoleCid: 'c1'
    })
    render(<TabBar />)
    /** 选中 tab 的身份：任务 = data-task-id；Git = 'git'；SSH = 连接 id */
    const check = (foreground: string): void => {
      const selected = document.querySelectorAll('[role="tab"][aria-selected="true"]')
      expect(selected.length).toBe(1)
      const tabbables = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).filter(
        (el) => el.tabIndex === 0
      )
      expect(tabbables.length).toBe(1)
      expect(tabbables[0]).toBe(selected[0])
      const first = selected[0] as HTMLElement
      const key =
        first.getAttribute('data-task-id') ??
        (first.getAttribute('data-testid') === 'git-tab' ? 'git' : first.getAttribute('data-connection-id'))
      expect(key).toBe(foreground)
    }
    check('t2')
    act(() => useAppStore.getState().jumpToTab(0))
    check('t1')
    act(() => useAppStore.getState().jumpToTab(2))
    check('git')
    act(() => useAppStore.getState().jumpToTab(3))
    check('c1')
    act(() => useAppStore.getState().jumpToTab(1))
    check('t2')
  })
})

describe('键盘：方向键走统一序列 cycleTab（2.4），焦点随前台 tab 移动，切换到的 tab 滚入可视区（3.6）', () => {
  it('ArrowRight / ArrowLeft 调 cycleTab(±1)；任务 → Git → 环绕回任务；焦点随前台 tab 移动', async () => {
    const spy = vi.spyOn(useAppStore.getState(), 'cycleTab')
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1',
      gitPanel: { projectId: 'pa' }
    })
    render(<TabBar />)
    taskTab('t1').focus()
    fireEvent.keyDown(taskTab('t1'), { key: 'ArrowRight' })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenLastCalledWith(1)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    expect(useAppStore.getState().gitActive).toBe(false)
    // roving：焦点随前台 tab 移动（下一拍 DOM 更新后聚焦）
    await waitFor(() => expect(document.activeElement?.getAttribute('data-task-id')).toBe('t2'))

    fireEvent.keyDown(taskTab('t2'), { key: 'ArrowRight' })
    expect(spy).toHaveBeenCalledTimes(2)
    expect(useAppStore.getState().gitActive).toBe(true) // 方向键能到达 Git（旧实现只在任务 tab 内循环）
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('git-tab')))

    fireEvent.keyDown(screen.getByTestId('git-tab'), { key: 'ArrowRight' })
    expect(useAppStore.getState().activeTaskId).toBe('t1') // 环绕
    expect(useAppStore.getState().gitActive).toBe(false)
    await waitFor(() => expect(document.activeElement?.getAttribute('data-task-id')).toBe('t1'))

    fireEvent.keyDown(taskTab('t1'), { key: 'ArrowLeft' })
    expect(spy).toHaveBeenLastCalledWith(-1)
    expect(useAppStore.getState().gitActive).toBe(true) // 向前环绕到 Git
  })

  it('序列不足两项：不调 cycleTab，也不拦截方向键', () => {
    const spy = vi.spyOn(useAppStore.getState(), 'cycleTab')
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      openTaskIds: ['t1'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    const ev = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    taskTab('t1').dispatchEvent(ev)
    expect(spy).not.toHaveBeenCalled()
    expect(ev.defaultPrevented).toBe(false)
  })

  it('移焦只属于方向键那一次：之后因别的原因改变前台（点击 / 通知跳转）不抢焦点', async () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    taskTab('t1').focus()
    fireEvent.keyDown(taskTab('t1'), { key: 'ArrowRight' })
    await waitFor(() => expect(document.activeElement?.getAttribute('data-task-id')).toBe('t2'))
    // 焦点离开 tab 栏（例如用户点了终端）之后，前台再因 store 变化而切换
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.activeElement).toBe(document.body)
    act(() => useAppStore.getState().setActive('t1'))
    expect(document.activeElement).toBe(document.body)
  })

  it('3.6：前台 tab 变化时把它滚入可视区（scrollIntoView 可选调用——jsdom 没有该 API，调用处判空）', () => {
    const calls: Array<[Element, ScrollIntoViewOptions | undefined]> = []
    // 只取「可选方法」这一侧的类型：与 Element 交叉会让 delete 的操作数变成必选属性
    const proto = Element.prototype as unknown as {
      scrollIntoView?: (this: Element, opts?: ScrollIntoViewOptions) => void
    }
    // jsdom 没有 scrollIntoView：挂在原型上，才能观测到挂载那一拍（活动 tab 滚入可视区）
    proto.scrollIntoView = function (this: Element, opts?: ScrollIntoViewOptions) {
      calls.push([this, opts])
    }
    try {
      const t1 = running('t1', 'pa', '一')
      const t2 = running('t2', 'pa', '二')
      useAppStore.setState({ projects: [pAlpha], tasks: [t1, t2], openTaskIds: ['t1', 't2'], activeTaskId: 't1' })
      render(<TabBar />)
      expect(calls.length).toBe(1) // 挂载：活动 tab 滚入可视区
      expect(calls[0]?.[0]).toBe(taskTab('t1'))
      expect(calls[0]?.[1]).toEqual({ block: 'nearest', inline: 'nearest' })
      // 只有前台 tab 变化才滚：无关的 store 写入不触发
      act(() => useAppStore.setState({ recentTaskIds: ['x'] }))
      expect(calls.length).toBe(1)
      act(() => useAppStore.getState().setActive('t2'))
      expect(calls.length).toBe(2)
      expect(calls[1]?.[0]).toBe(taskTab('t2'))
    } finally {
      delete proto.scrollIntoView
    }
  })

  it('3.6：没有 scrollIntoView 的环境（jsdom / 旧内核）下切换 tab 不抛错', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    expect(typeof Element.prototype.scrollIntoView).toBe('undefined')
    expect(() => {
      act(() => useAppStore.getState().setActive('t2'))
    }).not.toThrow()
  })
})

describe('3.1：两级标题（单行：项目名弱化 + 任务名）', () => {
  /** 每个 tab 里显示出来的项目名（没显示 = null），按 tab 顺序 */
  function shownProjects(): Array<string | null> {
    return Array.from(document.querySelectorAll('[role="tab"][data-task-id]')).map(
      (el) => el.querySelector('.tab-proj')?.textContent ?? null
    )
  }

  it('同项目的连续 tab 只在首个显示项目名；换项目后重新显示；项目名与任务名是两个独立元素', () => {
    useAppStore.setState({
      projects: [pAlpha, pBeta],
      tasks: [
        running('t1', 'pa', '一'),
        running('t2', 'pa', '二'),
        running('t3', 'pb', '三'),
        running('t4', 'pa', '四')
      ],
      openTaskIds: ['t1', 't2', 't3', 't4'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    expect(shownProjects()).toEqual(['Alpha', null, 'Beta', 'Alpha'])
    const tab = taskTab('t1')
    expect(tab.querySelector('.tab-proj')?.textContent).toBe('Alpha')
    expect(tab.querySelector('.tab-task')?.textContent).toBe('一')
    // 整串「项目-任务」不再是一个文本节点（既有 tasks.test 的 getByText('Alpha-一') 由 S8b 改写）
    expect(tab.textContent).not.toContain('Alpha-一')
  })

  it('任务 tab 在项目名之前显示 agent logo；完整类型名进 title', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [
        running('t1', 'pa', '一'),
        makeTask({ id: 't2', projectId: 'pa', name: '二', status: 'running', agentId: 'codebuddy' })
      ],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    const a = taskTab('t1').querySelector('[data-testid="tab-agent-logo"]') as SVGElement
    const b = taskTab('t2').querySelector('[data-testid="tab-agent-logo"]') as SVGElement
    expect(a.querySelector('path')?.getAttribute('fill')).toBe('#d97757')
    expect(b.querySelector('path')?.getAttribute('fill')).toBe('#00BC90')
    expect(b.getAttribute('title')).toContain('codebuddy')
    const name = taskTab('t1').querySelector('.tab-name') as HTMLElement
    expect(name.firstElementChild?.getAttribute('data-testid')).toBe('tab-agent-logo')
    expect(name.children[1]?.className).toBe('tab-proj')
  })

  it('title 始终是完整的「项目-任务」——包括没显示项目名的后续 tab；项目缺失回落任务名', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二'), running('t3', 'p-gone', '三')],
      openTaskIds: ['t1', 't2', 't3'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    expect(taskTab('t1').getAttribute('title')).toBe('Alpha-一')
    expect(taskTab('t2').getAttribute('title')).toBe('Alpha-二')
    expect(taskTab('t3').getAttribute('title')).toBe('三')
    expect(taskTab('t3').querySelector('.tab-proj')).toBeNull()
  })

  it('可访问名称就是完整的「项目-任务」（项目名没显示时读屏仍能听到项目）；既有 /项目-任务/ 正则查询照旧可用', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    expect(screen.getByRole('tab', { name: 'Alpha-二' })).toBe(taskTab('t2'))
    expect(screen.getByRole('tab', { name: /Alpha-一/ })).toBe(taskTab('t1'))
  })
})

describe('3.2 / 4.28：待答复 tab（形状 + 「待答复」文字 + 顶部红条）', () => {
  /** 让任务进入 running ∧ awaiting（与形状判定同一口径） */
  function await_(id: string): void {
    act(() => useAppStore.setState({ activityMap: { [id]: 'awaiting' } }))
  }

  it('待答复的任务 tab：awaiting 类名 +「待答复」文字 + 红条元素；待答复形状直接复用 TaskStatusDot', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    expect(taskTab('t2').classList.contains('awaiting')).toBe(false)
    expect(taskTab('t2').querySelector('.tab-await-bar')).toBeNull()
    expect(taskTab('t2').textContent).not.toContain('待答复')

    await_('t2')
    const tab = taskTab('t2')
    expect(tab.classList.contains('awaiting')).toBe(true)
    expect(within(tab).getByText('待答复')).toBeTruthy()
    expect(tab.querySelector('.tab-await-label')?.textContent).toBe('待答复')
    expect(tab.querySelector('.tab-await-bar')).not.toBeNull()
    // 形状来自 TaskStatusDot（S6a 的待答复形状：12px 圆 + 感叹号）
    expect(tab.querySelector('.status-dot')?.getAttribute('data-visual')).toBe('awaiting')
    expect(tab.querySelector('.status-dot-mark')).not.toBeNull()
    // 可访问名称带上「待答复」
    expect(tab.getAttribute('aria-label')).toBe('Alpha-二 待答复')
    // 活动态与选中态不受影响
    expect(tab.getAttribute('aria-selected')).toBe('false')

    act(() => useAppStore.setState({ activityMap: { t2: 'idle' } }))
    expect(taskTab('t2').classList.contains('awaiting')).toBe(false)
    expect(taskTab('t2').querySelector('.tab-await-bar')).toBeNull()
  })

  it('已停止的任务即使 activityMap 残留 awaiting 也不标待答复（与 visualStateOf 同口径：仅 running）', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [{ ...running('t1', 'pa', '一'), status: 'stopped' }],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      activityMap: { t1: 'awaiting' }
    })
    render(<TabBar />)
    expect(taskTab('t1').classList.contains('awaiting')).toBe(false)
  })
})

describe('胶囊区三件套（1.12 / 3.3 / 3.4 / 6.6）', () => {
  /** 「等手机」挂起条目（只用到 pending.taskId 做排除判据；照 attention-store.test） */
  function held(taskId: string): AnswerPendingInfo {
    return {
      pending: {
        pendingId: `pd-${taskId}`,
        taskId,
        event: 'PermissionRequest',
        kind: 'permission',
        taskName: taskId,
        questions: []
      }
    }
  }

  /** 一个本地项目 + 一个已开 tab 的活动任务 */
  function seedOne(over: Partial<StoreState> = {}): void {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      ...over
    })
  }

  it('待处理胶囊：文案 attention.capsule {n}（文字段直接取 attention.capsuleLabel）、title attention.capsuleTitle {n}；计数来自 selectPendingTasks（未开 tab 的也算、挂起的不算）', () => {
    seedOne({
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二'), running('t3', 'pa', '三'), running('t4', 'pa', '四')],
      activityMap: { t1: 'awaiting', t2: 'awaiting', t3: 'awaiting', t4: 'idle' },
      answerPendings: [held('t3')]
    })
    render(<TabBar />)
    const cap = capsule()
    // 整串与文字段都对着 i18n 键断言（不手抄字面量）：文字段是独立的键，不是从模板里抠出来的
    expect(translate('zh', 'attention.capsuleLabel')).toBe('待处理')
    expect(cap.textContent).toBe(translate('zh', 'attention.capsule', { n: 2 }))
    expect(cap.textContent).toBe('2 待处理')
    expect(cap.getAttribute('title')).toBe(translate('zh', 'attention.capsuleTitle', { n: 2 }))
    expect(cap.getAttribute('title')).toBe('2 个任务待答复')
    // 可访问名称 = 可见文字（不另设 aria-label：名称得与屏幕上的一致）；title 文案作描述
    expect(cap.getAttribute('aria-label')).toBeNull()
    expect(screen.getByRole('button', { name: '2 待处理' })).toBe(cap)
    expect(cap.querySelector('.tab-cap-n')?.textContent).toBe('2')
    expect(cap.querySelector('.tab-cap-label')?.textContent).toBe(translate('zh', 'attention.capsuleLabel'))
    expect(selectPendingTasks(useAppStore.getState()).map((p) => p.taskId)).toEqual(['t1', 't2'])
    expect(cap.getAttribute('aria-haspopup')).toBe('dialog')
    expect(cap.getAttribute('aria-expanded')).toBe('false')
    expect(cap.classList.contains('has-pending')).toBe(true)
    // 归零：数字与文案同步，不再高亮
    act(() => useAppStore.setState({ activityMap: { t1: 'idle', t2: 'idle' } }))
    expect(cap.textContent).toBe('0 待处理')
    expect(cap.getAttribute('title')).toBe('0 个任务待答复')
    expect(cap.classList.contains('has-pending')).toBe(false)
  })

  it('胶囊文字段随界面语言切换：英文下 = attention.capsuleLabel「pending」，整串 = attention.capsule {n}', () => {
    seedOne({ activityMap: { t1: 'awaiting' } })
    render(<TabBar />)
    try {
      act(() => useLanguageStore.getState().setLanguage('en'))
      expect(capsule().querySelector('.tab-cap-label')?.textContent).toBe('pending')
      expect(capsule().textContent).toBe(translate('en', 'attention.capsule', { n: 1 }))
      expect(capsule().getAttribute('title')).toBe(translate('en', 'attention.capsuleTitle', { n: 1 }))
    } finally {
      // 语言持久化在 localStorage：还原，免得串到后面的用例
      act(() => useLanguageStore.getState().setLanguage('zh'))
    }
    expect(capsule().textContent).toBe('1 待处理')
  })

  it('点胶囊 = 打开收件箱（inboxOpen=true，aria-expanded 同步）；再点关闭', () => {
    seedOne()
    render(<TabBar />)
    fireEvent.click(capsule())
    expect(useAppStore.getState().inboxOpen).toBe(true)
    expect(capsule().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(capsule())
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(capsule().getAttribute('aria-expanded')).toBe('false')
  })

  it('6.6：唯一的礼貌级 live region 播报 attention.liveCount {n}；胶囊自身不做 live region', () => {
    seedOne({ tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')], activityMap: { t1: 'awaiting' } })
    render(<TabBar />)
    const live = screen.getByTestId('attention-live')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toBe('1 个任务待答复')
    expect(document.querySelectorAll('[aria-live]').length).toBe(1)
    expect(capsule().getAttribute('aria-live')).toBeNull()
    expect(screen.getByTestId('tab-capsules').querySelectorAll('[aria-live]').length).toBe(0)
    act(() => useAppStore.setState({ activityMap: { t1: 'awaiting', t2: 'awaiting' } }))
    expect(screen.getByTestId('attention-live').textContent).toBe('2 个任务待答复')
  })

  it('Git 入口：文案 tab.gitButton、可访问名称 tab.gitButtonTitle；点击与 App.tsx 快捷键同一动作（未开 → openGitPanel(目标)；已开 → activateGit 置前）', () => {
    const openSpy = vi.spyOn(useAppStore.getState(), 'openGitPanel')
    const activateSpy = vi.spyOn(useAppStore.getState(), 'activateGit')
    seedOne({ projects: [pAlpha, pBeta], selectedProjectId: 'pb' })
    render(<TabBar />)
    const git = screen.getByTestId('tab-git')
    expect(git.textContent).toBe('Git')
    // 契约：tab.gitButtonTitle =「打开 Git 工作台」——通用文案，对任务优先与各级回落都成立
    expect(translate('zh', 'tab.gitButtonTitle')).toBe('打开 Git 工作台')
    expect(git.getAttribute('aria-label')).toBe('打开 Git 工作台')
    expect(git.getAttribute('title')).toBe('打开 Git 工作台')
    expect(git.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(git)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('pa') // 2026-11-30 真机验收更正：任务上下文优先（前台任务 t1 属 pa），与右缘竖条 reviewEntry 同源
    expect(useAppStore.getState().gitActive).toBe(true)
    // 回任务终端后再点：已开 → 置前（不换目标、不重复 open）
    fireEvent.click(taskTab('t1'))
    expect(useAppStore.getState().gitActive).toBe(false)
    fireEvent.click(screen.getByTestId('tab-git'))
    expect(activateSpy).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().gitActive).toBe(true)
    expect(openSpy).toHaveBeenCalledTimes(1)
  })

  it('Git 入口：没有可选目标（既无选中项目也无 git 项目）→ aria-disabled，点击不动作', () => {
    const openSpy = vi.spyOn(useAppStore.getState(), 'openGitPanel')
    render(<TabBar />) // 零项目
    const git = screen.getByTestId('tab-git')
    expect(git.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(git)
    expect(openSpy).not.toHaveBeenCalled()
    expect(useAppStore.getState().gitPanel).toBeNull()
  })

  it('连接状态：当前前台任务所属连接——已连接显示连接名（读屏听得到状态），四态随 connectionStates 切换，tab.connTitle 作可访问名称', () => {
    const pRemote = makeProject({ id: 'pr', name: 'Remote', dir: '/home/dev/r', connectionId: 'c1' })
    useAppStore.setState({
      projects: [pRemote],
      connections: [conn1],
      connectionStates: { c1: { state: 'connected' } },
      tasks: [running('tr', 'pr', '远程')],
      openTaskIds: ['tr'],
      activeTaskId: 'tr'
    })
    render(<TabBar />)
    const conn = (): HTMLElement => screen.getByTestId('tab-conn')
    expect(conn().getAttribute('title')).toBe('当前作用域连接状态')
    expect(conn().getAttribute('data-state')).toBe('connected')
    expect(conn().querySelector('.tab-cap-conn-text')?.textContent).toBe('VM-Dev')
    expect(conn().querySelector('.tab-cap-sr')?.textContent).toBe('已连接')
    const setConn = (state: 'connecting' | 'reconnecting' | 'offline', attempt?: number): void => {
      act(() => useAppStore.setState({ connectionStates: { c1: { state, attempt } } }))
    }
    setConn('reconnecting', 2)
    expect(conn().getAttribute('data-state')).toBe('reconnecting')
    expect(conn().querySelector('.tab-cap-conn-text')?.textContent).toBe('重连中（第 2 次）')
    setConn('connecting')
    expect(conn().querySelector('.tab-cap-conn-text')?.textContent).toBe('连接中…')
    setConn('offline')
    expect(conn().getAttribute('data-state')).toBe('offline')
    expect(conn().querySelector('.tab-cap-conn-text')?.textContent).toBe('未连接')
  })

  it('连接状态：跟随前台任务切换；本地任务显示「本机」；没有活动任务时不渲染', () => {
    const pR1 = makeProject({ id: 'pr1', name: 'R1', dir: '/home/dev/r1', connectionId: 'c1' })
    const pR2 = makeProject({ id: 'pr2', name: 'R2', dir: '/home/dev/r2', connectionId: 'c2' })
    useAppStore.setState({
      projects: [pAlpha, pR1, pR2],
      connections: [conn1, conn2],
      connectionStates: { c1: { state: 'connected' }, c2: { state: 'offline' } },
      tasks: [running('ta', 'pa', '本地'), running('t1', 'pr1', '远一'), running('t2', 'pr2', '远二')],
      openTaskIds: ['ta', 't1', 't2'],
      activeTaskId: 't1'
    })
    render(<TabBar />)
    expect(screen.getByTestId('tab-conn').querySelector('.tab-cap-conn-text')?.textContent).toBe('VM-Dev')
    act(() => useAppStore.getState().setActive('t2'))
    expect(screen.getByTestId('tab-conn').querySelector('.tab-cap-conn-text')?.textContent).toBe('未连接')
    act(() => useAppStore.getState().setActive('ta'))
    const local = screen.getByTestId('tab-conn')
    expect(local.getAttribute('data-state')).toBe('local')
    expect(local.querySelector('.tab-cap-conn-text')?.textContent).toBe('本机')
    act(() => useAppStore.setState({ openTaskIds: [], activeTaskId: null }))
    expect(screen.queryByTestId('tab-conn')).toBeNull()
  })
})

describe('SSH 视图下的胶囊区（1.15 / 3.4）', () => {
  const pRemote = makeProject({ id: 'pr', name: 'RemoteProj', dir: '/home/dev/r', connectionId: 'c1' })

  function seedSsh(over: Partial<StoreState> = {}): void {
    useAppStore.setState({
      projects: [pRemote],
      connections: [conn1],
      connectionStates: { c1: { state: 'connected' } },
      tasks: [running('tr', 'pr', '远程任务名'), running('tid', 'pr', '空闲任务名')],
      openTaskIds: ['tr'],
      activeTaskId: 'tr',
      activityMap: { tr: 'awaiting' },
      gitPanel: { projectId: 'pr' },
      sshOpenCids: ['c1'],
      sshConsoleCid: 'c1',
      sshActive: true,
      ...over
    })
  }

  it('胶囊只有数字：无图标、无文字，不含任何项目 / 任务内容', () => {
    seedSsh()
    render(<TabBar />)
    const cap = capsule()
    expect(cap.textContent).toBe('1')
    expect(cap.querySelector('svg')).toBeNull()
    expect(cap.querySelector('.tab-cap-label')).toBeNull()
    expect(cap.textContent).not.toContain('RemoteProj')
    expect(cap.textContent).not.toContain('任务名')
    expect(cap.getAttribute('title')).toBe('1 个任务待答复')
    // 名称就是那个数字（可见即所述）
    expect(screen.getByRole('button', { name: '1' })).toBe(cap)
    expect(cap.getAttribute('aria-expanded')).toBe('false')
  })

  it('Git 入口与连接状态不渲染（只留终端图标按钮与待处理计数，确认单 2.5/3.4）', () => {
    seedSsh()
    render(<TabBar />)
    expect(screen.queryByTestId('tab-git')).toBeNull()
    expect(screen.queryByTestId('tab-conn')).toBeNull()
    const ids = Array.from(screen.getByTestId('tab-capsules').querySelectorAll('[data-testid]')).map(
      (el) => el.getAttribute('data-testid')
    )
    expect(ids).toEqual(['tab-projects', 'tab-term', 'attention-capsule'])
  })

  it('点胶囊 = 退出 SSH 视图并打开收件箱（SSH 台留存不断 shell）；收件箱不在 SSH 视图内展开', () => {
    seedSsh()
    render(<TabBar />)
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    fireEvent.click(capsule())
    const s = useAppStore.getState()
    expect(s.sshActive).toBe(false)
    expect(s.inboxOpen).toBe(true)
    expect(s.sshConsoleCid).toBe('c1')
    expect(s.sshOpenCids).toEqual(['c1'])
    expect(s.activeTaskId).toBe('tr')
    expect(s.gitActive).toBe(false)
    // 切回后胶囊恢复完整形态
    expect(capsule().textContent).toBe('1 待处理')
  })

  it('收件箱开着时进入 SSH 视图 → 就地收起（否则离开 SSH 视图那一刻会弹回并抢焦点）', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      openTaskIds: ['t1'],
      activeTaskId: 't1',
      inboxOpen: true
    })
    render(<TabBar />)
    expect(useAppStore.getState().inboxOpen).toBe(true)
    expect(capsule().getAttribute('aria-expanded')).toBe('true')
    act(() => useAppStore.setState({ sshConsoleCid: null, sshActive: true }))
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(capsule().textContent).toBe('0')
  })
})

describe('错误边界（5.4）：面内抛错只塌本面', () => {
  afterEach(() => {
    bomb.icon = false
    bomb.dot = false
  })

  it('胶囊区抛错：只塌胶囊区（给「重试」）；tab 与 live region 不受影响；重试后恢复', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.icon = true
      useAppStore.setState({
        projects: [pAlpha],
        tasks: [running('t1', 'pa', '一')],
        openTaskIds: ['t1'],
        activeTaskId: 't1',
        activityMap: { t1: 'awaiting' }
      })
      render(<TabBar />)
      const fallback = screen.getByTestId('surface-boundary')
      expect(fallback.textContent).toContain('boom in capsule')
      expect(screen.queryByTestId('attention-capsule')).toBeNull()
      expect(taskTab('t1')).toBeTruthy()
      expect(screen.getByTestId('attention-live').textContent).toBe('1 个任务待答复')
      bomb.icon = false
      fireEvent.click(screen.getByTestId('boundary-retry'))
      expect(capsule().textContent).toBe('1 待处理')
      expect(screen.queryByTestId('surface-boundary')).toBeNull()
    } finally {
      silence.mockRestore()
    }
  })

  it('tab 区抛错：只塌 tab 区；胶囊区仍可点、live region 仍在', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.dot = true
      useAppStore.setState({
        projects: [pAlpha],
        tasks: [running('t1', 'pa', '一')],
        openTaskIds: ['t1'],
        activeTaskId: 't1',
        activityMap: { t1: 'awaiting' }
      })
      render(<TabBar />)
      expect(screen.getByTestId('surface-boundary').textContent).toContain('boom in tab')
      expect(document.querySelectorAll('[role="tab"]').length).toBe(0)
      fireEvent.click(capsule())
      expect(useAppStore.getState().inboxOpen).toBe(true)
      expect(screen.getByTestId('attention-live').textContent).toBe('1 个任务待答复')
    } finally {
      silence.mockRestore()
    }
  })
})

// ── 样式红线（jsdom 不加载 CSS：fs 直读源文本；vitest 对 css 导入一律 no-op）──────────
// 读取放在用例内调用——样式文件缺位时只有这几条红，不影响上面 DOM 用例的红绿判定。

const here = dirname(fileURLToPath(import.meta.url))

/** 读样式表并剥掉注释（注释里的色值示例、阈值说明都不算规则本体） */
function readCss(rel: string): string {
  return readFileSync(join(here, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
}

interface CssRange {
  /** 块内容（不含外层花括号；at-rule 里的嵌套规则整块在内） */
  body: string
  /** 前缀起始下标与闭合花括号之后的位置（精确到字符，供「整块剔除」用） */
  start: number
  end: number
}

/**
 * 取「选择器 / at-rule 前缀」之后第一个块，按花括号配对截取。
 * 不用跨块正则——那样 at-rule 之后任意一处的 display:none 都会命中，是假绿。
 */
function cssRange(css: string, prefix: string): CssRange | null {
  const start = css.indexOf(prefix)
  if (start < 0) return null
  const open = css.indexOf('{', start)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') {
      depth--
      if (depth === 0) return { body: css.slice(open + 1, i), start, end: i + 1 }
    }
  }
  return null
}

function cssBlock(css: string, prefix: string): string | null {
  return cssRange(css, prefix)?.body ?? null
}

describe('tabbar-shell.css 红线（fs 直读）', () => {
  const shellCss = (): string => readCss('styles/tabbar-shell.css')
  const rootTokens = (): string => /:root\s*\{([^}]*)\}/.exec(readCss('styles.css'))?.[1] ?? ''

  it('3.5：窄窗口降级规则在 CSS 源文本里——@container (max-width: 899px) 块内只隐藏待处理文字与连接状态文字，图标 / 数字 / 圆点保留', () => {
    const css = shellCss()
    const block = cssBlock(css, '@container tabbar (max-width: 899px)')
    expect(block).not.toBeNull()
    expect(block).toMatch(/\.tab-cap-label\s*\{[^}]*display:\s*none/)
    expect(block).toMatch(/\.tab-cap-conn-text\s*\{[^}]*display:\s*none/)
    // 图标（svg）、数字、圆点不隐藏
    expect(block).not.toMatch(/\.tab-cap-n\b[^{]*\{[^}]*display:\s*none/)
    expect(block).not.toMatch(/\.tab-cap-dot[^{]*\{[^}]*display:\s*none/)
    expect(block).not.toMatch(/svg[^{]*\{[^}]*display:\s*none/)
  })

  it('3.1：整体隐藏项目名的容器查询存在，阈值高于窄窗口降级（先隐藏项目名，再轮到胶囊降级）；常态下项目名可见', () => {
    const css = shellCss()
    const hideProj = /@container\s+tabbar\s+\(max-width:\s*(\d+)px\)\s*\{[^{}]*\.tab-proj[^{}]*\{[^}]*display:\s*none/.exec(css)
    expect(hideProj).not.toBeNull()
    // 全部容器查询阈值：窄窗口降级（899）在里面，且隐藏项目名的阈值严格高于它
    const thresholds = [...css.matchAll(/@container\s+tabbar\s+\(max-width:\s*(\d+)px\)/g)].map((m) => Number(m[1]))
    expect(thresholds).toContain(899)
    expect(Number(hideProj?.[1])).toBeGreaterThan(899)
    // 常态规则里项目名不隐藏（只有省略）
    const base = cssBlock(css, '.tab-proj {')
    expect(base).not.toBeNull()
    expect(base).not.toMatch(/display:\s*none/)
    expect(base).toMatch(/overflow:\s*hidden/)
    // 只有非活动 tab 会收缩：活动 tab 不收缩，任务名不被省略
    expect(cssBlock(css, '.tab.task-tab.active {')).toMatch(/flex-shrink:\s*0/)
  })

  it('4.28：顶部红条的脉冲只在 prefers-reduced-motion: no-preference 下；该块之外红条规则不带 animation', () => {
    const css = shellCss()
    const media = cssRange(css, '@media (prefers-reduced-motion: no-preference)')
    expect(media).not.toBeNull()
    expect(media?.body).toMatch(/\.tab-await-bar\s*\{[^}]*animation:[^}]*tab-await-pulse/)
    // 整块剔除（前导文本 + 花括号一起扣掉）之后，没有任何规则给红条挂 animation
    const rest = css.slice(0, media?.start ?? 0) + css.slice(media?.end ?? 0)
    expect(rest).not.toMatch(/\.tab-await-bar\s*\{[^}]*animation/)
    // 剔除确实发生了：rest 比 css 短了一整块
    expect(rest.length).toBeLessThan(css.length - 'tab-await-pulse'.length)
  })

  it('红线：颜色只用 :root 既有令牌，不写死；字号 ≥ 12px（6.3）', () => {
    const css = shellCss()
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
    const used = [...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])
    expect(used.length).toBeGreaterThan(0)
    const tokens = rootTokens()
    for (const name of used) expect(tokens, name).toMatch(new RegExp(`${name}\s*:`))
    const sizes = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]))
    expect(sizes.length).toBeGreaterThan(0)
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(12)
  })

  it('tab 栏高度不变 + 胶囊区固定右端：壳不是滚动容器，.tabbar-tabs 是唯一横向滚动容器且滚动条隐藏（溢出不撑高）', () => {
    const css = shellCss()
    const shell = cssBlock(css, '.tabbar {')
    expect(shell).not.toBeNull()
    expect(shell).toMatch(/overflow:\s*visible/)
    expect(shell).toMatch(/container-type:\s*inline-size/)
    const tabs = cssBlock(css, '.tabbar-tabs {')
    expect(tabs).not.toBeNull()
    expect(tabs).toMatch(/overflow-x:\s*auto/)
    expect(tabs).toMatch(/scrollbar-width:\s*none/)
    expect(tabs).toMatch(/min-width:\s*0/)
    const cap = cssBlock(css, '.tab-cap {')
    expect(cap).not.toBeNull()
    expect(cap).toMatch(/flex:\s*none/)
    // 既有 .tabbar 的 min-height 没被改掉（styles.css 里 34px）
    expect(cssBlock(readCss('styles.css'), '.tabbar {')).toMatch(/min-height:\s*34px/)
  })
})
