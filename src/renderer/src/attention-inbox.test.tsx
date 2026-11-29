/// <reference types="node" />
import './test-setup'
// 样式契约断言走 node fs 直读源文本（jsdom 不加载 CSS；vitest 对 css 导入一律 no-op）
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { AnswerPendingInfo, AttentionKind, ProjectRecord, TaskRecord } from '../../shared/types'
import { TabBar } from './components/TabBar'
import { escapeStackSize, resetEscapeStackForTest } from './hooks/escape-stack'
import { clockBucketCount } from './hooks/use-shared-clock'
import { installCwbMock, makeProject, makeTask } from './test-helpers'
import { selectPendingTasks, useAppStore } from './store'
import type { AttentionEntry } from './store'

/**
 * S5（v2.3.0）：待处理收件箱——胶囊下方下拉浮层（确认单 1.8 / 1.12 / 1.14 / 1.15 / 5.4）。
 * 收件箱挂在 TabBar 里、触发器是待处理胶囊，所以一律渲染 <TabBar /> 再点胶囊打开。
 * 断言用原生匹配器（本仓库不引 jest-dom）。
 */

/**
 * 「面内抛错只塌本面」用例的注入口：指定任务（tp）的状态点在渲染时抛错。平时透明转发；只在错误边界用例里 arm。
 * 按任务 id 收窄——开着 tab 的任务在 tab 区也有状态点，整类炸会把 tab 区一起拖塌。
 */
const bomb = vi.hoisted(() => ({ dot: false }))
vi.mock('./components/TaskStatusDot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/TaskStatusDot')>()
  return {
    ...actual,
    TaskStatusDot: (props: { task: TaskRecord }): ReactElement => {
      if (bomb.dot && props.task.id === 'tp') throw new Error('boom in inbox')
      return actual.TaskStatusDot(props)
    }
  }
})

type StoreState = ReturnType<typeof useAppStore.getState>

const HOUR = 3_600_000
const MIN = 60_000

/** 钉死的「现在」：等待时长按 firstAt 相对它计算 */
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

const pAlpha: ProjectRecord = makeProject({ id: 'pa', name: 'Alpha', dir: 'D:\\alpha', isGit: true })
const pBeta: ProjectRecord = makeProject({ id: 'pb', name: 'Beta', dir: 'D:\\beta', isGit: true })

function running(id: string, projectId: string, name: string): TaskRecord {
  return makeTask({ id, projectId, name, status: 'running', cwd: `D:\\private\\${id}` })
}

/** 一段 awaiting 的注意力条目（只用到 firstAt / kinds / episodeQuestions） */
function entry(firstAt: number, kinds: AttentionKind[], episodeQuestions = 1): AttentionEntry {
  return { firstAt, lastAt: firstAt, seq: 1, questions: 1, episodeQuestions, kinds }
}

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

/** 每个用例前复位本文件触达的字段（store 是模块级单例，setState 只做浅合并） */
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
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
})

afterEach(() => {
  cleanup()
  resetEscapeStackForTest()
  vi.restoreAllMocks()
  bomb.dot = false
})

/** 两个任务在等：t1（Alpha，权限确认，已等 3 小时）、t2（Beta，提问，已等 5 分钟）；tab 都没开 */
function seedTwo(over: Partial<StoreState> = {}): void {
  useAppStore.setState({
    projects: [pAlpha, pBeta],
    tasks: [running('t1', 'pa', '接口联调'), running('t2', 'pb', '核对接口')],
    activityMap: { t1: 'awaiting', t2: 'awaiting' },
    attention: {
      t1: entry(NOW - 3 * HOUR, ['permission']),
      t2: entry(NOW - 5 * MIN, ['question'])
    },
    ...over
  })
}

function capsule(): HTMLElement {
  return screen.getByTestId('attention-capsule')
}

/** 点胶囊打开收件箱，返回浮层 */
function openInbox(): HTMLElement {
  fireEvent.click(capsule())
  return screen.getByTestId('attention-inbox')
}

function listbox(): HTMLElement {
  return screen.getByRole('listbox')
}

function rows(): HTMLElement[] {
  return screen.getAllByTestId('attention-row')
}

function rowTaskIds(): Array<string | null> {
  return rows().map((r) => r.getAttribute('data-inbox-task-id'))
}

/** aria-activedescendant 指向的那一行的任务 id（没有当前项 = null） */
function activeRowTaskId(): string | null {
  const id = listbox().getAttribute('aria-activedescendant')
  return id === null ? null : (document.getElementById(id)?.getAttribute('data-inbox-task-id') ?? null)
}

function press(key: string, init: KeyboardEventInit = {}): void {
  fireEvent.keyDown(listbox(), { key, ...init })
}

describe('AttentionInbox：打开 / 关闭 / 焦点 / Esc 栈', () => {
  it('受 inboxOpen 控制：关闭时不渲染、不入 Esc 栈；打开后 role=dialog、名称 = attention.inboxTitle、标题计数，焦点移入浮层', () => {
    seedTwo()
    render(<TabBar />)
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    expect(escapeStackSize()).toBe(0)
    const dialog = openInbox()
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('待处理')
    expect(dialog.getAttribute('aria-modal')).toBeNull() // 非模态下拉浮层，不声明 aria-modal
    expect(within(dialog).getByText('待处理')).toBeTruthy()
    expect(within(dialog).getByText('2 个任务等你答复')).toBeTruthy() // attention.inboxCount
    // 焦点确实移进了浮层（列表）——下面的「还原」才是真动作
    expect(document.activeElement).toBe(listbox())
    expect(document.activeElement).not.toBe(capsule())
    expect(escapeStackSize()).toBe(1) // 经 useEscapeClose 入栈——store 的 overlayDepth 据此成立，页面级快捷键让位
    // 再点胶囊（开合由它的 click 语义接管）→ 关闭、出栈
    fireEvent.click(capsule())
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    expect(escapeStackSize()).toBe(0)
  })

  it('1.14：Esc 经 Esc 栈关闭，并把焦点还给胶囊', () => {
    seedTwo()
    render(<TabBar />)
    openInbox()
    expect(document.activeElement).toBe(listbox())
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    expect(document.activeElement).toBe(capsule())
    expect(escapeStackSize()).toBe(0)
  })

  it('点外部关闭，且不把焦点抢回胶囊（点终端时焦点应留给终端）', () => {
    seedTwo()
    render(<TabBar />)
    openInbox()
    const outside = document.createElement('button')
    outside.setAttribute('data-outside', '')
    document.body.appendChild(outside)
    fireEvent.mouseDown(outside)
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    expect(document.activeElement).not.toBe(capsule())
    outside.remove()
  })

  it('点浮层内部、点胶囊（触发器）都不算「外部」', () => {
    seedTwo()
    render(<TabBar />)
    const dialog = openInbox()
    fireEvent.mouseDown(within(dialog).getByText('待处理'))
    fireEvent.mouseDown(rows()[0] as HTMLElement)
    fireEvent.mouseDown(capsule())
    expect(useAppStore.getState().inboxOpen).toBe(true)
  })

  it('1.15：SSH 视图下收件箱不展开（即便 inboxOpen 为真），也不占 Esc 栈', () => {
    seedTwo({ inboxOpen: true, sshConsoleCid: null, sshActive: true })
    render(<TabBar />)
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    expect(escapeStackSize()).toBe(0)
  })

  it('宿主卸载（浮层还开着时 TabBar 被卸掉）：不抛错，Esc 栈里不留幽灵记录', () => {
    seedTwo()
    const { unmount } = render(<TabBar />)
    openInbox()
    expect(escapeStackSize()).toBe(1)
    expect(() => unmount()).not.toThrow()
    expect(escapeStackSize()).toBe(0)
    expect(document.querySelector('[data-testid="attention-inbox"]')).toBeNull()
  })
})

describe('行内容（1.8：只含任务名、项目名、事件种类、等待时长、问题数）', () => {
  it('整行文本严格等于白名单字段的拼接——没有问题原文 / 命令 / 摘要，也没有任务记录里的其它字段', () => {
    seedTwo()
    render(<TabBar />)
    const dialog = openInbox()
    const [r1, r2] = rows() as [HTMLElement, HTMLElement]
    expect(r1.querySelector('.inbox-name')?.textContent).toBe('接口联调 · Alpha')
    expect(r1.querySelector('.inbox-kind')?.textContent).toBe('权限确认')
    expect(r1.querySelector('.inbox-wait')?.textContent).toBe('已等 3 小时')
    // 行里除了这三段只剩状态点（无文字）：整行文本 = 三段拼接
    expect(r1.textContent).toBe('接口联调 · Alpha权限确认已等 3 小时')
    expect(r2.textContent).toBe('核对接口 · Beta提问或计划已等 5 分')
    // 待答复形状复用 TaskStatusDot
    expect(r1.querySelector('.status-dot')?.getAttribute('data-visual')).toBe('awaiting')
    // 任务记录的其它字段（cwd 等）不出现在浮层任何位置
    expect(dialog.textContent).not.toContain('private')
    expect(dialog.textContent).not.toContain('D:\\')
  })

  it('种类映射：permission → 权限确认；question / plan → 提问或计划；form → 表单；多种并存并列显示（同一文案去重）', () => {
    const t = (id: string): TaskRecord => running(id, 'pa', id)
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [t('k1'), t('k2'), t('k3'), t('k4'), t('k5')],
      activityMap: { k1: 'awaiting', k2: 'awaiting', k3: 'awaiting', k4: 'awaiting', k5: 'awaiting' },
      attention: {
        k1: entry(NOW - MIN, ['permission']),
        k2: entry(NOW - MIN, ['question']),
        k3: entry(NOW - MIN, ['plan']),
        k4: entry(NOW - MIN, ['form']),
        k5: entry(NOW - MIN, ['permission', 'form', 'question', 'plan'])
      }
    })
    render(<TabBar />)
    openInbox()
    const kindsOf = (id: string): string | undefined =>
      rows()
        .find((r) => r.getAttribute('data-inbox-task-id') === id)
        ?.querySelector('.inbox-kind')?.textContent
    expect(kindsOf('k1')).toBe('权限确认')
    expect(kindsOf('k2')).toBe('提问或计划')
    expect(kindsOf('k3')).toBe('提问或计划')
    expect(kindsOf('k4')).toBe('表单')
    expect(kindsOf('k5')).toBe('权限确认 · 表单 · 提问或计划')
  })

  it('等待时长按 firstAt：≥ 1 小时 / ≥ 1 分钟 / 不足 1 分钟三种文案；边界值；无效时刻不显示', () => {
    const specs: Array<[string, number]> = [
      ['h3', NOW - 3 * HOUR - 20 * MIN],
      ['m5', NOW - 5 * MIN - 30_000],
      ['s40', NOW - 40_000],
      ['edgeH', NOW - HOUR],
      ['edgeM', NOW - MIN],
      ['edgeS', NOW - MIN + 1_000],
      ['zero', 0],
      ['future', NOW + 5_000]
    ]
    useAppStore.setState({
      projects: [pAlpha],
      tasks: specs.map(([id]) => running(id, 'pa', id)),
      activityMap: Object.fromEntries(specs.map(([id]) => [id, 'awaiting'])),
      attention: Object.fromEntries(specs.map(([id, at]) => [id, entry(at, ['permission'])]))
    })
    render(<TabBar />)
    openInbox()
    const waitOf = (id: string): string | undefined =>
      rows()
        .find((r) => r.getAttribute('data-inbox-task-id') === id)
        ?.querySelector('.inbox-wait')?.textContent
    expect(waitOf('h3')).toBe('已等 3 小时')
    expect(waitOf('m5')).toBe('已等 5 分')
    expect(waitOf('s40')).toBe('已等 40 秒')
    expect(waitOf('edgeH')).toBe('已等 1 小时')
    expect(waitOf('edgeM')).toBe('已等 1 分')
    expect(waitOf('edgeS')).toBe('已等 59 秒')
    expect(waitOf('zero')).toBe('') // 没有 attention 条目（firstAt=0）：不知道等了多久，不显示
    expect(waitOf('future')).toBe('已等 0 秒') // 时钟略有偏差不显示负数
  })

  it('问题数：episodeQuestions > 1 才显示「N 个问题」', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('q1', 'pa', 'q1'), running('q3', 'pa', 'q3')],
      activityMap: { q1: 'awaiting', q3: 'awaiting' },
      attention: { q1: entry(NOW - MIN, ['question'], 1), q3: entry(NOW - MIN - MIN, ['question'], 3) }
    })
    render(<TabBar />)
    openInbox()
    const kindOf = (id: string): string | undefined =>
      rows()
        .find((r) => r.getAttribute('data-inbox-task-id') === id)
        ?.querySelector('.inbox-kind')?.textContent
    expect(kindOf('q1')).toBe('提问或计划')
    expect(kindOf('q3')).toBe('提问或计划 · 3 个问题')
    expect(screen.getByTestId('attention-inbox').textContent).not.toContain('1 个问题')
  })

  it('行序 = selectPendingTasks 的顺序（firstAt 升序，等得久的在前；无条目的排最前），与胶囊计数一致', () => {
    const tasks = [running('a', 'pa', 'a'), running('b', 'pa', 'b'), running('c', 'pa', 'c'), running('d', 'pa', 'd')]
    useAppStore.setState({
      projects: [pAlpha],
      tasks,
      activityMap: { a: 'awaiting', b: 'awaiting', c: 'awaiting', d: 'awaiting' },
      // c 没有条目（排最前）；a 比 b 等得久
      attention: { a: entry(NOW - HOUR, ['form']), b: entry(NOW - MIN, ['form']), d: entry(NOW - 2 * HOUR, ['form']) }
    })
    render(<TabBar />)
    openInbox()
    expect(rowTaskIds()).toEqual(['c', 'd', 'a', 'b'])
    expect(selectPendingTasks(useAppStore.getState()).map((p) => p.taskId)).toEqual(['c', 'd', 'a', 'b'])
    expect(capsule().querySelector('.tab-cap-n')?.textContent).toBe('4')
  })

  it('挂起任务不出现（「等手机」由横幅独占，1.9 顺延）；离开 awaiting 即移出', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一'), running('t2', 'pa', '二')],
      openTaskIds: ['t1', 't2'],
      activityMap: { t1: 'awaiting', t2: 'awaiting' },
      attention: { t1: entry(NOW - MIN, ['permission']), t2: entry(NOW - MIN, ['permission']) },
      answerPendings: [held('t2')]
    })
    render(<TabBar />)
    openInbox()
    expect(rowTaskIds()).toEqual(['t1'])
    // t1 被答复（活动态离开 awaiting；attention 条目可能还没清）→ 行消失，胶囊归零
    act(() => useAppStore.setState({ activityMap: { t1: 'idle', t2: 'awaiting' } }))
    expect(screen.queryByRole('option')).toBeNull()
    expect(capsule().textContent).toBe('0 待处理')
  })
})

describe('键盘（1.14）', () => {
  it('↑↓ 移动（两端环绕），aria-activedescendant 与 aria-selected 跟随；打开时当前项是首行', () => {
    seedTwo({
      tasks: [running('t1', 'pa', '一'), running('t2', 'pb', '二'), running('t3', 'pa', '三')],
      activityMap: { t1: 'awaiting', t2: 'awaiting', t3: 'awaiting' },
      attention: {
        t1: entry(NOW - 3 * HOUR, ['permission']),
        t2: entry(NOW - 5 * MIN, ['question']),
        t3: entry(NOW - MIN, ['form'])
      }
    })
    render(<TabBar />)
    openInbox()
    expect(activeRowTaskId()).toBe('t1')
    expect(rows().map((r) => r.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
    press('ArrowDown')
    expect(activeRowTaskId()).toBe('t2')
    press('ArrowUp')
    expect(activeRowTaskId()).toBe('t1')
    press('ArrowUp')
    expect(activeRowTaskId()).toBe('t3') // 环绕到末尾
    press('ArrowDown')
    expect(activeRowTaskId()).toBe('t1') // 环绕回首行
    expect(rows().map((r) => r.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
  })

  it('Home / End 到首尾', () => {
    seedTwo({
      tasks: [running('t1', 'pa', '一'), running('t2', 'pb', '二'), running('t3', 'pa', '三')],
      activityMap: { t1: 'awaiting', t2: 'awaiting', t3: 'awaiting' },
      attention: {
        t1: entry(NOW - 3 * HOUR, ['permission']),
        t2: entry(NOW - 5 * MIN, ['question']),
        t3: entry(NOW - MIN, ['form'])
      }
    })
    render(<TabBar />)
    openInbox()
    press('End')
    expect(activeRowTaskId()).toBe('t3')
    press('Home')
    expect(activeRowTaskId()).toBe('t1')
  })

  it('Enter 前往：调 focusTaskFromNotice(当前行任务)——开 tab、切过去、关收件箱、请求聚焦终端；焦点回胶囊（终端聚焦由装配层做）', () => {
    const spy = vi.spyOn(useAppStore.getState(), 'focusTaskFromNotice')
    seedTwo()
    render(<TabBar />)
    openInbox()
    press('ArrowDown')
    press('Enter')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('t2')
    const s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t2')
    expect(s.openTaskIds).toEqual(['t2'])
    expect(s.inboxOpen).toBe(false)
    expect(s.terminalFocusTick).toBe(1)
    expect(screen.queryByTestId('attention-inbox')).toBeNull()
    expect(document.activeElement).toBe(capsule())
    expect(escapeStackSize()).toBe(0)
  })

  it('鼠标：点行同样前往；在列表上按鼠标不夺焦（之后键盘照常可用）；悬停即高亮', () => {
    const spy = vi.spyOn(useAppStore.getState(), 'focusTaskFromNotice')
    seedTwo()
    render(<TabBar />)
    openInbox()
    const second = rows()[1] as HTMLElement
    fireEvent.mouseEnter(second)
    expect(activeRowTaskId()).toBe('t2')
    fireEvent.mouseDown(second)
    expect(document.activeElement).toBe(listbox()) // 列表不夺焦
    fireEvent.click(second)
    expect(spy).toHaveBeenCalledWith('t2')
    expect(useAppStore.getState().inboxOpen).toBe(false)
  })

  it('Tab / Shift+Tab 不把焦点带出浮层（当作上 / 下移动）', () => {
    seedTwo()
    render(<TabBar />)
    openInbox()
    press('Tab')
    expect(document.activeElement).toBe(listbox())
    expect(activeRowTaskId()).toBe('t2')
    press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(listbox())
    expect(activeRowTaskId()).toBe('t1')
  })

  it('当前行被答复后消失：高亮落到仍在的首行，焦点不丢', () => {
    seedTwo()
    render(<TabBar />)
    openInbox()
    press('ArrowDown')
    expect(activeRowTaskId()).toBe('t2')
    act(() => useAppStore.setState({ activityMap: { t1: 'awaiting', t2: 'idle' } }))
    expect(rowTaskIds()).toEqual(['t1'])
    expect(activeRowTaskId()).toBe('t1')
    expect(document.activeElement).toBe(listbox())
  })
})

describe('空态（派生集瞬变为空时不留死路）', () => {
  it('打开时就没有待处理：attention.empty + 只留 hintClose；没有 option；方向键 / Enter 不动作；Esc 可关并还原焦点', () => {
    useAppStore.setState({ projects: [pAlpha], tasks: [running('t1', 'pa', '一')], openTaskIds: ['t1'], activeTaskId: 't1' })
    render(<TabBar />)
    const dialog = openInbox()
    expect(screen.getByTestId('attention-inbox-empty').textContent).toBe('没有等你答复的任务')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.queryByRole('listbox')).toBeNull()
    const foot = dialog.querySelector('.inbox-foot') as HTMLElement
    expect(foot.textContent).toBe('Esc 关闭')
    expect(foot.textContent).not.toContain('选择')
    expect(foot.textContent).not.toContain('前往')
    expect(dialog.textContent).not.toContain('0 个任务等你答复') // 空态不显示「0 个任务等你答复」
    // 焦点在浮层本体上（Esc 经 document 监听仍可达）
    expect(document.activeElement).toBe(dialog)
    expect(() => {
      fireEvent.keyDown(dialog, { key: 'ArrowDown' })
      fireEvent.keyDown(dialog, { key: 'Enter' })
      fireEvent.keyDown(dialog, { key: 'Home' })
    }).not.toThrow()
    expect(useAppStore.getState().inboxOpen).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(document.activeElement).toBe(capsule())
  })

  it('打开后最后一条被答复：切到空态、焦点不落到 body、Esc 仍能关', () => {
    useAppStore.setState({
      projects: [pAlpha],
      tasks: [running('t1', 'pa', '一')],
      activityMap: { t1: 'awaiting' },
      attention: { t1: entry(NOW - MIN, ['permission']) }
    })
    render(<TabBar />)
    openInbox()
    expect(rows()).toHaveLength(1)
    act(() => useAppStore.setState({ activityMap: { t1: 'idle' } }))
    expect(screen.getByTestId('attention-inbox-empty').textContent).toBe('没有等你答复的任务')
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(screen.getByTestId('attention-inbox'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(document.activeElement).toBe(capsule())
  })
})

describe('「已等」随时间走（6.9：共享时钟，浮层开着才订阅）', () => {
  it('每秒重算；关闭后不再占定时器', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      useAppStore.setState({
        projects: [pAlpha],
        tasks: [running('t1', 'pa', '一')],
        activityMap: { t1: 'awaiting' },
        attention: { t1: entry(NOW - 40_000, ['permission']) }
      })
      render(<TabBar />)
      expect(clockBucketCount()).toBe(0) // 没开收件箱：不起定时器
      openInbox()
      expect(rows()[0]?.querySelector('.inbox-wait')?.textContent).toBe('已等 40 秒')
      expect(clockBucketCount()).toBe(1)
      vi.mocked(Date.now).mockReturnValue(NOW + 25_000)
      act(() => {
        vi.advanceTimersByTime(25_000)
      })
      expect(rows()[0]?.querySelector('.inbox-wait')?.textContent).toBe('已等 1 分')
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByTestId('attention-inbox')).toBeNull()
      expect(clockBucketCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('隔离（5.4）', () => {
  it('收件箱里的子组件抛错：只塌收件箱（给「重试」）；胶囊区与 tab 不受影响；Esc 仍能关', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.dot = true
      // 只炸 tp（待处理、没开 tab）那一行的状态点；t1 的 tab 照常渲染
      useAppStore.setState({
        projects: [pAlpha],
        tasks: [running('t1', 'pa', '一'), running('tp', 'pa', '等着')],
        openTaskIds: ['t1'],
        activeTaskId: 't1',
        activityMap: { tp: 'awaiting' },
        attention: { tp: entry(NOW - MIN, ['permission']) }
      })
      render(<TabBar />)
      fireEvent.click(capsule())
      const fallback = screen.getByTestId('surface-boundary')
      expect(fallback.textContent).toContain('boom in inbox')
      expect(screen.queryByTestId('attention-inbox')).toBeNull()
      expect(capsule().textContent).toBe('1 待处理')
      expect(document.querySelectorAll('[role="tab"]').length).toBe(1)
      expect(escapeStackSize()).toBe(1) // 仍在 Esc 栈里
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(useAppStore.getState().inboxOpen).toBe(false)
      expect(escapeStackSize()).toBe(0)
      // 故障消失后重开即恢复
      bomb.dot = false
      fireEvent.click(capsule())
      expect(screen.getByTestId('attention-inbox')).toBeTruthy()
      expect(screen.queryByTestId('surface-boundary')).toBeNull()
    } finally {
      silence.mockRestore()
    }
  })
})

// ── 样式契约（jsdom 不加载 CSS：fs 直读源文本）────────────────────────────

/** 读样式表并剥掉注释（注释里的层级 / 尺寸说明不算规则本体） */
function readShellCss(): string {
  const rel = join(dirname(fileURLToPath(import.meta.url)), 'styles', 'tabbar-shell.css')
  return readFileSync(rel, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('tabbar-shell.css 的收件箱样式（fs 直读）', () => {
  it('契约 C-13：浮层层级 160、固定定位（经 portal 挂 body）；宽度 400 与 AttentionInbox 的定位计算同一常量', () => {
    const block = /\.inbox\s*\{([^}]*)\}/.exec(readShellCss())?.[1]
    expect(block).toBeDefined()
    expect(block).toMatch(/z-index:\s*160\b/)
    expect(block).toMatch(/position:\s*fixed/)
    expect(block).toMatch(/width:\s*400px/)
  })

  it('视觉隐藏规则同时覆盖读屏文本（.tabbar-live）与连接状态的状态文案（.tab-cap-sr）', () => {
    const block = /\.tabbar-live,\s*\.tab-cap-sr\s*\{([^}]*)\}/.exec(readShellCss())?.[1]
    expect(block).toBeDefined()
    expect(block).toMatch(/clip-path:\s*inset\(50%\)/)
  })
})
