import './test-setup'
import { beforeEach, describe, expect, it } from 'vitest'
import { translate, type Language, type MessageKey } from '../../shared/i18n'
import {
  SHORTCUTS,
  TERMINAL_FEATURE_ROWS,
  TERMINAL_SHORTCUTS,
  TERMINAL_TAG_KEY,
  dispatchPageShortcut,
  dispatchTerminalShortcut,
  entryById,
  sheetRows
} from './shortcuts'
import { useAppStore } from './store'
import { installCwbMock, makeProject, makeTask } from './test-helpers'

/**
 * S7b（v2.3.0）：应用快捷键注册表 + 两个分发函数（纯函数单测；确认单 2.1 / 2.4 / 2.6 / 2.13）。
 * 断言用原生匹配器（本仓库不引 jest-dom）。
 */

const project = makeProject({ id: 'p1', name: 'P1', isGit: true })
const tasks = ['t1', 't2', 't3'].map((id) => makeTask({ id, projectId: 'p1', name: id, status: 'running' }))

/** 合成 keydown（可取消、会冒泡）——与 xterm 自定义按键处理器 / window 监听收到的是同一种事件 */
const key = (init: KeyboardEventInit): KeyboardEvent =>
  new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })

/**
 * 在 target 上派发 keydown，经 window 冒泡监听调 dispatchPageShortcut（与宿主的接法一致），
 * 返回每次调用的结果。返回空数组 = 事件根本没冒泡到 window。
 */
function press(target: EventTarget, init: KeyboardEventInit): boolean[] {
  const results: boolean[] = []
  const listener = (e: KeyboardEvent): void => {
    results.push(dispatchPageShortcut(e))
  }
  window.addEventListener('keydown', listener)
  try {
    target.dispatchEvent(key(init))
  } finally {
    window.removeEventListener('keydown', listener)
  }
  return results
}

const CTRL_K: KeyboardEventInit = { key: 'k', code: 'KeyK', ctrlKey: true }
const CTRL_SLASH: KeyboardEventInit = { key: '/', code: 'Slash', ctrlKey: true }
const CTRL_SHIFT_P: KeyboardEventInit = { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true }

/** 五个既有页面级键（事件字面与旧 effect 的判定一致） */
const LEGACY_KEYS: ReadonlyArray<readonly [string, KeyboardEventInit]> = [
  ['Ctrl+N', { key: 'n', code: 'KeyN', ctrlKey: true }],
  ['Ctrl+F', { key: 'f', code: 'KeyF', ctrlKey: true }],
  ['Ctrl+B', { key: 'b', code: 'KeyB', ctrlKey: true }],
  ['Ctrl+Shift+D', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }],
  ['Ctrl+Shift+S', { key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true }]
]

/** 页面级动作可能改写的状态（「没动作」= 这份快照逐字不变） */
function snapshot() {
  const s = useAppStore.getState()
  return {
    activeTaskId: s.activeTaskId,
    paletteOpen: s.paletteOpen,
    shortcutSheetOpen: s.shortcutSheetOpen,
    gitPanel: s.gitPanel,
    gitActive: s.gitActive,
    sshActive: s.sshActive,
    newTaskRequest: s.newTaskRequest,
    sidebarSearchFocusTick: s.sidebarSearchFocusTick,
    collapsed: s.uiSettings.sidebarCollapsedPersist
  }
}

beforeEach(() => {
  installCwbMock({ projects: [project], tasks })
  useAppStore.setState({
    projects: [project],
    tasks,
    selectedProjectId: null,
    openTaskIds: ['t1', 't2', 't3'],
    activeTaskId: 't1',
    recentTaskIds: [],
    gitPanel: null,
    gitActive: false,
    reviewState: null,
    reviewActive: false,
    sshActive: false,
    sshConsoleCid: null,
    sshOpenCids: [],
    connections: [],
    connectionStates: {},
    paletteOpen: false,
    shortcutSheetOpen: false,
    overlayDepth: 0,
    pageShortcutsEnabled: false,
    newTaskRequest: null,
    sidebarSearchFocusTick: 0,
    uiSettings: { ...useAppStore.getState().uiSettings, sidebarCollapsedPersist: false }
  })
})

// ── 注册表（纯数据）─────────────────────────────────────────────────────

describe('SHORTCUTS（注册表）', () => {
  it('终端白名单恰是任务书那几个键：id 唯一；(combo, scope) 不重复；Ctrl+Shift+J 不登记', () => {
    const ids = SHORTCUTS.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    const pairs = SHORTCUTS.map((e) => `${e.combo}|${e.scope}`)
    expect(new Set(pairs).size).toBe(pairs.length)
    expect(TERMINAL_SHORTCUTS.map((e) => e.id)).toEqual([
      'palette',
      'cycle-next',
      'cycle-prev',
      'jump-tab',
      'sheet',
      'palette-fallback'
    ])
    expect(SHORTCUTS.some((e) => e.combo.includes('J'))).toBe(false) // 随右侧面板在 v2.4.0
    // 表外键一个都不在终端白名单里（确认单 2.1=A、2.5=A）
    for (const combo of ['Ctrl+N', 'Alt+W', 'Ctrl+W', 'Ctrl+C', 'Ctrl+Shift+D', 'Ctrl+Shift+F']) {
      expect(TERMINAL_SHORTCUTS.some((e) => e.combo === combo)).toBe(false)
    }
  })

  it('组合键清单：终端 5 组 + 既有页面级 5 个 + 两条新页面级键（与终端域共用同一条目）', () => {
    expect(SHORTCUTS.map((e) => e.combo)).toEqual([
      'Ctrl+K',
      'Ctrl+Tab',
      'Ctrl+Shift+Tab',
      'Ctrl+1…9',
      'Ctrl+/',
      'Ctrl+N',
      'Ctrl+F',
      'Ctrl+B',
      'Ctrl+Shift+D',
      'Ctrl+Shift+T',
      'Ctrl+Shift+S',
      'Ctrl+Shift+P'
    ])
    expect(entryById('palette').scope).toBe('both')
    expect(entryById('sheet').scope).toBe('both')
    // 收口评审 V-2：切 tab 的三组键两个域都生效——只在终端域的话，循环到 Git 虚拟 tab 后
    // 终端隐藏、焦点落到页面本体，再按就没反应，「两端环绕」不可达
    for (const id of ['cycle-next', 'cycle-prev', 'jump-tab']) {
      expect(entryById(id).scope).toBe('both')
      expect(entryById(id).skipWhenTyping).toBeUndefined() // 与浏览器 tab 条一致：输入框内也切
    }
    for (const id of ['new-task', 'focus-search', 'toggle-sidebar', 'git-workbench', 'ssh-view']) {
      expect(entryById(id).scope).toBe('page')
      expect(entryById(id).skipWhenTyping).toBe(true) // 对齐旧 effect：焦点在输入框内不劫持
    }
  })

  it('Ctrl+Shift+P 登记为命令面板的退路键，但默认停用（D-4）且不进「快捷键一览」', () => {
    const fallback = entryById('palette-fallback')
    expect(fallback.scope).toBe('terminal')
    expect(fallback.when?.()).toBe(false)
    expect(fallback.unlisted).toBe(true)
  })
})

// ── dispatchTerminalShortcut ────────────────────────────────────────────

describe('dispatchTerminalShortcut（终端白名单）', () => {
  it('白名单键被拦截并执行动作：Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+1 / Ctrl+9 / Ctrl+K / Ctrl+/', () => {
    expect(dispatchTerminalShortcut(key({ key: 'Tab', code: 'Tab', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t2') // 切到下一个 tab
    expect(dispatchTerminalShortcut(key({ key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t1') // 回到上一个
    // Ctrl+2 → 第 2 个 tab（序号从 1 起 → jumpToTab(n-1)）
    expect(dispatchTerminalShortcut(key({ key: '2', code: 'Digit2', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    // Ctrl+9：只有 3 个 tab——跳到不存在的序号状态不变，但键仍被拦截（不向 PTY 送字节）
    useAppStore.setState({ activeTaskId: 't3' })
    expect(dispatchTerminalShortcut(key({ key: '9', code: 'Digit9', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t3')
    // Ctrl+1 → 第 1 个 tab
    expect(dispatchTerminalShortcut(key({ key: '1', code: 'Digit1', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t1')

    expect(dispatchTerminalShortcut(key(CTRL_K))).toBe(true)
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(dispatchTerminalShortcut(key(CTRL_SLASH))).toBe(true)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
  })

  it('Ctrl+3 在白名单里（确认单 2.1：Ctrl+1..9；不拦截时 Ctrl+3 会向 TUI 发 ESC）→ 跳到第 3 个 tab', () => {
    expect(dispatchTerminalShortcut(key({ key: '3', code: 'Digit3', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t3')
  })

  it('数字键按 ev.code 或 ev.key 任一匹配（合成事件可能只带其一）', () => {
    expect(dispatchTerminalShortcut(key({ key: 'Unidentified', code: 'Digit3', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t3')
    useAppStore.setState({ activeTaskId: 't1' })
    expect(dispatchTerminalShortcut(key({ key: '2', code: '', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
  })

  it('Tab / K / 斜杠同样按 ev.code 或 ev.key 任一匹配', () => {
    expect(dispatchTerminalShortcut(key({ key: 'Tab', code: '', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    expect(dispatchTerminalShortcut(key({ key: 'k', code: '', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(dispatchTerminalShortcut(key({ key: '/', code: '', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
  })

  it('表外一律放行：Ctrl+N / Alt+W / Ctrl+W / Ctrl+C / Ctrl+Shift+D 在终端域都不拦，状态不变', () => {
    const before = snapshot()
    const outside: ReadonlyArray<readonly [string, KeyboardEventInit]> = [
      ['Ctrl+N', { key: 'n', code: 'KeyN', ctrlKey: true, keyCode: 78 }],
      ['Alt+W', { key: 'w', code: 'KeyW', altKey: true, keyCode: 87 }],
      ['Ctrl+W', { key: 'w', code: 'KeyW', ctrlKey: true, keyCode: 87 }],
      ['Ctrl+C', { key: 'c', code: 'KeyC', ctrlKey: true, keyCode: 67 }],
      ['Ctrl+Shift+D', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }]
    ]
    for (const [name, init] of outside) {
      expect(dispatchTerminalShortcut(key(init)), name).toBe(false)
    }
    expect(snapshot()).toEqual(before)
    // 页面级总开关打开也不改变终端域的结论（开关只门控页面级条目）
    useAppStore.setState({ pageShortcutsEnabled: true })
    for (const [name, init] of outside) {
      expect(dispatchTerminalShortcut(key(init)), name).toBe(false)
    }
    expect(snapshot()).toEqual(before)
  })

  it('when() 为假不拦：退路键 Ctrl+Shift+P 返回 false，命令面板不打开', () => {
    expect(dispatchTerminalShortcut(key(CTRL_SHIFT_P))).toBe(false)
    expect(useAppStore.getState().paletteOpen).toBe(false)
  })

  it('有浮层打开（overlayDepth > 0）时不响应 Ctrl+K / Ctrl+/（规则③）；切 tab 的键不受影响', () => {
    useAppStore.setState({ overlayDepth: 2 })
    expect(dispatchTerminalShortcut(key(CTRL_K))).toBe(false)
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(dispatchTerminalShortcut(key(CTRL_SLASH))).toBe(false)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    // 切 tab 不开浮层：不因规则③放行——否则 Tab / ESC 会漏进终端里的程序
    expect(dispatchTerminalShortcut(key({ key: 'Tab', code: 'Tab', ctrlKey: true }))).toBe(true)
    expect(useAppStore.getState().activeTaskId).toBe('t2')
    useAppStore.setState({ overlayDepth: 0 })
    expect(dispatchTerminalShortcut(key(CTRL_K))).toBe(true)
    expect(useAppStore.getState().paletteOpen).toBe(true)
  })

  it('输入法组合期不拦（isComposing）：键属于输入法，不是应用快捷键', () => {
    const before = snapshot()
    expect(dispatchTerminalShortcut(key({ key: 'Tab', code: 'Tab', ctrlKey: true, isComposing: true }))).toBe(false)
    expect(dispatchTerminalShortcut(key({ ...CTRL_K, isComposing: true }))).toBe(false)
    expect(snapshot()).toEqual(before)
  })

  it('修饰键必须精确：无 Ctrl、带 Alt、Ctrl+Shift+K、Ctrl+0、单独一个 k 都不拦', () => {
    const before = snapshot()
    const rejected: KeyboardEventInit[] = [
      { key: 'Tab', code: 'Tab', shiftKey: true }, // Shift+Tab（终端内方向键语义）
      { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true }, // AltGr 一类
      { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true },
      { key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true },
      { key: 'k', code: 'KeyK' },
      { key: '0', code: 'Digit0', ctrlKey: true },
      { key: '/', code: 'Slash', ctrlKey: true, shiftKey: true }
    ]
    for (const init of rejected) {
      expect(dispatchTerminalShortcut(key(init)), JSON.stringify(init)).toBe(false)
    }
    expect(snapshot()).toEqual(before)
  })
})

// ── dispatchPageShortcut ────────────────────────────────────────────────

describe('dispatchPageShortcut（页面级：三条不劫持 / 不分发规则）', () => {
  it('规则①：事件目标在 .term-host / .ssh-term-host 内 → 不分发（其中的键由终端自己的按键处理器裁决）', () => {
    useAppStore.setState({ pageShortcutsEnabled: true })
    for (const cls of ['term-host', 'ssh-term-host']) {
      const host = document.createElement('div')
      host.className = cls
      const ta = document.createElement('textarea')
      host.appendChild(ta)
      document.body.appendChild(host)
      // Ctrl+K 不受开关门控也不行——终端内一律交给终端处理器
      expect(press(ta, CTRL_K), cls).toEqual([false])
      expect(press(ta, { key: 'n', code: 'KeyN', ctrlKey: true }), cls).toEqual([false])
      host.remove()
    }
    expect(snapshot().paletteOpen).toBe(false)
    // 同一个键落在终端宿主之外即分发——证明上面的 false 来自规则①而不是键没匹配上
    expect(press(document.body, CTRL_K)).toEqual([true])
    expect(useAppStore.getState().paletteOpen).toBe(true)
  })

  it('规则②：焦点在输入框内（INPUT / TEXTAREA / contentEditable）且条目 skipWhenTyping → 不分发', () => {
    useAppStore.setState({ pageShortcutsEnabled: true, selectedProjectId: 'p1' })
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const editable = document.createElement('div')
    // jsdom 不实现 isContentEditable——按真实可编辑区的取值打桩
    Object.defineProperty(editable, 'isContentEditable', { value: true })
    document.body.append(input, textarea, editable)
    for (const el of [input, textarea, editable]) {
      expect(press(el, { key: 'n', code: 'KeyN', ctrlKey: true })).toEqual([false])
    }
    expect(useAppStore.getState().newTaskRequest).toBeNull()
    // 不带 skipWhenTyping 的条目（Ctrl+K / Ctrl+/）在输入框里照常分发——否则键盘用户停在搜索框里就到不了命令面板
    expect(press(input, CTRL_K)).toEqual([true])
    expect(useAppStore.getState().paletteOpen).toBe(true)
    input.remove()
    textarea.remove()
    editable.remove()
  })

  it('规则③：有浮层打开（overlayDepth > 0）→ 页面级键不分发（含不受开关门控的 Ctrl+K / Ctrl+/）', () => {
    useAppStore.setState({ pageShortcutsEnabled: true, overlayDepth: 1 })
    const before = snapshot()
    for (const [name, init] of LEGACY_KEYS) {
      expect(press(document.body, init), name).toEqual([false])
    }
    expect(press(document.body, CTRL_K)).toEqual([false])
    expect(press(document.body, CTRL_SLASH)).toEqual([false])
    expect(snapshot()).toEqual(before)
  })

  it('pageShortcutsEnabled=false：五个既有页面级条目不启用；true 时启用并落到与旧 effect 同一组 store 动作', () => {
    useAppStore.setState({ selectedProjectId: 'p1' })
    const before = snapshot()
    for (const [name, init] of LEGACY_KEYS) {
      expect(press(document.body, init), name).toEqual([false])
    }
    expect(snapshot()).toEqual(before)

    useAppStore.setState({ pageShortcutsEnabled: true })
    // Ctrl+B：折叠侧栏（折叠态落 sidebarCollapsedPersist）
    expect(press(document.body, { key: 'b', code: 'KeyB', ctrlKey: true })).toEqual([true])
    expect(useAppStore.getState().uiSettings.sidebarCollapsedPersist).toBe(true)
    // Ctrl+F：请求聚焦侧栏搜索（tick 递增；展开与聚焦由侧栏消费 tick 完成）
    expect(press(document.body, { key: 'f', code: 'KeyF', ctrlKey: true })).toEqual([true])
    expect(useAppStore.getState().sidebarSearchFocusTick).toBe(1)
    // Ctrl+N：请求新建任务（与命令面板「新建任务」同源）
    expect(press(document.body, { key: 'n', code: 'KeyN', ctrlKey: true })).toEqual([true])
    expect(useAppStore.getState().newTaskRequest).toEqual({ projectId: 'p1', tick: 1 })
    // Ctrl+Shift+D：Git 面板未开 → 打开（目标 = 选中项目）
    const gitKey = { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }
    expect(press(document.body, gitKey)).toEqual([true])
    expect(useAppStore.getState().gitPanel).toEqual({ projectId: 'p1' })
    expect(useAppStore.getState().gitActive).toBe(true)
    // 已在前台 → 回任务终端
    expect(press(document.body, gitKey)).toEqual([true])
    expect(useAppStore.getState().gitActive).toBe(false)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    // 开着未活跃 → 激活
    expect(press(document.body, gitKey)).toEqual([true])
    expect(useAppStore.getState().gitActive).toBe(true)
    // Ctrl+Shift+S：未开 SSH 控制台且零连接 → 进 SSH 视图
    expect(press(document.body, { key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true })).toEqual([true])
    expect(useAppStore.getState().sshActive).toBe(true)
  })

  it('与旧 effect 的「没有目标就不动作」一致：无选中项目时 Ctrl+N、无可解析 Git 项目时 Ctrl+Shift+D 不分发', () => {
    useAppStore.setState({
      pageShortcutsEnabled: true,
      projects: [makeProject({ id: 'plain', isGit: false })],
      selectedProjectId: null
    })
    expect(press(document.body, { key: 'n', code: 'KeyN', ctrlKey: true })).toEqual([false])
    expect(press(document.body, { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true })).toEqual([false])
    expect(useAppStore.getState().gitPanel).toBeNull()
    expect(useAppStore.getState().newTaskRequest).toBeNull()
    // 有可解析的 Git 项目（选中项目不是 git → 退首个 git 项目）→ 分发并打开它
    useAppStore.setState({ projects: [makeProject({ id: 'plain', isGit: false }), project] })
    expect(press(document.body, { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true })).toEqual([true])
    expect(useAppStore.getState().gitPanel).toEqual({ projectId: 'p1' })
  })

  it('Ctrl+K / Ctrl+/ 不受 pageShortcutsEnabled 门控：开关为 false 时自挂载起即启用', () => {
    expect(useAppStore.getState().pageShortcutsEnabled).toBe(false)
    expect(press(document.body, CTRL_K)).toEqual([true])
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(press(document.body, CTRL_SLASH)).toEqual([true])
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
  })

  it('输入法组合期不分发（isComposing）', () => {
    expect(press(document.body, { ...CTRL_K, isComposing: true })).toEqual([false])
    expect(useAppStore.getState().paletteOpen).toBe(false)
  })

  it('切 tab 的键在终端之外也分发（收口评审 V-2）：Git 虚拟 tab 在前台、焦点在页面本体时，循环与跳转照常', () => {
    const CTRL_TAB: KeyboardEventInit = { key: 'Tab', code: 'Tab', ctrlKey: true }
    // 序列 = t1, t2, t3, Git；当前在末位 Git → 向后环绕到首项
    useAppStore.setState({ gitPanel: { projectId: 'p1' }, gitActive: true })
    expect(press(document.body, CTRL_TAB)).toEqual([true])
    expect(useAppStore.getState().gitActive).toBe(false)
    expect(useAppStore.getState().activeTaskId).toBe('t1')
    // 首项向前 → 环绕到末位 Git
    expect(press(document.body, { ...CTRL_TAB, shiftKey: true })).toEqual([true])
    expect(useAppStore.getState().gitActive).toBe(true)
    // Ctrl+数字直接跳
    expect(press(document.body, { key: '3', code: 'Digit3', ctrlKey: true })).toEqual([true])
    expect(useAppStore.getState().activeTaskId).toBe('t3')
    expect(useAppStore.getState().gitActive).toBe(false)
    // 不受 pageShortcutsEnabled 门控（与 Ctrl+K / Ctrl+/ 同口径）
    expect(useAppStore.getState().pageShortcutsEnabled).toBe(false)
    // 页面级的三条规则照常适用：终端宿主内不分发（由终端自己的处理器拦截）；有浮层时不分发
    const host = document.createElement('div')
    host.className = 'term-host'
    const ta = document.createElement('textarea')
    host.appendChild(ta)
    document.body.appendChild(host)
    expect(press(ta, CTRL_TAB)).toEqual([false])
    host.remove()
    useAppStore.setState({ overlayDepth: 1 })
    expect(press(document.body, CTRL_TAB)).toEqual([false])
    expect(useAppStore.getState().activeTaskId).toBe('t3')
  })
})

// ── 互斥 ────────────────────────────────────────────────────────────────

describe('命令面板与快捷键一览互斥（打开一个先关另一个）', () => {
  it('终端域：一览开着按 Ctrl+K → 关一览开面板；面板开着按 Ctrl+/ → 关面板开一览', () => {
    useAppStore.setState({ shortcutSheetOpen: true })
    expect(dispatchTerminalShortcut(key(CTRL_K))).toBe(true)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(dispatchTerminalShortcut(key(CTRL_SLASH))).toBe(true)
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
  })

  it('页面级：同一口径', () => {
    useAppStore.setState({ shortcutSheetOpen: true })
    expect(press(document.body, CTRL_K)).toEqual([true])
    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(press(document.body, CTRL_SLASH)).toEqual([true])
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
  })
})

// ── 快捷键一览的数据 ────────────────────────────────────────────────────

describe('快捷键一览（sheetRows）', () => {
  it('行 = 注册表里列出的条目 + 终端自身功能 + 末行「其余组合键」；停用的退路键不进一览', () => {
    const rows = sheetRows()
    const listed = SHORTCUTS.filter((e) => e.unlisted !== true)
    expect(rows.map((r) => r.key)).toEqual([
      ...listed.map((e) => e.id),
      ...TERMINAL_FEATURE_ROWS.map((_r, i) => `terminal-feature:${i}`),
      'others'
    ])
    expect(rows.some((r) => r.combo === 'Ctrl+Shift+P')).toBe(false)
  })

  it('「终端聚焦时」三种标签：终端域=生效、仅页面级=不劫持、终端自身功能=终端内功能', () => {
    const byTag = (tag: string): string[] =>
      sheetRows()
        .filter((r) => r.tag === tag)
        .map((r) => r.combo)
    expect(byTag('active')).toEqual(['Ctrl+K', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+1…9', 'Ctrl+/'])
    // 末行「其余组合键」：表外一律放行——与 2.1 的取舍同一口径
    expect(byTag('pass')).toEqual(['Ctrl+N', 'Ctrl+F', 'Ctrl+B', 'Ctrl+Shift+D', 'Ctrl+Shift+T', 'Ctrl+Shift+S', '…'])
    expect(byTag('internal')).toEqual(['Ctrl+Shift+F'])
    // 三种标签的文案取自字典，互不相同（不出现空的或重复的标签）
    for (const lang of ['zh', 'en'] as const) {
      const texts = (['active', 'pass', 'internal'] as const).map((tag) =>
        translate(lang, TERMINAL_TAG_KEY[tag])
      )
      expect(texts.every((t) => t !== '')).toBe(true)
      expect(new Set(texts).size).toBe(3)
    }
  })

  it('每行功能文案都是字典里现成的键（不手写界面文案）；末行说明走 sheet.passHint（中英都有成句文案）', () => {
    for (const row of sheetRows()) {
      for (const lang of ['zh', 'en'] as const) {
        expect(translate(lang, row.labelKey), `${row.key}:${lang}`).not.toBe(row.labelKey)
      }
    }
    const others = sheetRows().find((r) => r.key === 'others')
    expect(others?.labelKey).toBe('sheet.passHint')
    expect(others?.tag).toBe('pass')
  })
})

// ── 既有标签一致性 ──────────────────────────────────────────────────────

/** 既有标签里硬编码了快捷键的三处（zh / en 各一份）——组合键以字典字面为准 */
const HARDCODED: ReadonlyArray<readonly [string, MessageKey]> = [
  ['toggle-sidebar', 'sidebar.expand'],
  ['git-workbench', 'review.railToggleTitle'],
  ['ssh-view', 'ssh.railToggleTitle']
]

describe('既有标签一致性', () => {
  it('注册表里 Ctrl+B / Ctrl+Shift+D / Ctrl+Shift+S 的 combo 出现在 i18n zh 与 en 对应标签的字面里', () => {
    for (const lang of ['zh', 'en'] as const) {
      for (const [id, labelKey] of HARDCODED) {
        expect(translate(lang, labelKey), `${id}:${lang}`).toContain(entryById(id).combo)
      }
    }
  })

  it('这三处标签里出现的注册表组合键，中英两份一致（防只改了一种语言）', () => {
    for (const [, labelKey] of HARDCODED) {
      const inLabel = (lang: Language): string[] =>
        SHORTCUTS.filter((e) => translate(lang, labelKey).includes(e.combo)).map((e) => e.id)
      expect(inLabel('en')).toEqual(inLabel('zh'))
      expect(inLabel('zh').length).toBeGreaterThan(0)
    }
  })
})
