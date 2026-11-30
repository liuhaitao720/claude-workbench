import './test-setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  initListeners,
  selectForegroundTask,
  selectPendingTasks,
  selectTabSequence,
  useAppStore
} from './store'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import { pushEscape, resetEscapeStackForTest } from './hooks/escape-stack'
import type {
  AnswerPendingInfo,
  AppSettings,
  AttentionKind,
  TaskAttentionEvent
} from '../../shared/types'

/**
 * S1a（v2.3.0）：renderer store 的注意力状态——落库 / 清理 / 纯派生 / 前台上报 / tab 序列 /
 * 通知落点 / MRU / 桌面提醒开关。只测 store 层（不渲染组件）；写法照 remote-store.test.ts：
 * initListeners() 直接调，捕获的回调数组注入事件。
 */

/** 每个用例前复位本文件触达的字段（store 是模块级单例，setState 只做浅合并） */
beforeEach(() => {
  resetEscapeStackForTest()
  useAppStore.setState({
    projects: [],
    tasks: [],
    selectedProjectId: null,
    openTaskIds: [],
    activeTaskId: null,
    activityMap: {},
    attention: {},
    inboxOpen: false,
    paletteOpen: false,
    shortcutSheetOpen: false,
    overlayDepth: 0,
    recentTaskIds: [],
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
    sshDeadCids: [],
    answerPendings: [],
    connections: [],
    connectionStates: {},
    uiSettings: {}
  })
})

let dispose: (() => void) | null = null
afterEach(() => {
  dispose?.()
  dispose = null
  resetEscapeStackForTest()
})

function running(id: string, projectId = 'p1'): ReturnType<typeof makeTask> {
  return makeTask({ id, projectId, name: id, status: 'running' })
}

/** 一条 hook 级注意力事件（缺省：本段第 1 次、1 个问题、时刻 1000） */
function ev(taskId: string, kind: AttentionKind, over: Partial<TaskAttentionEvent> = {}): TaskAttentionEvent {
  return { taskId, kind, at: 1000, firstAt: 1000, seq: 1, questions: 1, episodeQuestions: 1, ...over }
}

/** 「等手机」挂起条目（answerPendings 的元素；只用到 pending.taskId 做排除判据） */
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

describe('selectPendingTasks：待处理集纯派生（确认单 1.4）', () => {
  it('running ∧ awaiting 入选；attention 条目给出 firstAt / kinds / episodeQuestions', () => {
    useAppStore.setState({
      tasks: [running('t1')],
      activityMap: { t1: 'awaiting' },
      attention: {
        t1: { firstAt: 500, lastAt: 900, seq: 2, questions: 1, episodeQuestions: 3, kinds: ['permission', 'question'] }
      }
    })
    expect(selectPendingTasks(useAppStore.getState())).toEqual([
      { taskId: 't1', firstAt: 500, kinds: ['permission', 'question'], episodeQuestions: 3 }
    ])
  })

  it('已停止 / 已退出任务不入选（activityMap 残留 awaiting 也不算——1.7）', () => {
    useAppStore.setState({
      tasks: [
        makeTask({ id: 's', status: 'stopped' }),
        makeTask({ id: 'x', status: 'exited' }),
        running('r')
      ],
      activityMap: { s: 'awaiting', x: 'awaiting', r: 'awaiting' }
    })
    expect(selectPendingTasks(useAppStore.getState()).map((p) => p.taskId)).toEqual(['r'])
  })

  it('非 awaiting（busy / idle / 无条目）不入选', () => {
    useAppStore.setState({
      tasks: [running('b'), running('i'), running('n'), running('a')],
      activityMap: { b: 'busy', i: 'idle', a: 'awaiting' }
    })
    expect(selectPendingTasks(useAppStore.getState()).map((p) => p.taskId)).toEqual(['a'])
  })

  it('挂起任务不入选（answerPendings 含该任务——确认单 1.9 顺延后的硬口径）', () => {
    useAppStore.setState({
      tasks: [running('a'), running('b')],
      activityMap: { a: 'awaiting', b: 'awaiting' },
      // 对照：a、b 同为 running ∧ awaiting，只有 a 被挂起
      answerPendings: [held('a')]
    })
    expect(selectPendingTasks(useAppStore.getState()).map((p) => p.taskId)).toEqual(['b'])
  })

  it('按 firstAt 升序；无 attention 条目的排最前（firstAt 记 0、kinds 空、episodeQuestions 0）', () => {
    useAppStore.setState({
      // 任务顺序刻意与 firstAt 顺序不同：late 在前、early 在后
      tasks: [running('late'), running('none'), running('early')],
      activityMap: { late: 'awaiting', early: 'awaiting', none: 'awaiting' },
      attention: {
        late: { firstAt: 900, lastAt: 900, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['question'] },
        early: { firstAt: 100, lastAt: 100, seq: 1, questions: 2, episodeQuestions: 2, kinds: ['permission'] }
      }
    })
    expect(selectPendingTasks(useAppStore.getState())).toEqual([
      { taskId: 'none', firstAt: 0, kinds: [], episodeQuestions: 0 },
      { taskId: 'early', firstAt: 100, kinds: ['permission'], episodeQuestions: 2 },
      { taskId: 'late', firstAt: 900, kinds: ['question'], episodeQuestions: 1 }
    ])
  })
})

describe('applyTaskAttention：hook 级事件落库', () => {
  it('upsert：firstAt / lastAt / seq / questions / episodeQuestions 取事件值', () => {
    useAppStore.setState({ tasks: [running('t1')] })
    const store = useAppStore.getState()
    store.applyTaskAttention(
      ev('t1', 'permission', { at: 2_000, firstAt: 1_000, seq: 2, questions: 1, episodeQuestions: 3 })
    )
    expect(useAppStore.getState().attention.t1).toEqual({
      firstAt: 1_000,
      lastAt: 2_000,
      seq: 2,
      questions: 1,
      episodeQuestions: 3,
      kinds: ['permission']
    })
    useAppStore.getState().applyTaskAttention(
      ev('t1', 'question', { at: 3_000, firstAt: 1_000, seq: 3, questions: 2, episodeQuestions: 5 })
    )
    expect(useAppStore.getState().attention.t1).toEqual({
      firstAt: 1_000,
      lastAt: 3_000,
      seq: 3,
      questions: 2,
      episodeQuestions: 5,
      kinds: ['permission', 'question']
    })
  })

  it('kinds 追加去重（保持首次出现顺序）', () => {
    useAppStore.setState({ tasks: [running('t1')] })
    const store = useAppStore.getState()
    for (const kind of ['permission', 'question', 'permission', 'form', 'plan', 'question'] as AttentionKind[]) {
      store.applyTaskAttention(ev('t1', kind, { seq: 2 }))
    }
    expect(useAppStore.getState().attention.t1?.kinds).toEqual(['permission', 'question', 'form', 'plan'])
  })

  it('非 running 忽略：stopped / exited / 不存在的任务不建条目（同事件对 running 任务建条目——对照）', () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 's', status: 'stopped' }), makeTask({ id: 'x', status: 'exited' }), running('r')]
    })
    const store = useAppStore.getState()
    store.applyTaskAttention(ev('s', 'permission'))
    store.applyTaskAttention(ev('x', 'question'))
    store.applyTaskAttention(ev('ghost', 'permission'))
    expect(useAppStore.getState().attention).toEqual({})
    // 对照：同一类事件对 running 任务落库（证明上面不是事件没生效）
    store.applyTaskAttention(ev('r', 'permission'))
    expect(Object.keys(useAppStore.getState().attention)).toEqual(['r'])
  })

  it('stop / stopFailure / exit 删除条目', () => {
    useAppStore.setState({ tasks: [running('a'), running('b'), running('c')] })
    const store = useAppStore.getState()
    for (const id of ['a', 'b', 'c']) store.applyTaskAttention(ev(id, 'permission'))
    expect(Object.keys(useAppStore.getState().attention)).toEqual(['a', 'b', 'c'])
    store.applyTaskAttention(ev('a', 'stop', { firstAt: 0, seq: 0, episodeQuestions: 0 }))
    store.applyTaskAttention(ev('b', 'stopFailure', { firstAt: 0, seq: 0, episodeQuestions: 0 }))
    store.applyTaskAttention(ev('c', 'exit', { firstAt: 0, seq: 0, episodeQuestions: 0 }))
    expect(useAppStore.getState().attention).toEqual({})
  })

  it('applyTaskActivity 离开 awaiting 即删（busy / idle）；仍是 awaiting 时不动既有条目', () => {
    useAppStore.setState({ tasks: [running('t1'), running('t2')] })
    const store = useAppStore.getState()
    store.applyTaskAttention(ev('t1', 'permission'))
    store.applyTaskAttention(ev('t2', 'permission'))
    // 回 awaiting（重发）不删
    store.applyTaskActivity('t1', 'awaiting')
    expect(useAppStore.getState().attention.t1).toBeDefined()
    store.applyTaskActivity('t1', 'busy')
    expect(useAppStore.getState().attention.t1).toBeUndefined()
    store.applyTaskActivity('t2', 'idle')
    expect(useAppStore.getState().attention.t2).toBeUndefined()
    // activityMap 本身照旧落地
    expect(useAppStore.getState().activityMap).toEqual({ t1: 'busy', t2: 'idle' })
  })

  it('换了段（firstAt 变化）kinds 重新起算，不沿用上一段的种类', () => {
    useAppStore.setState({ tasks: [running('t1')] })
    const store = useAppStore.getState()
    store.applyTaskAttention(ev('t1', 'question', { firstAt: 1_000 }))
    // 上一段的结束事件没赶到（任务曾离开 running）：新一段只有权限确认
    store.applyTaskAttention(ev('t1', 'permission', { at: 9_000, firstAt: 8_000 }))
    expect(useAppStore.getState().attention.t1).toEqual({
      firstAt: 8_000,
      lastAt: 9_000,
      seq: 1,
      questions: 1,
      episodeQuestions: 1,
      kinds: ['permission']
    })
  })

  it('任务删除后清理：removeTaskFlow 同步删 attention 与 recentTaskIds', async () => {
    useAppStore.setState({
      tasks: [running('t1'), running('t2')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1',
      attention: { t1: { firstAt: 1, lastAt: 1, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['permission'] } },
      recentTaskIds: ['t1', 't2']
    })
    installCwbMock()
    await useAppStore.getState().removeTaskFlow('t1', { deleteWorktree: false })
    const s = useAppStore.getState()
    expect(s.attention).toEqual({})
    expect(s.recentTaskIds).toEqual(['t2'])
    expect(s.activityMap).toEqual({})
  })

  it('任务删除后清理：removeProjectFlow 级联删该项目任务的 attention 与 recentTaskIds', async () => {
    useAppStore.setState({
      projects: [makeProject({ id: 'pa' }), makeProject({ id: 'pb' })],
      tasks: [running('a1', 'pa'), running('a2', 'pa'), running('b1', 'pb')],
      attention: {
        a1: { firstAt: 1, lastAt: 1, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['plan'] },
        a2: { firstAt: 1, lastAt: 1, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['plan'] },
        b1: { firstAt: 1, lastAt: 1, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['plan'] }
      },
      activityMap: { a1: 'awaiting', b1: 'awaiting' },
      recentTaskIds: ['a1', 'b1', 'a2']
    })
    installCwbMock()
    await useAppStore.getState().removeProjectFlow('pa')
    const s = useAppStore.getState()
    expect(Object.keys(s.attention)).toEqual(['b1'])
    expect(s.recentTaskIds).toEqual(['b1'])
    expect(s.activityMap).toEqual({ b1: 'awaiting' })
  })

  it('移除 Git 工作台所在的项目且 Git 在前台 → gitActive 一并落 false：有 tab 选中、前台上报回到剩余任务（收口评审 V-6）', async () => {
    useAppStore.setState({
      projects: [makeProject({ id: 'pa' }), makeProject({ id: 'pb' })],
      tasks: [running('a1', 'pa'), running('b1', 'pb')],
      openTaskIds: ['a1', 'b1'],
      activeTaskId: 'a1',
      gitPanel: { projectId: 'pa' },
      gitActive: true
    })
    installCwbMock()
    await useAppStore.getState().removeProjectFlow('pa')
    const s = useAppStore.getState()
    expect(s.gitPanel).toBeNull()
    expect(s.gitActive).toBe(false)
    // 终端面板照常可见 → 统一 tab 序列里必须有选中项，前台上报才落得到它（1.21）
    expect(s.activeTaskId).toBe('b1')
    expect(selectTabSequence(s).some((item) => item.kind === 'task' && item.taskId === 'b1')).toBe(true)
    expect(selectForegroundTask(s)).toBe('b1')
  })

  it('任务删除后清理：removeConnectionFlow 级联删该连接下任务的 attention 与 recentTaskIds', async () => {
    const conn = makeConnection({ id: 'c1' })
    const pRemote = makeProject({ id: 'pr', connectionId: 'c1' })
    const pLocal = makeProject({ id: 'pl' })
    useAppStore.setState({
      connections: [conn],
      projects: [pRemote, pLocal],
      tasks: [running('r1', 'pr'), running('l1', 'pl')],
      attention: {
        r1: { firstAt: 1, lastAt: 1, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['form'] },
        l1: { firstAt: 1, lastAt: 1, seq: 1, questions: 1, episodeQuestions: 1, kinds: ['form'] }
      },
      activityMap: { r1: 'awaiting', l1: 'awaiting' },
      recentTaskIds: ['r1', 'l1']
    })
    const api = installCwbMock()
    // 删连接后项目以 listProjects 为准：远程项目 gone
    vi.mocked(api.listProjects).mockResolvedValue([pLocal])
    await useAppStore.getState().removeConnectionFlow('c1')
    const s = useAppStore.getState()
    expect(Object.keys(s.attention)).toEqual(['l1'])
    expect(s.recentTaskIds).toEqual(['l1'])
    expect(s.activityMap).toEqual({ l1: 'awaiting' })
  })
})

describe('selectTabSequence / cycleTab / jumpToTab：统一 tab 序列（确认单 2.4）', () => {
  function reviewOf(projectId: string): NonNullable<ReturnType<typeof useAppStore.getState>['reviewState']> {
    return {
      projectId,
      cwd: `D:\\${projectId}`,
      files: [],
      selectedPath: null,
      detail: null,
      detailLoading: false,
      loading: false,
      error: ''
    }
  }

  /** TabBar 全部形态：3 个已开任务 + Git（面板）+ 两台 SSH（当前台 c1）；前台在 t1 */
  function fullFixture(): void {
    useAppStore.setState({
      projects: [makeProject({ id: 'p1' }), makeProject({ id: 'p2' })],
      tasks: [running('t1'), running('t2'), running('t3')],
      openTaskIds: ['t1', 't2', 't3'],
      activeTaskId: 't1',
      connections: [makeConnection({ id: 'c1' }), makeConnection({ id: 'c2' })],
      gitPanel: { projectId: 'p1' },
      sshOpenCids: ['c1', 'c2'],
      sshConsoleCid: 'c1'
    })
  }

  const seq = (): ReturnType<typeof selectTabSequence> => selectTabSequence(useAppStore.getState())

  it('序列与 TabBar 渲染一致：任务（按打开顺序，过滤 tasks 里已不存在的）→ Git → 每台 SSH 一个', () => {
    fullFixture()
    // openTaskIds 里混一个 tasks 中已不存在的 id：TabBar 不渲染它，序列里也没有
    useAppStore.setState({ openTaskIds: ['t1', 'ghost', 't2', 't3'] })
    expect(seq()).toEqual([
      { kind: 'task', taskId: 't1' },
      { kind: 'task', taskId: 't2' },
      { kind: 'task', taskId: 't3' },
      { kind: 'git' },
      { kind: 'ssh', connectionId: 'c1' },
      { kind: 'ssh', connectionId: 'c2' }
    ])
  })

  it('Git tab 与 SSH 空态的出现条件与 TabBar 一致', () => {
    expect(seq()).toEqual([])
    // 审查视图与 Git 面板共用一个合并 tab：任一非空才出现
    useAppStore.setState({ reviewState: reviewOf('p1') })
    expect(seq()).toEqual([{ kind: 'git' }])
    useAppStore.setState({ reviewState: null, gitPanel: { projectId: 'p1' } })
    expect(seq()).toEqual([{ kind: 'git' }])
    // SSH 零台空态：无台且（cid 非 null 或 SSH 视图在前台）→ 单个占位
    useAppStore.setState({ gitPanel: null, sshConsoleCid: 'c1' })
    expect(seq()).toEqual([{ kind: 'ssh-empty' }])
    useAppStore.setState({ sshConsoleCid: null, sshActive: true })
    expect(seq()).toEqual([{ kind: 'ssh-empty' }])
    // 有台之后每台一个 tab，空态占位不再出现
    useAppStore.setState({ sshOpenCids: ['c1'] })
    expect(seq()).toEqual([{ kind: 'ssh', connectionId: 'c1' }])
  })

  it('cycleTab(+1)：任务 → Git → SSH 各台 → 环绕回第一个任务', () => {
    fullFixture()
    const st = useAppStore.getState()
    st.cycleTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t3')
    useAppStore.getState().cycleTab(1)
    let s = useAppStore.getState()
    expect(s.gitActive).toBe(true)
    expect(s.sshActive).toBe(false)
    useAppStore.getState().cycleTab(1)
    s = useAppStore.getState()
    expect(s.sshActive).toBe(true)
    expect(s.sshConsoleCid).toBe('c1')
    expect(s.gitActive).toBe(false)
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().sshConsoleCid).toBe('c2')
    useAppStore.getState().cycleTab(1)
    s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t1')
    expect(s.sshActive).toBe(false)
    expect(s.gitActive).toBe(false)
  })

  it('cycleTab(-1)：从第一个任务反向环绕到最后一台 SSH', () => {
    fullFixture()
    useAppStore.getState().cycleTab(-1)
    const s = useAppStore.getState()
    expect(s.sshActive).toBe(true)
    expect(s.sshConsoleCid).toBe('c2')
    useAppStore.getState().cycleTab(-1)
    expect(useAppStore.getState().sshConsoleCid).toBe('c1')
  })

  it('当前位置从状态推断：Git 前台 / 审查前台 / SSH 前台各从自己的位置起算', () => {
    fullFixture()
    // Git 前台（activeTaskId 仍是 t1——必须按 Git 的位置走，不是按 t1）
    useAppStore.setState({ gitActive: true })
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().sshConsoleCid).toBe('c1')
    expect(useAppStore.getState().sshActive).toBe(true)

    // 审查前台（与 Git 面板是同一个合并 tab）
    useAppStore.setState({
      reviewState: reviewOf('p1'),
      reviewActive: true,
      gitActive: false,
      sshActive: false
    })
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().sshActive).toBe(true)

    // SSH 前台、当前台是 c2
    useAppStore.setState({ reviewActive: false, sshConsoleCid: 'c2' })
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    expect(useAppStore.getState().sshActive).toBe(false)
    useAppStore.setState({ sshActive: true, sshConsoleCid: 'c2', activeTaskId: 't1' })
    useAppStore.getState().cycleTab(-1)
    expect(useAppStore.getState().sshConsoleCid).toBe('c1')
  })

  it('SSH 零台空态在前台：占位也是序列里的一站', () => {
    useAppStore.setState({
      tasks: [running('t1'), running('t2')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't2',
      sshConsoleCid: null,
      sshActive: true
    })
    expect(seq()).toEqual([
      { kind: 'task', taskId: 't1' },
      { kind: 'task', taskId: 't2' },
      { kind: 'ssh-empty' }
    ])
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    expect(useAppStore.getState().sshActive).toBe(false)
    useAppStore.setState({ sshActive: true })
    useAppStore.getState().cycleTab(-1)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
  })

  it('推断不出当前位置：dir=1 从 0 起，dir=-1 从末尾起', () => {
    fullFixture()
    // 有任务 tab 但 activeTaskId 为空 → 推断不出
    useAppStore.setState({ activeTaskId: null })
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    useAppStore.setState({ activeTaskId: null })
    useAppStore.getState().cycleTab(-1)
    const s = useAppStore.getState()
    expect(s.sshActive).toBe(true)
    expect(s.sshConsoleCid).toBe('c2')
    // SSH 前台但对不上任何一台（有台、无当前台）→ 同样推断不出
    useAppStore.setState({ activeTaskId: null, sshConsoleCid: null, sshActive: true })
    useAppStore.getState().cycleTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    expect(useAppStore.getState().sshActive).toBe(false)
  })

  it('序列长度 < 2 时不动（空序列 / 单 tab）', () => {
    fullFixture()
    useAppStore.setState({ openTaskIds: [], activeTaskId: null, gitPanel: null, sshOpenCids: [], sshConsoleCid: null })
    useAppStore.getState().cycleTab(1)
    expect(seq()).toEqual([])

    useAppStore.setState({ openTaskIds: ['t1'], activeTaskId: 't1' })
    useAppStore.getState().cycleTab(-1)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    useAppStore.setState({ gitPanel: null, openTaskIds: [] })
    useAppStore.setState({ sshConsoleCid: 'c9' })
    useAppStore.getState().cycleTab(1)
    expect(seq()).toEqual([{ kind: 'ssh-empty' }])
  })

  it('jumpToTab：Git tab 的动作与 TabBar onClick 同一分派（reviewState 对得上回审查，否则 Git 面板）', () => {
    fullFixture()
    // 只有 Git 面板 → activateGit
    useAppStore.getState().jumpToTab(3)
    let s = useAppStore.getState()
    expect(s.gitActive).toBe(true)
    expect(s.reviewActive).toBe(false)
    // 审查视图与合并 tab 的项目对得上 → activateReview
    useAppStore.setState({ reviewState: reviewOf('p1'), gitActive: false })
    useAppStore.getState().jumpToTab(3)
    s = useAppStore.getState()
    expect(s.reviewActive).toBe(true)
    expect(s.gitActive).toBe(false)
    // 审查视图是另一个项目的（合并 tab 归 Git 面板的项目）→ activateGit
    useAppStore.setState({ reviewState: reviewOf('p2'), reviewActive: false })
    useAppStore.getState().jumpToTab(3)
    s = useAppStore.getState()
    expect(s.gitActive).toBe(true)
    expect(s.reviewActive).toBe(false)
  })

  it('jumpToTab：任务 → setActive；SSH 台 → activateSshConsoleCid；空态 → activateSshConsole', () => {
    fullFixture()
    useAppStore.getState().jumpToTab(2)
    let s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t3')
    expect(s.gitActive).toBe(false)
    useAppStore.getState().jumpToTab(5)
    s = useAppStore.getState()
    expect(s.sshActive).toBe(true)
    expect(s.sshConsoleCid).toBe('c2')
    // 空态占位：无台、cid 非 null、当前不在 SSH 前台（前台是 t3）→ 必须走 activateSshConsole
    // （走 activateSshConsoleCid('c9') 会因该台不在已开清单而早退，sshActive 不会变 true）
    useAppStore.setState({ sshOpenCids: [], sshConsoleCid: 'c9', sshActive: false })
    expect(seq()).toEqual([
      { kind: 'task', taskId: 't1' },
      { kind: 'task', taskId: 't2' },
      { kind: 'task', taskId: 't3' },
      { kind: 'git' },
      { kind: 'ssh-empty' }
    ])
    useAppStore.getState().jumpToTab(4)
    s = useAppStore.getState()
    expect(s.sshActive).toBe(true)
    expect(s.sshConsoleCid).toBe('c9')
  })

  it('jumpToTab：越界不动；跳到当前位置不动', () => {
    fullFixture()
    // 正向对照：先做一次必须生效的跳转（否则空桩下「不动」断言会假绿）
    useAppStore.getState().jumpToTab(1)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    useAppStore.getState().jumpToTab(-1)
    useAppStore.getState().jumpToTab(6)
    useAppStore.getState().jumpToTab(99)
    let s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t2')
    expect(s.gitActive).toBe(false)
    expect(s.sshActive).toBe(false)
    // 已在 t2，再跳 1：状态不变（不产生多余写入）
    let writes = 0
    const unsub = useAppStore.subscribe(() => {
      writes++
    })
    useAppStore.getState().jumpToTab(1)
    unsub()
    expect(writes).toBe(0)
    s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t2')
  })
})

describe('focusTaskFromNotice：系统通知点击的落点（确认单 1.26 / 1.27）', () => {
  it('null：SSH 视图下退出 SSH（台保留、不断 shell）并打开收件箱', async () => {
    const conn = makeConnection({ id: 'c1' })
    const api = installCwbMock({ connections: [conn] })
    useAppStore.setState({
      connections: [conn],
      tasks: [running('t1')],
      openTaskIds: ['t1'],
      activeTaskId: 't1'
    })
    await useAppStore.getState().openSshConsole('c1')
    expect(useAppStore.getState().sshActive).toBe(true)
    useAppStore.getState().setInboxOpen(false)

    useAppStore.getState().focusTaskFromNotice(null)
    const s = useAppStore.getState()
    expect(s.sshActive).toBe(false)
    expect(s.inboxOpen).toBe(true)
    expect(s.activeTaskId).toBe('t1')
    // 与 TabBar 从 SSH 切回任务同一复位：只换前台，SSH 台留存、shell 不断
    expect(s.sshOpenCids).toEqual(['c1'])
    expect(s.sshConsoleCid).toBe('c1')
    expect(api.closeSshShell).not.toHaveBeenCalled()
  })

  it('null：不在 SSH 视图时只开收件箱，前台不动（Git 前台照旧）', () => {
    installCwbMock()
    useAppStore.setState({ tasks: [running('t1')], openTaskIds: ['t1'], activeTaskId: 't1', gitPanel: { projectId: 'p1' }, gitActive: true })
    useAppStore.getState().focusTaskFromNotice(null)
    const s = useAppStore.getState()
    expect(s.inboxOpen).toBe(true)
    expect(s.gitActive).toBe(true)
    expect(s.activeTaskId).toBe('t1')
  })

  it('未知 id 按 null 处理：不建 tab、不 resume、开收件箱', () => {
    const api = installCwbMock()
    useAppStore.getState().focusTaskFromNotice('ghost')
    const s = useAppStore.getState()
    expect(s.inboxOpen).toBe(true)
    expect(s.openTaskIds).toEqual([])
    expect(s.activeTaskId).toBeNull()
    expect(api.resumeTask).not.toHaveBeenCalled()
  })

  it('已停止任务 → 开 tab、置前，resumeTask 未被调用（1.27：点过去保持停止）', async () => {
    const api = installCwbMock()
    useAppStore.setState({
      tasks: [makeTask({ id: 's1', status: 'stopped' }), makeTask({ id: 'e1', status: 'exited' }), makeTask({ id: 's2', status: 'stopped' })],
      inboxOpen: true
    })
    useAppStore.getState().focusTaskFromNotice('s1')
    let s = useAppStore.getState()
    expect(s.openTaskIds).toEqual(['s1'])
    expect(s.activeTaskId).toBe('s1')
    expect(s.inboxOpen).toBe(false)
    expect(s.sshActive).toBe(false)
    useAppStore.getState().focusTaskFromNotice('e1')
    expect(useAppStore.getState().activeTaskId).toBe('e1')
    expect(useAppStore.getState().tasks.map((t) => t.status)).toEqual(['stopped', 'exited', 'stopped'])
    expect(api.resumeTask).not.toHaveBeenCalled()
    // 正向对照：同样的已停止任务走任务行点击（openTaskAutoResume）是会 resume 的——
    // 证明上面的「未调用」不是 spy 失灵
    useAppStore.getState().openTaskAutoResume('s2')
    await Promise.resolve()
    expect(api.resumeTask).toHaveBeenCalledTimes(1)
    expect(api.resumeTask).toHaveBeenCalledWith('s2')
    s = useAppStore.getState()
    expect(s.openTaskIds).toEqual(['s1', 'e1', 's2'])
  })

  it('运行中且未开的任务 → 开 tab 且不 resume', () => {
    const api = installCwbMock()
    useAppStore.setState({ tasks: [running('r1')] })
    useAppStore.getState().focusTaskFromNotice('r1')
    const s = useAppStore.getState()
    expect(s.openTaskIds).toEqual(['r1'])
    expect(s.activeTaskId).toBe('r1')
    expect(s.inboxOpen).toBe(false)
    expect(api.resumeTask).not.toHaveBeenCalled()
  })

  it('已开 tab 的任务（前台在 Git）→ 只切前台：任务终端置前、Git 退后台、收件箱关闭', () => {
    installCwbMock()
    useAppStore.setState({
      projects: [makeProject({ id: 'p1' })],
      tasks: [running('t1'), running('t2')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1',
      gitPanel: { projectId: 'p1' },
      gitActive: true,
      inboxOpen: true
    })
    useAppStore.getState().focusTaskFromNotice('t2')
    const s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t2')
    expect(s.gitActive).toBe(false)
    expect(s.reviewActive).toBe(false)
    expect(s.sshActive).toBe(false)
    expect(s.inboxOpen).toBe(false)
    expect(s.openTaskIds).toEqual(['t1', 't2'])
    expect(s.gitPanel).toEqual({ projectId: 'p1' }) // Git 面板留存（虚拟 tab 不销毁）
  })

  it('远程任务：连接未建立 → 懒连接；已连接 / 连接中 / 本机任务不调', () => {
    const conn = makeConnection({ id: 'c1' })
    const pRemote = makeProject({ id: 'pr', connectionId: 'c1' })
    const pLocal = makeProject({ id: 'pl' })
    const api = installCwbMock()
    useAppStore.setState({
      connections: [conn],
      projects: [pRemote, pLocal],
      tasks: [running('r1', 'pr'), running('r2', 'pr'), running('l1', 'pl')],
      connectionStates: {}
    })
    // 未连接（无条目）
    useAppStore.getState().focusTaskFromNotice('r1')
    expect(api.connectConnection).toHaveBeenCalledTimes(1)
    expect(api.connectConnection).toHaveBeenCalledWith('c1')

    useAppStore.setState({ connectionStates: { c1: { state: 'connected' } } })
    useAppStore.getState().focusTaskFromNotice('r2')
    expect(api.connectConnection).toHaveBeenCalledTimes(1)

    useAppStore.setState({ connectionStates: { c1: { state: 'connecting' } } })
    useAppStore.getState().focusTaskFromNotice('r2')
    expect(api.connectConnection).toHaveBeenCalledTimes(1)

    // 本机任务：没有连接可补
    useAppStore.setState({ connectionStates: {} })
    useAppStore.getState().focusTaskFromNotice('l1')
    expect(api.connectConnection).toHaveBeenCalledTimes(1)

    // 已开 tab 但连接掉了（offline）：与点任务行同一懒连接段，照样补连
    useAppStore.setState({ connectionStates: { c1: { state: 'offline' } } })
    useAppStore.getState().focusTaskFromNotice('r2')
    expect(api.connectConnection).toHaveBeenCalledTimes(2)
    expect(api.resumeTask).not.toHaveBeenCalled()
  })

  it('有浮层打开时（对话框盖在上面）：单任务通知照常切到该任务，但不把键盘焦点送进被遮住的终端（收口评审 V-1）', () => {
    installCwbMock()
    useAppStore.setState({
      tasks: [running('t1'), running('t2')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1',
      inboxOpen: false,
      overlayDepth: 1
    })
    const tick = useAppStore.getState().terminalFocusTick
    useAppStore.getState().focusTaskFromNotice('t2')
    const s = useAppStore.getState()
    expect(s.activeTaskId).toBe('t2')
    expect(s.inboxOpen).toBe(false)
    expect(s.terminalFocusTick).toBe(tick)
    // 正向对照：浮层关掉后同一动作恢复「切过去并聚焦终端」
    useAppStore.setState({ overlayDepth: 0 })
    useAppStore.getState().focusTaskFromNotice('t1')
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    expect(useAppStore.getState().terminalFocusTick).toBe(tick + 1)
  })

  it('有浮层打开时：合并通知 / 托盘首项不开收件箱——它会开在对话框下面，成为看不见的 Esc 栈顶（收口评审 V-1）', () => {
    installCwbMock()
    useAppStore.setState({ tasks: [running('t1')], openTaskIds: ['t1'], activeTaskId: 't1', inboxOpen: false, overlayDepth: 1 })
    useAppStore.getState().focusTaskFromNotice(null)
    expect(useAppStore.getState().inboxOpen).toBe(false)
    // 正向对照
    useAppStore.setState({ overlayDepth: 0 })
    useAppStore.getState().focusTaskFromNotice(null)
    expect(useAppStore.getState().inboxOpen).toBe(true)
  })

  it('收件箱自身那一层不算遮挡：收件箱开着（Esc 栈深 1）按「前往」照常关收件箱并请求聚焦终端', () => {
    installCwbMock()
    useAppStore.setState({
      tasks: [running('t1'), running('t2')],
      openTaskIds: ['t1', 't2'],
      activeTaskId: 't1',
      inboxOpen: true,
      overlayDepth: 1
    })
    const tick = useAppStore.getState().terminalFocusTick
    useAppStore.getState().focusTaskFromNotice('t2')
    expect(useAppStore.getState().inboxOpen).toBe(false)
    expect(useAppStore.getState().terminalFocusTick).toBe(tick + 1)
  })
})

describe('initListeners：订阅 / overlayDepth / 前台上报（v2.3.0）', () => {
  it('前台上报取值序列（reportForeground 的完整调用序列）', () => {
    const api = installCwbMock()
    dispose = initListeners()
    const calls = vi.mocked(api.reportForeground).mock.calls
    // 初值：订阅建立即发一次，此刻没有前台任务 → null（哪怕是 null 也要发）
    expect(calls).toEqual([[null]])
    useAppStore.setState({ tasks: [running('t1')], openTaskIds: ['t1'], activeTaskId: 't1' })
    expect(calls).toEqual([[null], ['t1']])
    // 打开设置 → null；关闭 → 恢复
    useAppStore.getState().openSettings()
    expect(calls).toEqual([[null], ['t1'], [null]])
    useAppStore.getState().closeSettings()
    expect(calls).toEqual([[null], ['t1'], [null], ['t1']])
    // 模拟一个浮层入栈 → null；出栈 → 恢复
    const pop = pushEscape(() => {})
    expect(calls).toEqual([[null], ['t1'], [null], ['t1'], [null]])
    pop()
    expect(calls).toEqual([[null], ['t1'], [null], ['t1'], [null], ['t1']])
    // 同值不重发：下面每次 set 都会触发订阅，但前台任务没变 → 不产生 IPC
    useAppStore.setState({ inboxOpen: true })
    useAppStore.getState().applyTaskAttention(ev('t1', 'permission'))
    useAppStore.setState({ settingsOpenSection: 'notify' })
    useAppStore.setState({ reviewHint: null })
    expect(calls).toHaveLength(6)
    // Git 前台 / 审查前台 → null；切回任务 → 恢复
    useAppStore.setState({ gitPanel: { projectId: 'p1' }, gitActive: true })
    expect(calls[6]).toEqual([null])
    useAppStore.getState().setActive('t1')
    expect(calls[7]).toEqual(['t1'])
    useAppStore.setState({ reviewActive: true })
    expect(calls[8]).toEqual([null])
    useAppStore.setState({ reviewActive: false })
    expect(calls[9]).toEqual(['t1'])
    // SSH 前台 → null；退出 → 恢复
    useAppStore.setState({ sshActive: true })
    expect(calls[10]).toEqual([null])
    useAppStore.setState({ sshActive: false })
    expect(calls[11]).toEqual(['t1'])
    // 切到别的任务：值变了才发
    useAppStore.setState({ tasks: [running('t1'), running('t2')], openTaskIds: ['t1', 't2'] })
    useAppStore.getState().setActive('t2')
    expect(calls[12]).toEqual(['t2'])
    expect(calls).toHaveLength(13)
    // 清理后退订：之后的变化不再上报
    dispose?.()
    dispose = null
    useAppStore.setState({ activeTaskId: null })
    useAppStore.setState({ sshActive: true })
    expect(calls).toHaveLength(13)
  })

  it('浮层数 > 0 时即便有活动任务也上报 null；两层的与一层同值不重发', () => {
    const api = installCwbMock()
    useAppStore.setState({ tasks: [running('t1')], openTaskIds: ['t1'], activeTaskId: 't1' })
    dispose = initListeners()
    const calls = vi.mocked(api.reportForeground).mock.calls
    expect(calls).toEqual([['t1']])
    const popA = pushEscape(() => {})
    const popB = pushEscape(() => {})
    expect(useAppStore.getState().overlayDepth).toBe(2)
    expect(calls).toEqual([['t1'], [null]]) // 第二层不重发
    popA()
    expect(useAppStore.getState().overlayDepth).toBe(1)
    expect(calls).toHaveLength(2)
    popB()
    expect(calls).toEqual([['t1'], [null], ['t1']])
  })

  it('overlayDepth：initListeners 立即同步一次初值，之后跟随 Esc 栈；清理后退订并复位', () => {
    installCwbMock()
    // init 之前栈里已有一层（initListeners 晚于浮层挂载的路径）→ 初值必须同步成 1
    const popFirst = pushEscape(() => {})
    dispose = initListeners()
    expect(useAppStore.getState().overlayDepth).toBe(1)
    const popSecond = pushEscape(() => {})
    expect(useAppStore.getState().overlayDepth).toBe(2)
    popSecond()
    expect(useAppStore.getState().overlayDepth).toBe(1)
    // 清理：退订 + 复位（栈里那一层还在，但 store 不再留「有浮层」的陈旧值）
    dispose?.()
    dispose = null
    expect(useAppStore.getState().overlayDepth).toBe(0)
    popFirst()
    const popThird = pushEscape(() => {})
    expect(useAppStore.getState().overlayDepth).toBe(0) // 已退订：不再跟随
    popThird()
  })

  it('onTaskAttention → applyTaskAttention；onNotifyOpen → focusTaskFromNotice；onNotifyFailed → notifyFailedNotice', () => {
    const api = installCwbMock()
    dispose = initListeners()
    expect(api.attentionCallbacks.length).toBe(1)
    expect(api.notifyOpenCallbacks.length).toBe(1)
    expect(api.notifyFailedCallbacks.length).toBe(1)
    useAppStore.setState({ tasks: [running('t1')], inboxOpen: true })

    api.attentionCallbacks.forEach((cb) => cb(ev('t1', 'permission', { firstAt: 7_000 })))
    expect(useAppStore.getState().attention.t1?.firstAt).toBe(7_000)

    api.notifyOpenCallbacks.forEach((cb) => cb({ taskId: 't1' }))
    let s = useAppStore.getState()
    expect(s.openTaskIds).toEqual(['t1'])
    expect(s.activeTaskId).toBe('t1')
    expect(s.inboxOpen).toBe(false)
    expect(api.resumeTask).not.toHaveBeenCalled()

    api.notifyFailedCallbacks.forEach((cb) => cb({ taskId: 't1', reason: 'unavailable' }))
    s = useAppStore.getState()
    expect(s.notifyFailedNotice).not.toBeNull()
    expect(s.notifyFailedNotice?.taskId).toBe('t1')
    expect(typeof s.notifyFailedNotice?.at).toBe('number')
    // 清除
    useAppStore.getState().dismissNotifyFailed()
    expect(useAppStore.getState().notifyFailedNotice).toBeNull()
    // 合并通知的失败：taskId=null
    api.notifyFailedCallbacks.forEach((cb) => cb({ taskId: null, reason: 'unavailable' }))
    expect(useAppStore.getState().notifyFailedNotice?.taskId).toBeNull()
    useAppStore.getState().dismissNotifyFailed()
    expect(useAppStore.getState().notifyFailedNotice).toBeNull()
  })

  it('清理函数退订三个新订阅（disposer 各调用一次）', () => {
    // 注：mock 的 disposer 不会把回调移出捕获数组，「退订后事件不再落地」无法靠手动调回调
    // 来验证（那测的是 mock）；此处只断言 disposer 被调用。Esc 栈订阅与前台订阅的退订
    // 效果是真实可验证的，见上面两个用例。
    const api = installCwbMock()
    dispose = initListeners()
    dispose?.()
    dispose = null
    expect(api.attentionDisposer).toHaveBeenCalledTimes(1)
    expect(api.notifyOpenDisposer).toHaveBeenCalledTimes(1)
    expect(api.notifyFailedDisposer).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.onTaskAttention)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.onNotifyOpen)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.onNotifyFailed)).toHaveBeenCalledTimes(1)
  })
})

describe('recentTaskIds：会话内 MRU（命令面板排序用）', () => {
  it('setActive / openTask 前插去重；最近的在最前', () => {
    useAppStore.setState({ tasks: [running('t1'), running('t2'), running('t3')] })
    const st = useAppStore.getState()
    st.setActive('t1')
    st.setActive('t2')
    st.setActive('t3')
    expect(useAppStore.getState().recentTaskIds).toEqual(['t3', 't2', 't1'])
    // 已在列表里：提到最前，不重复
    st.setActive('t2')
    expect(useAppStore.getState().recentTaskIds).toEqual(['t2', 't3', 't1'])
    // openTask（任务行点击 / 通知落点都走它）也算一次使用
    st.openTask('t1')
    expect(useAppStore.getState().recentTaskIds).toEqual(['t1', 't2', 't3'])
    st.openTask('t1')
    expect(useAppStore.getState().recentTaskIds).toEqual(['t1', 't2', 't3'])
  })

  it('上限 20：超出丢最旧', () => {
    const many = Array.from({ length: 25 }, (_, i) => running(`m${i}`))
    useAppStore.setState({ tasks: many })
    const st = useAppStore.getState()
    for (let i = 0; i < 25; i++) st.setActive(`m${i}`)
    const recent = useAppStore.getState().recentTaskIds
    expect(recent).toHaveLength(20)
    expect(recent[0]).toBe('m24') // 最新
    expect(recent[19]).toBe('m5') // 第 20 新
    // 最旧的 5 个（m0..m4）被丢
    expect(recent).not.toContain('m4')
    expect(new Set(recent).size).toBe(20)
  })

  it('createTaskFlow：新建任务即前台 → 入 MRU', async () => {
    const project = makeProject({ id: 'p1' })
    installCwbMock({ projects: [project] })
    useAppStore.setState({ projects: [project], recentTaskIds: ['old'] })
    await useAppStore.getState().createTaskFlow('p1', '新任务', { isolation: 'shared' })
    const s = useAppStore.getState()
    const created = s.tasks[0]?.id
    expect(created).toBeTruthy()
    expect(s.activeTaskId).toBe(created)
    expect(s.recentTaskIds).toEqual([created, 'old'])
  })
})

describe('setDesktopNotify / loadSidebarPrefs：桌面提醒开关往返（确认单 1.17 / 1.19）', () => {
  const DEFAULTS = { awaiting: true, stop: false, stopFailure: true, exit: false }

  it('setDesktopNotify：与当前值合并后写 setAppSettings，并更新 uiSettings.desktopNotify', () => {
    const api = installCwbMock()
    const st = useAppStore.getState()
    st.setDesktopNotify({ stop: true })
    expect(api.setAppSettings).toHaveBeenCalledTimes(1)
    expect(api.setAppSettings).toHaveBeenCalledWith({ desktopNotify: { ...DEFAULTS, stop: true } })
    expect(useAppStore.getState().uiSettings.desktopNotify).toEqual({ ...DEFAULTS, stop: true })
    // 第二次：在当前值基础上再合并（上一次改的不回缺省）
    st.setDesktopNotify({ awaiting: false })
    expect(api.setAppSettings).toHaveBeenLastCalledWith({
      desktopNotify: { awaiting: false, stop: true, stopFailure: true, exit: false }
    })
    expect(useAppStore.getState().uiSettings.desktopNotify).toEqual({
      awaiting: false,
      stop: true,
      stopFailure: true,
      exit: false
    })
    // 非法值逐字段回缺省
    st.setDesktopNotify({ stop: 'yes' as unknown as boolean })
    expect(api.setAppSettings).toHaveBeenLastCalledWith({
      desktopNotify: { awaiting: false, stop: false, stopFailure: true, exit: false }
    })
    expect(useAppStore.getState().uiSettings.desktopNotify).toEqual({
      awaiting: false,
      stop: false,
      stopFailure: true,
      exit: false
    })
  })

  it('往返：setDesktopNotify 写出去的值，loadSidebarPrefs 重读后仍在（uiSettings 被整体替换）', async () => {
    const api = installCwbMock()
    useAppStore.getState().setDesktopNotify({ stop: true, exit: true })
    const written = vi.mocked(api.setAppSettings).mock.calls[0]?.[0].desktopNotify
    expect(written).toEqual({ awaiting: true, stop: true, stopFailure: true, exit: true })
    // 模拟落盘后的读回：getAppSettings 给出刚写出去的值
    vi.mocked(api.getAppSettings).mockResolvedValue({
      closeToTray: true,
      launchAtLogin: false,
      desktopNotify: written
    })
    await useAppStore.getState().loadSidebarPrefs()
    const s = useAppStore.getState()
    expect(s.uiSettings.desktopNotify).toEqual(written)
    // 既有键照旧读回（同一次整体替换里）
    expect(s.uiSettings.sidebarCollapsedPersist).toBe(false)
  })

  it('loadSidebarPrefs：已存的读回；未存 / 字段非法回缺省', async () => {
    const api = installCwbMock({
      appSettings: { desktopNotify: { awaiting: false, stop: true, stopFailure: false, exit: true } }
    })
    await useAppStore.getState().loadSidebarPrefs()
    expect(useAppStore.getState().uiSettings.desktopNotify).toEqual({
      awaiting: false,
      stop: true,
      stopFailure: false,
      exit: true
    })
    // 部分字段非法：非法的回缺省，合法的保留
    vi.mocked(api.getAppSettings).mockResolvedValue({
      closeToTray: true,
      launchAtLogin: false,
      desktopNotify: { awaiting: false, stop: 'x' }
    } as unknown as AppSettings)
    await useAppStore.getState().loadSidebarPrefs()
    expect(useAppStore.getState().uiSettings.desktopNotify).toEqual({ ...DEFAULTS, awaiting: false })
    // 完全未存：缺省
    vi.mocked(api.getAppSettings).mockResolvedValue({ closeToTray: true, launchAtLogin: false })
    await useAppStore.getState().loadSidebarPrefs()
    expect(useAppStore.getState().uiSettings.desktopNotify).toEqual(DEFAULTS)
  })
})
