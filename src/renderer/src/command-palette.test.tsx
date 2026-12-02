import './test-setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ConnectionRecord, ProjectRecord, TaskRecord } from '../../shared/types'
import {
  CommandPalette,
  indexPalette,
  resolveGitWorkbenchTarget,
  searchPalette
} from './components/CommandPalette'
import type { PaletteEntry, PaletteLabels, PaletteSource } from './components/CommandPalette'
import { escapeStackSize, resetEscapeStackForTest } from './hooks/escape-stack'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import { useAppStore } from './store'
import type { AttentionEntry } from './store'

/**
 * 「面板内抛错只塌面板」用例的注入口：让面板的子组件（任务行的状态点）在渲染时抛错。
 * 平时是透明转发（不影响其它用例）；只在「子组件抛错」那条用例里 arm。
 * vi.mock 会被提升到文件顶部，所以开关必须经 vi.hoisted 提供。
 */
const bomb = vi.hoisted(() => ({ armed: false }))
vi.mock('./components/TaskStatusDot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/TaskStatusDot')>()
  return {
    ...actual,
    TaskStatusDot: (props: { task: TaskRecord }): ReactElement => {
      if (bomb.armed) throw new Error('boom in palette')
      return actual.TaskStatusDot(props)
    }
  }
})

/**
 * S7a（v2.3.0）：命令面板——索引 / 匹配 / 排序纯函数（确认单 2.8 / 2.9）+ 组件交互
 * （键盘 / Enter 语义 2.10 / Esc 栈与焦点还原 2.12 / 空态 2.11 / 无障碍）。
 * 断言用原生匹配器（本仓库不引 jest-dom）。
 */

/** 三条命令的显示文案（组件里取自 i18n；纯函数只认传入的字符串） */
const LABELS: PaletteLabels = {
  newTask: '新建任务',
  git: '打开 Git 工作台',
  sheet: '快捷键一览',
  term: '打开终端',
  sshTerm: '打开 SSH 终端'
}

const EARLY = '2026-01-01T00:00:00.000Z'
const LATE = '2026-06-01T00:00:00.000Z'

/** 索引所需 store 切片的最小夹具（全部取缺省，再按用例覆写） */
function src(over: Partial<PaletteSource> = {}): PaletteSource {
  return {
    tasks: [],
    projects: [],
    connections: [],
    openTaskIds: [],
    recentTaskIds: [],
    activityMap: {},
    attention: {},
    answerPendings: [],
    selectedProjectId: null,
    activeTaskId: null,
    sshConsoleCid: null,
    sshActive: false,
    gitPanel: null,
    ...over
  }
}

/** 一条 stopped 任务：名字 = id，项目 p1，最近活跃取 EARLY */
function task(id: string, over: Partial<TaskRecord> = {}): TaskRecord {
  return makeTask({
    id,
    projectId: 'p1',
    name: id,
    cwd: `D:\\proj\\${id}`,
    lastActiveAt: EARLY,
    ...over
  })
}

/** 一条 hook 级注意力条目（只有 firstAt 参与排序） */
function att(firstAt: number): AttentionEntry {
  return { firstAt, lastAt: firstAt, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['question'] }
}

function keys(list: readonly PaletteEntry[]): string[] {
  return list.map((e) => e.key)
}

describe('indexPalette / searchPalette（纯函数）', () => {
  it('任务组四档排序：待答复 > 已打开最近使用 > 其余运行中 > 最近活跃（2.9）', () => {
    // 传入顺序刻意与期望顺序无关：不排序的实现过不了
    const tasks = [
      task('idle-old'),
      task('mru-b', { status: 'running' }),
      task('run-old', { status: 'running' }),
      task('pend', { status: 'running' }),
      task('mru-a', { status: 'running' }),
      task('pend2', { status: 'running' }),
      task('run-new', { status: 'running', lastActiveAt: LATE }),
      task('idle-new', { lastActiveAt: LATE })
    ]
    const entries = indexPalette(
      src({
        tasks,
        openTaskIds: ['mru-b', 'mru-a', 'pend'],
        // 'pend' 也在 MRU 且排得很靠前——「待答复」档仍优先于 MRU
        recentTaskIds: ['mru-a', 'pend', 'mru-b'],
        activityMap: { pend: 'awaiting', pend2: 'awaiting' },
        // 待答复档内按等待起点升序：pend2 等得更久，排最前
        attention: { pend: att(500), pend2: att(100) }
      }),
      LABELS
    )
    const tasksOut = searchPalette(entries, '').filter((e) => e.group === 'tasks')
    expect(keys(tasksOut)).toEqual([
      'task:pend2',
      'task:pend',
      'task:mru-a',
      'task:mru-b',
      'task:run-new',
      'task:run-old',
      'task:idle-new',
      'task:idle-old'
    ])
  })

  it('档位边界：已打开但不在 MRU 的任务按状态归档；MRU 里未打开 / 已删的 id 不进「已打开最近使用」', () => {
    const entries = indexPalette(
      src({
        tasks: [
          task('stopped-open', { status: 'stopped' }),
          task('running-open', { status: 'running' }),
          task('running-closed', { status: 'running', lastActiveAt: LATE }),
          task('running-nomru', { status: 'running' })
        ],
        openTaskIds: ['stopped-open', 'running-open', 'running-nomru'],
        recentTaskIds: ['ghost', 'running-closed', 'running-open']
      }),
      LABELS
    )
    expect(keys(searchPalette(entries, '').filter((e) => e.group === 'tasks'))).toEqual([
      'task:running-open', // 已打开 ∧ 在 MRU → 第 2 档
      'task:running-closed', // MRU 里有它但 tab 没开 → 不算「已打开最近使用」；运行中 → 第 3 档（最近活跃在前）
      'task:running-nomru', // 已打开但不在 MRU → 第 3 档
      'task:stopped-open' // 已打开但不在 MRU、非运行中 → 第 4 档
    ])
  })

  it('挂起任务（answerPendings 含该任务）不算待答复——与 selectPendingTasks 同口径', () => {
    const entries = indexPalette(
      src({
        tasks: [task('held', { status: 'running' }), task('free', { status: 'running' })],
        activityMap: { held: 'awaiting', free: 'awaiting' },
        answerPendings: [
          {
            pending: {
              pendingId: 'pd-held',
              taskId: 'held',
              event: 'PermissionRequest',
              kind: 'permission',
              taskName: 'held',
              questions: []
            }
          }
        ]
      }),
      LABELS
    )
    expect(keys(searchPalette(entries, '').filter((e) => e.group === 'tasks'))).toEqual([
      'task:free', // 待答复档
      'task:held' // 落到「其余运行中」
    ])
  })

  it('分组顺序：任务 → 项目 → SSH 连接 → 命令', () => {
    const entries = indexPalette(
      src({
        tasks: [task('t1')],
        projects: [makeProject({ id: 'p1', name: 'P1' })],
        connections: [makeConnection({ id: 'c1', name: 'C1' })],
        selectedProjectId: 'p1'
      }),
      LABELS
    )
    const out = searchPalette(entries, '')
    expect(keys(out)).toEqual([
      'task:t1',
      'project:p1',
      'connection:c1',
      'command:newTask',
      'command:git',
      'command:sheet',
      'command:term',
      'command:sshterm'
    ])
    expect(out.map((e) => e.group)).toEqual([
      'tasks',
      'projects',
      'connections',
      'commands',
      'commands',
      'commands',
      'commands',
      'commands'
    ])
  })

  it('大小写不敏感的子串匹配；七个白名单字段各自可命中', () => {
    const entries = indexPalette(
      src({
        tasks: [task('t1', { name: 'Login Page', cwd: 'D:\\work\\AuthService' })],
        projects: [makeProject({ id: 'p1', name: 'login-service' })],
        connections: [
          makeConnection({ id: 'c1', name: '跳板机', host: '203.0.113.8', user: 'Deploy' }),
          { ...makeConnection({ id: 'c2', name: '另一台', host: '203.0.113.9', user: 'dev' }), group: 'prod' }
        ]
      }),
      LABELS
    )
    expect(keys(searchPalette(entries, 'LOGIN'))).toEqual(['task:t1', 'project:p1']) // 任务名 + 项目名
    expect(keys(searchPalette(entries, 'authservice'))).toEqual(['task:t1']) // cwd
    expect(keys(searchPalette(entries, '203.0.113.9'))).toEqual(['connection:c2']) // host
    expect(keys(searchPalette(entries, 'deploy'))).toEqual(['connection:c1']) // user
    expect(keys(searchPalette(entries, 'PROD'))).toEqual(['connection:c2']) // 分组
    expect(keys(searchPalette(entries, '跳板'))).toEqual(['connection:c1']) // 连接名
  })

  it('前缀命中排在子串命中前（同组同档）；档位优先于匹配质量', () => {
    const entries = indexPalette(
      src({
        tasks: [
          task('api-server'), // 子串命中，自然序靠前
          task('server-ui'), // 前缀命中，自然序靠后
          task('x-ser-pending', { status: 'running' }) // 待答复档的子串命中
        ],
        activityMap: { 'x-ser-pending': 'awaiting' }
      }),
      LABELS
    )
    expect(keys(searchPalette(entries, 'ser').filter((e) => e.group === 'tasks'))).toEqual([
      'task:x-ser-pending', // 档位优先：待答复哪怕只是子串命中也最前
      'task:server-ui', // 同档内：前缀命中先于子串命中
      'task:api-server'
    ])
  })

  it('输入以 > 开头 → 只看命令组；> 后的词按命令名过滤；首尾空白不影响', () => {
    const entries = indexPalette(
      src({
        tasks: [task('git-task')],
        projects: [makeProject({ id: 'p1', name: 'git-proj', isGit: true })],
        connections: [makeConnection({ id: 'c1', name: 'git-host' })],
        selectedProjectId: 'p1'
      }),
      LABELS
    )
    expect(keys(searchPalette(entries, '>'))).toEqual(['command:newTask', 'command:git', 'command:sheet', 'command:term', 'command:sshterm'])
    expect(keys(searchPalette(entries, '>git'))).toEqual(['command:git'])
    expect(keys(searchPalette(entries, '  >  git '))).toEqual(['command:git'])
    expect(searchPalette(entries, '>没有这条命令')).toEqual([])
    // 不带 > 时命令参与混合匹配：与任务 / 项目 / 连接同列
    expect(keys(searchPalette(entries, 'git'))).toEqual([
      'task:git-task',
      'project:p1',
      'connection:c1',
      'command:git'
    ])
  })

  it('索引白名单（2.8）：只有七个字段进索引；白名单外字段含查询词也不匹配', () => {
    // 占位数据：白名单外字段（会话 ID / 模型 / provider / 目录 / 密码 / 指纹…）全部塞进查询词
    const leaked: TaskRecord = {
      ...task('t1', { name: 'alpha', cwd: 'D:\\safe' }),
      sessionId: 'needle-session',
      model: 'needle-model',
      providerId: 'needle-provider',
      worktreePath: 'D:\\needle-wt',
      createdAt: 'needle-date'
    }
    const project: ProjectRecord = {
      ...makeProject({ id: 'p1', name: 'beta', dir: 'D:\\needle-dir' }),
      connectionId: 'needle-conn'
    }
    const conn: ConnectionRecord = {
      ...makeConnection({ id: 'c1', name: 'gamma', host: '203.0.113.1', user: 'dev' }),
      password: 'needle-pw',
      passwordEncrypted: 'needle-enc',
      keyPath: 'C:\\keys\\needle',
      lastHostKeyFingerprint: 'SHA256:needle',
      kind: 'ssh'
    }
    const entries = indexPalette(src({ tasks: [leaked], projects: [project], connections: [conn] }), LABELS)
    expect(searchPalette(entries, 'needle')).toEqual([])
    // 结构证据：每个条目进索引的字段恰为白名单字段的值（已转小写）
    expect(entries.map((e) => [e.key, e.fields])).toEqual([
      ['task:t1', ['alpha', 'd:\\safe']],
      ['project:p1', ['beta']],
      ['connection:c1', ['gamma', '203.0.113.1', 'dev']],
      ['command:newTask', ['新建任务']],
      ['command:git', ['打开 git 工作台']],
      ['command:sheet', ['快捷键一览']],
      ['command:term', ['打开终端']],
      ['command:sshterm', ['打开 ssh 终端']]
    ])
    // 正向对照：同一个查询词放进白名单字段（任务名）就能命中——上面的空结果不是查询失灵
    const hit = indexPalette(src({ tasks: [task('t2', { name: 'needle-alpha' })] }), LABELS)
    expect(keys(searchPalette(hit, 'needle'))).toEqual(['task:t2'])
  })

  it('连接的可选字段缺省不参与匹配（无分组时搜分组名不中）', () => {
    const entries = indexPalette(
      src({ connections: [{ ...makeConnection({ id: 'c1', name: 'C1' }), group: 'prod' }, makeConnection({ id: 'c2', name: 'C2' })] }),
      LABELS
    )
    expect(keys(searchPalette(entries, 'prod'))).toEqual(['connection:c1'])
  })

  it('「新建任务」：sshActive 时不列出；无选中项目时 disabled；有选中项目时可用并显示项目名', () => {
    const projects = [makeProject({ id: 'p1', name: 'P1' })]
    const inSsh = indexPalette(src({ sshActive: true, projects, selectedProjectId: 'p1' }), LABELS)
    expect(keys(searchPalette(inSsh, '>'))).toEqual(['command:git', 'command:sheet', 'command:term', 'command:sshterm'])
    const noSel = searchPalette(indexPalette(src({ projects }), LABELS), '>')
    expect(noSel[0]?.key).toBe('command:newTask')
    expect(noSel[0]?.disabled).toBe(true)
    const withSel = searchPalette(indexPalette(src({ projects, selectedProjectId: 'p1' }), LABELS), '>')
    expect(withSel[0]?.disabled).toBe(false)
    expect(withSel[0]?.detail).toBe('P1')
  })

  it('「Git 工作台」目标与 App.tsx 快捷键 / 右缘竖条同一解析：已开面板项目 → 当前前台任务项目 → 选中项目 → 首个 git 项目；都没有则 disabled', () => {
    const projects = [
      makeProject({ id: 'plain', name: 'Plain', isGit: false }),
      makeProject({ id: 'gita', name: 'GitA', isGit: true }),
      makeProject({ id: 'gitb', name: 'GitB', isGit: true })
    ]
    // 任务上下文优先（2026-11-30 真机验收更正：旧实现只看侧栏选中，真机打开了错误的仓库）
    const tasks = [makeTask({ id: 't1', projectId: 'gitb' })]
    expect(resolveGitWorkbenchTarget(src({ projects, tasks, activeTaskId: 't1', selectedProjectId: 'gita' }))).toBe('gitb')
    expect(resolveGitWorkbenchTarget(src({ projects, selectedProjectId: 'gita' }))).toBe('gita')
    expect(resolveGitWorkbenchTarget(src({ projects, selectedProjectId: 'plain' }))).toBe('gita')
    expect(resolveGitWorkbenchTarget(src({ projects }))).toBe('gita')
    expect(resolveGitWorkbenchTarget(src({ projects, gitPanel: { projectId: 'zzz' } }))).toBe('zzz')
    expect(resolveGitWorkbenchTarget(src({ projects: [makeProject({ id: 'n1', isGit: false })] }))).toBeNull()
    expect(resolveGitWorkbenchTarget(src({}))).toBeNull()
    const none = searchPalette(indexPalette(src({}), LABELS), '>')
    expect(none.map((e) => [e.key, e.disabled])).toEqual([
      ['command:newTask', true],
      ['command:git', true],
      ['command:sheet', false],
      ['command:term', true],
      ['command:sshterm', true]
    ])
  })
})

// ── 组件 ──────────────────────────────────────────────────────────────────

type StorePatch = Partial<ReturnType<typeof useAppStore.getState>>

/**
 * 每个用例前复位本文件触达的字段（store 是模块级单例，setState 只做浅合并；照 attention-store.test）。
 * 注意：openTaskAutoResume 带 2 秒节流表（模块级、跨用例存活）——断言 resumeTask 的用例各用自己的
 * 已停止任务 id，复用同一 id 会被节流成「未调用」的假红。
 */
beforeEach(() => {
  resetEscapeStackForTest()
  installCwbMock()
  useAppStore.setState({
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
    newTaskRequest: null,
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
  })
})

afterEach(() => {
  cleanup()
  resetEscapeStackForTest()
  vi.restoreAllMocks()
  document.querySelectorAll('[data-palette-trigger]').forEach((n) => n.remove())
})

/** 标准场景：一个本地项目 P1（已选中）+ 面板打开；再按用例覆写 */
function seed(over: StorePatch = {}): void {
  useAppStore.setState({
    projects: [makeProject({ id: 'p1', name: 'P1', dir: 'D:\\p1' })],
    selectedProjectId: 'p1',
    paletteOpen: true,
    ...over
  })
}

// 最近活跃统一钉死：工厂缺省取「现在」，同毫秒内先后创建会让最近活跃排序不确定
function stopped(id: string, name = id): TaskRecord {
  return makeTask({ id, projectId: 'p1', name, status: 'stopped', lastActiveAt: EARLY })
}

function running(id: string, name = id): TaskRecord {
  return makeTask({ id, projectId: 'p1', name, status: 'running', lastActiveAt: EARLY })
}

function renderPalette(): HTMLInputElement {
  render(<CommandPalette />)
  return screen.getByRole('combobox') as HTMLInputElement
}

/** 关闭后重新打开（面板每次打开都从空输入开始） */
function reopen(): HTMLInputElement {
  act(() => useAppStore.setState({ paletteOpen: true }))
  return screen.getByRole('combobox') as HTMLInputElement
}

function typeQuery(text: string): void {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: text } })
}

function press(key: string, init: KeyboardEventInit = {}): void {
  fireEvent.keyDown(screen.getByRole('combobox'), { key, ...init })
}

function optionKeys(): string[] {
  return screen.getAllByRole('option').map((o) => o.dataset.key ?? '')
}

/** aria-activedescendant 指向的那个 option 的 data-key（没有当前项 = null） */
function activeKey(): string | null {
  const id = screen.getByRole('combobox').getAttribute('aria-activedescendant')
  return id === null ? null : (document.getElementById(id)?.dataset.key ?? null)
}

/** 「打开面板前焦点所在」的替身：挂在 body 上并聚焦的按钮 */
function mountFocusedTrigger(): HTMLButtonElement {
  const trigger = document.createElement('button')
  trigger.setAttribute('data-palette-trigger', '')
  document.body.appendChild(trigger)
  trigger.focus()
  return trigger
}

describe('CommandPalette 组件', () => {
  it('受 paletteOpen 控制：关闭时不渲染、不入 Esc 栈；打开后输入框有焦点，角色与 aria 属性齐备', () => {
    useAppStore.setState({ paletteOpen: false })
    render(<CommandPalette />)
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(escapeStackSize()).toBe(0)
    act(() => useAppStore.setState({ paletteOpen: true }))

    const input = screen.getByRole('combobox') as HTMLInputElement
    expect(document.activeElement).toBe(input) // 打开即聚焦输入框
    const dialog = screen.getByTestId('command-palette')
    expect(dialog.getAttribute('role')).toBe('dialog')
    // palette.title 键不存在——可访问名称取占位文案键（任务书：不新增键）
    expect(dialog.getAttribute('aria-label')).toBe('搜索任务、项目、连接或命令；> 只看命令')
    expect(input.getAttribute('aria-expanded')).toBe('true')
    const listId = input.getAttribute('aria-controls')
    expect(listId).not.toBeNull()
    expect(document.getElementById(listId ?? '')?.getAttribute('role')).toBe('listbox')
    expect(escapeStackSize()).toBe(1) // 经 useEscapeClose 入栈——overlayDepth 据此成立

    act(() => useAppStore.setState({ paletteOpen: false }))
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(escapeStackSize()).toBe(0) // 关闭后栈里不留幽灵记录
  })

  it('↑↓ 移动、Home / End 到首尾、两端环绕；aria-activedescendant 与 aria-selected 跟随', () => {
    seed({ tasks: [stopped('t1', 'alpha'), stopped('t2', 'beta'), stopped('t3', 'gamma')] })
    const input = renderPalette()
    expect(optionKeys()).toEqual([
      'task:t1',
      'task:t2',
      'task:t3',
      'project:p1',
      'command:newTask',
      'command:git',
      'command:sheet',
      'command:term',
      'command:sshterm'
    ])
    expect(activeKey()).toBe('task:t1') // 默认高亮第一项
    press('ArrowDown')
    expect(activeKey()).toBe('task:t2')
    press('ArrowDown')
    expect(activeKey()).toBe('task:t3')
    press('ArrowUp')
    expect(activeKey()).toBe('task:t2')
    press('End')
    expect(activeKey()).toBe('command:term') // sshterm 无连接=disabled，导航跳过、列表仍可见
    press('ArrowDown')
    expect(activeKey()).toBe('task:t1') // 末端环绕到首
    press('ArrowUp')
    expect(activeKey()).toBe('command:term') // 首端环绕到尾（sshterm disabled 跳过）
    press('Home')
    expect(activeKey()).toBe('task:t1')

    expect(screen.getAllByRole('option').map((o) => o.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
      'false',
      'false',
      'false',
      'false',
      'false',
      'false',
      'false'
    ])
    // aria-activedescendant 指向的元素真实存在，且就是 role=option 的那一项
    const activeId = input.getAttribute('aria-activedescendant')
    expect(activeId).not.toBeNull()
    const active = document.getElementById(activeId ?? '')
    expect(active?.getAttribute('role')).toBe('option')
    expect(active?.dataset.key).toBe('task:t1')
    expect(input.value).toBe('') // 导航键不往输入框里写字
  })

  it('输入即过滤；结果集变化后高亮回到第一项', () => {
    seed({ tasks: [stopped('t1', 'alpha'), stopped('t2', 'beta'), stopped('t3', 'gamma')] })
    renderPalette()
    typeQuery('a')
    // 三条任务名都含 a；项目 P1 与三条命令（新建任务 / 打开 Git 工作台 / 快捷键一览）都不含
    expect(optionKeys()).toEqual(['task:t1', 'task:t2', 'task:t3'])
    press('ArrowDown')
    expect(activeKey()).toBe('task:t2')
    typeQuery('al')
    expect(optionKeys()).toEqual(['task:t1'])
    expect(activeKey()).toBe('task:t1') // 原高亮项已不在结果里 → 回到第一项
  })

  it('Enter：已停止任务 → 等同单击任务行（openTaskAutoResume：开 tab + resumeTask），面板关闭', async () => {
    const api = installCwbMock()
    seed({ tasks: [stopped('stop-a')] })
    renderPalette()
    expect(activeKey()).toBe('task:stop-a')
    press('Enter')
    await act(async () => {}) // R1：先 await 冷回放风险检查，再 resume
    expect(api.resumeTask).toHaveBeenCalledTimes(1)
    expect(api.resumeTask).toHaveBeenCalledWith('stop-a')
    const s = useAppStore.getState()
    expect(s.activeTaskId).toBe('stop-a')
    expect(s.openTaskIds).toEqual(['stop-a'])
    expect(s.paletteOpen).toBe(false)
    expect(screen.queryByTestId('command-palette')).toBeNull()
  })

  it('Enter：运行中任务 → 切过去（置前、退出 Git 前台）且不 resume；同用例内已停止任务作正向对照', async () => {
    const api = installCwbMock()
    seed({
      tasks: [running('run-a'), running('other'), stopped('stop-b')],
      openTaskIds: ['other'],
      activeTaskId: 'other',
      gitPanel: { projectId: 'p1' },
      gitActive: true
    })
    renderPalette()
    expect(optionKeys().slice(0, 3)).toEqual(['task:run-a', 'task:other', 'task:stop-b'])
    press('Enter') // 当前项 = run-a
    let s = useAppStore.getState()
    expect(s.activeTaskId).toBe('run-a')
    expect(s.gitActive).toBe(false)
    expect(s.openTaskIds).toEqual(['other', 'run-a'])
    expect(s.paletteOpen).toBe(false)
    expect(api.resumeTask).not.toHaveBeenCalled()

    // 正向对照：同一条面板路径对已停止任务是会 resume 的——上面的「未调用」不是 spy 失灵
    reopen()
    press('ArrowDown') // run-a（已开且进了 MRU）→ other
    press('ArrowDown') // other → stop-b
    expect(activeKey()).toBe('task:stop-b')
    press('Enter')
    await act(async () => {}) // R1：先 await 冷回放风险检查
    expect(api.resumeTask).toHaveBeenCalledTimes(1)
    expect(api.resumeTask).toHaveBeenCalledWith('stop-b')
    await act(async () => {}) // 冲掉 resumeTaskFlow 落库的异步更新
  })

  it('任务跳转后请求聚焦终端（terminalFocusTick +1，已停止与运行中都算）；项目 / 连接 / 命令类条目不请求', async () => {
    const api = installCwbMock()
    seed({
      tasks: [stopped('focus-stop'), running('focus-run')],
      connections: [makeConnection({ id: 'c1', name: 'C1', host: '203.0.113.8', user: 'dev' })],
      selectedProjectId: null
    })
    const tick = (): number => useAppStore.getState().terminalFocusTick
    const before = tick()

    // 已停止任务 → openTaskAutoResume（会 resume）→ 请求聚焦
    renderPalette()
    typeQuery('focus-stop')
    expect(optionKeys()).toEqual(['task:focus-stop'])
    press('Enter')
    await act(async () => {}) // R1：先 await 冷回放风险检查
    expect(useAppStore.getState().activeTaskId).toBe('focus-stop')
    expect(api.resumeTask).toHaveBeenCalledWith('focus-stop')
    expect(tick()).toBe(before + 1)

    // 运行中任务 → 只切过去（resumeTask 仍只有上面那一次）→ 同样请求聚焦
    reopen()
    typeQuery('focus-run')
    expect(optionKeys()).toEqual(['task:focus-run'])
    press('Enter')
    expect(useAppStore.getState().activeTaskId).toBe('focus-run')
    expect(api.resumeTask).toHaveBeenCalledTimes(1)
    expect(tick()).toBe(before + 2)

    // 项目：不是任务跳转，不请求
    const afterTasks = tick()
    reopen()
    typeQuery('P1')
    expect(optionKeys()).toEqual(['project:p1'])
    press('Enter')
    expect(useAppStore.getState().selectedProjectId).toBe('p1')
    expect(tick()).toBe(afterTasks)

    // 三条命令各执行一次（都断言到各自的落地状态，证明确实执行了），都不请求
    const runEntry = (query: string, key: string): void => {
      reopen()
      typeQuery(query)
      expect(optionKeys()).toEqual([key])
      press('Enter')
    }
    runEntry('>新', 'command:newTask')
    expect(useAppStore.getState().newTaskRequest).toEqual({ projectId: 'p1', tick: 1 })
    runEntry('>git', 'command:git')
    expect(useAppStore.getState().gitPanel).toEqual({ projectId: 'p1' })
    runEntry('快捷', 'command:sheet')
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
    expect(tick()).toBe(afterTasks)

    // 连接：打开 SSH 控制台，不请求
    runEntry('203.0.113.8', 'connection:c1')
    expect(useAppStore.getState().sshConsoleCid).toBe('c1')
    expect(tick()).toBe(afterTasks)
    await act(async () => {}) // 冲掉 resumeTaskFlow / openSshConsole 的异步收尾
  })

  it('Enter：项目 → 选中该项目（selectProject）', () => {
    seed({
      projects: [
        makeProject({ id: 'p1', name: 'P1', dir: 'D:\\p1' }),
        makeProject({ id: 'p2', name: 'beta-service', dir: 'D:\\p2' })
      ],
      selectedProjectId: 'p1'
    })
    renderPalette()
    typeQuery('beta')
    expect(optionKeys()).toEqual(['project:p2'])
    expect(screen.getByRole('option').textContent).toContain('D:\\p2') // 行内显示项目目录
    press('Enter')
    const s = useAppStore.getState()
    expect(s.selectedProjectId).toBe('p2')
    expect(s.paletteOpen).toBe(false)
  })

  it('Enter：SSH 连接 → 打开该连接的 SSH 控制台（与侧栏同一动作 openSshConsole，不带目录）', async () => {
    const api = installCwbMock()
    seed({
      projects: [],
      selectedProjectId: null,
      connections: [makeConnection({ id: 'c1', name: '跳板机', host: '203.0.113.8', user: 'dev' })]
    })
    renderPalette()
    typeQuery('203.0.113.8') // host 命中
    expect(optionKeys()).toEqual(['connection:c1'])
    press('Enter')
    const s = useAppStore.getState()
    expect(s.sshConsoleCid).toBe('c1')
    expect(s.sshActive).toBe(true)
    expect(s.paletteOpen).toBe(false)
    await waitFor(() => expect(api.openSshShell).toHaveBeenCalledTimes(1))
    expect(api.openSshShell).toHaveBeenCalledWith('c1')
  })

  it('命令「新建任务」→ requestNewTask(selectedProjectId)；无选中项目时 disabled；SSH 视图下不列出', () => {
    seed({ selectedProjectId: 'p1' })
    renderPalette()
    typeQuery('>')
    expect(optionKeys()).toEqual(['command:newTask', 'command:git', 'command:sheet', 'command:term', 'command:sshterm'])
    press('Enter')
    expect(useAppStore.getState().newTaskRequest).toEqual({ projectId: 'p1', tick: 1 })
    expect(useAppStore.getState().paletteOpen).toBe(false)

    useAppStore.setState({ selectedProjectId: null })
    reopen()
    typeQuery('>新') // 只剩「新建任务」且不可用
    expect(optionKeys()).toEqual(['command:newTask'])
    expect(screen.getByRole('option').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('combobox').getAttribute('aria-activedescendant')).toBeNull() // 无当前项
    press('Enter')
    expect(useAppStore.getState().paletteOpen).toBe(true) // 不动作、不关
    fireEvent.click(screen.getByRole('option'))
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(useAppStore.getState().newTaskRequest).toEqual({ projectId: 'p1', tick: 1 })

    useAppStore.setState({ sshActive: true })
    reopen()
    typeQuery('>')
    expect(optionKeys()).toEqual(['command:git', 'command:sheet', 'command:term', 'command:sshterm'])
  })

  it('命令「Git 工作台」：未开 → openGitPanel(目标)；已开 → activateGit（不换目标）；无目标 → disabled', () => {
    const plain = makeProject({ id: 'plain', name: 'Plain', isGit: false })
    const gitp = makeProject({ id: 'gitp', name: 'GitP', isGit: true })
    seed({ projects: [plain, gitp], selectedProjectId: null })
    renderPalette()
    typeQuery('>git')
    expect(screen.getByRole('option').textContent).toContain('GitP') // 行内显示将打开的项目
    press('Enter')
    expect(useAppStore.getState().gitPanel).toEqual({ projectId: 'gitp' })
    expect(useAppStore.getState().gitActive).toBe(true)

    // 已开但在后台 → 置前；不按当前选中项目换目标
    useAppStore.setState({ gitActive: false, selectedProjectId: 'plain' })
    reopen()
    typeQuery('>git')
    press('Enter')
    expect(useAppStore.getState().gitActive).toBe(true)
    expect(useAppStore.getState().gitPanel).toEqual({ projectId: 'gitp' })

    // 没有可用目标 → 禁用：唯一结果不可用则无当前项，Enter 不动作
    useAppStore.setState({ gitPanel: null, gitActive: false, projects: [plain], selectedProjectId: null })
    reopen()
    typeQuery('>git')
    expect(screen.getByRole('option').getAttribute('aria-disabled')).toBe('true')
    press('Enter')
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(useAppStore.getState().gitPanel).toBeNull()
  })

  it('命令「快捷键一览」→ 关面板并打开一览', () => {
    seed()
    renderPalette()
    typeQuery('>')
    press('End')
    press('ArrowUp') // End 落 term（sshterm disabled 跳过）；回退一条到 sheet
    expect(activeKey()).toBe('command:sheet')
    press('Enter')
    const s = useAppStore.getState()
    expect(s.paletteOpen).toBe(false)
    expect(s.shortcutSheetOpen).toBe(true)
    expect(escapeStackSize()).toBe(0)
  })

  it('Esc 经 Esc 栈关闭，焦点还原到打开前的元素', () => {
    seed({ tasks: [stopped('t1')] })
    const trigger = mountFocusedTrigger()
    expect(document.activeElement).toBe(trigger)
    const input = renderPalette()
    expect(document.activeElement).toBe(input) // 面板确实抢到了焦点——下面的「还原」才是真动作

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(escapeStackSize()).toBe(0)
  })

  it('执行跳转 / 命令后焦点同样回到打开前的元素', () => {
    seed({ tasks: [running('run-a')] })
    const trigger = mountFocusedTrigger()
    renderPalette()
    expect(document.activeElement).not.toBe(trigger)
    press('Enter') // 跳到 run-a
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(useAppStore.getState().activeTaskId).toBe('run-a')
    expect(document.activeElement).toBe(trigger)

    reopen()
    typeQuery('>')
    press('End')
    press('Enter') // 命令「快捷键一览」
    expect(document.activeElement).toBe(trigger)
  })

  it('打开前的元素已不在文档里：关闭不抛错，也不把焦点塞给游离节点', () => {
    seed({ tasks: [stopped('t1')] })
    const trigger = mountFocusedTrigger()
    renderPalette()
    trigger.remove()
    expect(() => fireEvent.keyDown(document, { key: 'Escape' })).not.toThrow()
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(document.activeElement).toBe(document.body)
  })

  it('输入法组合期：Enter 是「上屏」、方向键在候选词间移动——都不当作面板的执行 / 导航', () => {
    seed({ tasks: [stopped('t1'), stopped('t2')] })
    renderPalette()
    press('Enter', { isComposing: true })
    press('Enter', { keyCode: 229 })
    press('ArrowDown', { isComposing: true })
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(activeKey()).toBe('task:t1') // 高亮没动
    press('Enter') // 组合结束后才是执行
    expect(useAppStore.getState().paletteOpen).toBe(false)
  })

  it('Tab / Shift+Tab 不把焦点带出面板（当作上 / 下移动）', () => {
    seed({ tasks: [stopped('t1'), stopped('t2')] })
    const input = renderPalette()
    press('Tab')
    expect(document.activeElement).toBe(input)
    expect(activeKey()).toBe('task:t2')
    press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(input)
    expect(activeKey()).toBe('task:t1')
  })
})

describe('CommandPalette：空态 / 页脚 / 鼠标 / 隔离', () => {
  it('页脚：三条提示 + 结果数（随过滤变化）；分组标题按 任务 → 项目 → SSH 连接 → 命令；行提示任务 = Enter、其余 = 打开', () => {
    seed({
      tasks: [stopped('t1', 'alpha')],
      connections: [makeConnection({ id: 'c1', name: 'C1', host: '203.0.113.8', user: 'dev' })]
    })
    renderPalette()
    const foot = (): string => document.querySelector('.cpal-foot')?.textContent ?? ''
    expect(foot()).toContain('↑↓ 选择')
    expect(foot()).toContain('Enter 执行')
    expect(foot()).toContain('输入 > 只看命令')
    expect(foot()).toContain('8 条结果') // 1 任务 + 1 项目 + 1 连接 + 5 命令

    const headers = Array.from(document.querySelectorAll('.cpal-group')).map((n) => n.textContent)
    expect(headers).toEqual(['任务', '项目', 'SSH 连接', '命令'])

    const hintOf = (key: string): string | null | undefined =>
      screen.getAllByRole('option').find((o) => o.dataset.key === key)?.querySelector('.cpal-hint')?.textContent
    expect(hintOf('task:t1')).toBe('Enter')
    expect(hintOf('project:p1')).toBe('打开')
    expect(hintOf('connection:c1')).toBe('打开')
    expect(hintOf('command:sheet')).toBe('Enter')

    typeQuery('alpha')
    expect(foot()).toContain('1 条结果')
  })

  it('空结果态（2.11）：无匹配 + 前缀提示 + 可点的「最近使用」；键盘也能直接前往', () => {
    seed({
      tasks: [running('rec-a'), running('rec-b'), running('other')],
      // MRU 顺序即列出顺序；已删任务的 id 被过滤
      recentTaskIds: ['rec-b', 'ghost-id', 'rec-a', 'other']
    })
    renderPalette()
    typeQuery('zzz-没有这一条')
    expect(screen.getByText('无匹配')).toBeTruthy()
    expect(screen.getByText('试试输入项目名、任务名，或 ">" 查看全部命令')).toBeTruthy()
    expect(screen.getByText('最近使用')).toBeTruthy()
    expect(optionKeys()).toEqual(['task:rec-b', 'task:rec-a', 'task:other'])
    expect(activeKey()).toBe('task:rec-b') // 默认高亮第一条最近使用
    expect(document.querySelector('.cpal-foot')?.textContent).toContain('0 条结果') // 结果数按匹配数记

    // 鼠标：点第二条（rec-a）→ 跳过去、面板关闭
    fireEvent.click(screen.getAllByRole('option')[1] as HTMLElement)
    expect(useAppStore.getState().activeTaskId).toBe('rec-a')
    expect(useAppStore.getState().paletteOpen).toBe(false)

    // 键盘：重开后刚才前往的 rec-a 成了最近使用；↑↓ 可选、Enter 前往
    reopen()
    typeQuery('zzz')
    expect(optionKeys()).toEqual(['task:rec-a', 'task:rec-b', 'task:other'])
    expect(activeKey()).toBe('task:rec-a')
    press('ArrowDown')
    expect(activeKey()).toBe('task:rec-b')
    press('Enter')
    expect(useAppStore.getState().activeTaskId).toBe('rec-b')
    expect(useAppStore.getState().paletteOpen).toBe(false)
  })

  it('空结果态的「最近使用」最多列 8 条，最近的在前', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `rec-${i}`)
    seed({ tasks: ids.map((id) => running(id)), recentTaskIds: [...ids].reverse() })
    renderPalette()
    typeQuery('zzz')
    expect(optionKeys()).toEqual([
      'task:rec-11',
      'task:rec-10',
      'task:rec-9',
      'task:rec-8',
      'task:rec-7',
      'task:rec-6',
      'task:rec-5',
      'task:rec-4'
    ])
  })

  it('空结果且没有最近使用：只有标题与提示（不出现「最近使用」）、无 option、无当前项；Enter / 方向键不动作', () => {
    seed()
    renderPalette()
    typeQuery('zzz')
    expect(screen.getByText('无匹配')).toBeTruthy()
    expect(screen.queryByText('最近使用')).toBeNull()
    expect(screen.queryAllByRole('option')).toEqual([])
    expect(screen.getByRole('combobox').getAttribute('aria-activedescendant')).toBeNull()
    press('Enter')
    press('ArrowDown')
    expect(useAppStore.getState().paletteOpen).toBe(true)
  })

  it('鼠标：悬停不高亮禁用项；在列表上按鼠标不抢输入框焦点；点结果项执行；点遮罩关闭', () => {
    seed({ selectedProjectId: null }) // 「新建任务」禁用
    const input = renderPalette()
    typeQuery('>')
    const options = screen.getAllByRole('option')
    fireEvent.mouseEnter(options[0] as HTMLElement)
    expect(activeKey()).toBe('command:git') // 禁用的「新建任务」不成为当前项
    fireEvent.mouseDown(options[2] as HTMLElement)
    expect(document.activeElement).toBe(input) // 列表不夺焦：之后键盘照常可用
    fireEvent.click(options[2] as HTMLElement)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)

    reopen()
    const scrim = document.querySelector('.cpal-scrim')
    expect(scrim).not.toBeNull()
    fireEvent.mouseDown(scrim as HTMLElement)
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(escapeStackSize()).toBe(0)
  })

  it('SSH 视图下选项目：切回开发视图并选中（只换前台，SSH 台留存不断 shell）', () => {
    seed({
      sshActive: true,
      selectedProjectId: null,
      connections: [makeConnection({ id: 'c1' })],
      sshConsoleCid: 'c1',
      sshOpenCids: ['c1']
    })
    renderPalette()
    typeQuery('P1')
    expect(optionKeys()).toEqual(['project:p1'])
    press('Enter')
    const s = useAppStore.getState()
    expect(s.selectedProjectId).toBe('p1')
    expect(s.sshActive).toBe(false)
    expect(s.sshOpenCids).toEqual(['c1'])
    expect(s.paletteOpen).toBe(false)
  })

  it('子组件抛错：只塌面板（给「重试」），遮罩与 Esc 仍可用，面板外的兄弟面不受影响', () => {
    // React 会把被边界捕获的错误打到 console.error——与 error-boundary.test 同样静音
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bomb.armed = true
      seed({ tasks: [stopped('t1', 'alpha')] })
      render(
        <>
          <div data-testid="app-sibling">ok</div>
          <CommandPalette />
        </>
      )
      expect(screen.getByTestId('surface-boundary').textContent).toContain('此面板出错')
      expect(screen.getByTestId('surface-boundary').textContent).toContain('boom in palette')
      expect(screen.queryByTestId('command-palette')).toBeNull() // 面板本体没有渲染出来
      expect(screen.getByTestId('app-sibling')).toBeTruthy()
      expect(document.querySelector('.cpal-scrim')).not.toBeNull() // 遮罩还在
      expect(escapeStackSize()).toBe(1) // 仍在 Esc 栈里：Esc 能关
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(useAppStore.getState().paletteOpen).toBe(false)
      expect(escapeStackSize()).toBe(0)

      // 重开仍是坏的 → 继续降级（注意此时面板本体不会渲染，不能用找 combobox 的 reopen()）；
      // 故障消失后点「重试」恢复面板
      act(() => useAppStore.setState({ paletteOpen: true }))
      expect(screen.getByTestId('surface-boundary')).toBeTruthy()
      expect(screen.queryByRole('combobox')).toBeNull()
      bomb.armed = false
      fireEvent.click(screen.getByTestId('boundary-retry'))
      expect(screen.getByTestId('command-palette')).not.toBeNull()
      expect(screen.getByRole('combobox')).toBeTruthy()
      expect(screen.queryByTestId('surface-boundary')).toBeNull()
    } finally {
      bomb.armed = false
      silence.mockRestore()
    }
  })
})
