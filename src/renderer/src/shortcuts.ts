/**
 * v2.3.0 应用快捷键注册表（确认单 2.1 / 2.2 / 2.4 / 2.6 / 2.13；S7b）。
 *
 * 键盘用户此前在终端聚焦时到不了任何界面入口：xterm 会把产生字节的键消费掉，window 上的
 * 监听收不到。应用快捷键收归这一张表——终端里由 xterm 自定义按键处理器集中拦截一张很小的
 * 白名单（dispatchTerminalShortcut），其余场景走 window 冒泡监听（dispatchPageShortcut）。
 *
 * 本文件只有纯数据与纯函数（可单测），不碰 DOM 焦点、不弹任何东西：
 * - 终端白名单（scope 'terminal' / 'both'）：表外一律放行，交给终端里的程序；
 * - 页面级（scope 'page' / 'both'）：五个既有键受 store.pageShortcutsEnabled 门控——缺省 false，
 *   旧 effect（App.tsx / ProjectSidebar.tsx / SshServerSidebar.tsx）仍是唯一执行者，所以本表
 *   挂载后旧行为不变；S8a 删除旧 effect 的同一改动里置 true。两条新键（Ctrl+K / Ctrl+/）不受门控。
 */

import type { MessageKey } from './i18n'
import { resolveTerminalTarget, useAppStore } from './store'

/** 条目在哪个域分发：terminal = 终端白名单（xterm 自定义按键处理器）；page = window 冒泡监听 */
export type ShortcutScope = 'terminal' | 'page' | 'both'

/** match / run 只读这五个字段（纯函数可单测；调用方传真实 KeyboardEvent） */
export interface ShortcutKeyEvent {
  readonly key: string
  readonly code: string
  readonly ctrlKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
  readonly metaKey: boolean
}

export interface ShortcutEntry {
  /** 稳定 id（「快捷键一览」的行键与测试锚） */
  readonly id: string
  /** 显示用组合键——与既有标签里硬编码的字面一致（shortcuts.test 有一致性用例） */
  readonly combo: string
  readonly scope: ShortcutScope
  /** 功能文案键（sheet.act.*） */
  readonly labelKey: MessageKey
  readonly match: (ev: ShortcutKeyEvent) => boolean
  /** 启用条件（缺省恒启用）：为假时该键不拦、不分发 */
  readonly when?: () => boolean
  /** 焦点在输入框内时不分发（页面级；对齐旧 effect 的 isTypingTarget） */
  readonly skipWhenTyping?: boolean
  /** 不列进「快捷键一览」——给默认停用的退路键用 */
  readonly unlisted?: boolean
  /** 事件一并传入：Ctrl+1..9 是一条条目，执行时要知道按下的是哪个数字 */
  readonly run: (ev: ShortcutKeyEvent) => void
}

type StoreState = ReturnType<typeof useAppStore.getState>

// ── 键判定 ──────────────────────────────────────────────────────────────

const keyOf = (ev: ShortcutKeyEvent): string =>
  typeof ev.key === 'string' ? ev.key.toLowerCase() : ''

/** 仅 Ctrl（不带 Shift / Alt / Meta——AltGr 在 Windows 上是 Ctrl+Alt，不算） */
const ctrlOnly = (ev: ShortcutKeyEvent): boolean =>
  ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey

const ctrlShift = (ev: ShortcutKeyEvent): boolean =>
  ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey

/** 按 ev.key（字符，统一转小写——调用方传小写字面）或 ev.code（物理键位）任一匹配——合成事件可能只带其一 */
const is = (ev: ShortcutKeyEvent, key: string, code: string): boolean =>
  keyOf(ev) === key || ev.code === code

/**
 * Ctrl+1..9 的数字（1–9；不是则 null）：按 ev.code === 'Digit<n>' 或 ev.key === '<n>' 任一匹配。
 * Ctrl+0 不在白名单里（xterm 会把它送成 NUL，交给终端里的程序）。
 */
export function ctrlDigit(ev: ShortcutKeyEvent): number | null {
  if (!ctrlOnly(ev)) return null
  const byCode = /^Digit([1-9])$/.exec(ev.code)
  if (byCode !== null) return Number(byCode[1])
  return /^[1-9]$/.test(keyOf(ev)) ? Number(keyOf(ev)) : null
}

// ── 动作（只调 store 动作，不另写一份）──────────────────────────────────

const pageShortcutsOn = (): boolean => useAppStore.getState().pageShortcutsEnabled

/** 规则③：有浮层打开时不响应——不在别的浮层上再叠一层 */
const overlayClosed = (): boolean => useAppStore.getState().overlayDepth === 0

/** 命令面板与快捷键一览互斥：打开一个先关另一个（面板组件本身不管对方） */
function openPalette(): void {
  const s = useAppStore.getState()
  if (s.shortcutSheetOpen) s.setShortcutSheetOpen(false)
  s.setPaletteOpen(true)
}

function openShortcutSheet(): void {
  const s = useAppStore.getState()
  if (s.paletteOpen) s.setPaletteOpen(false)
  s.setShortcutSheetOpen(true)
}

/** 与 App.tsx 的 Ctrl+Shift+D effect 同一目标解析：Git 面板未开时取选中项目，再退首个 git 项目 */
function gitTarget(s: Pick<StoreState, 'projects' | 'selectedProjectId'>): string | null {
  return s.selectedProjectId ?? s.projects.find((p) => p.isGit)?.id ?? null
}

/**
 * 以下五个页面级动作与旧 effect 逐分支一致（S8a 删除旧 effect 后行为不变）。
 * 「没有目标就不动作」写进 when：旧 effect 在这些分支直接 return，连 preventDefault 都不做。
 */

/** Ctrl+Shift+D：未开 = 打开；开着未活跃 = 激活；活跃 = 回任务终端 */
function toggleGitWorkbench(): void {
  const s = useAppStore.getState()
  if (s.gitPanel === null) {
    const pid = gitTarget(s)
    if (pid !== null) s.openGitPanel(pid)
    return
  }
  if (s.gitActive) {
    // 回终端：有任务切 active（setActive 落 gitActive=false）；无任务直接收起
    if (s.activeTaskId !== null) s.setActive(s.activeTaskId)
    else useAppStore.setState({ gitActive: false })
  } else s.activateGit()
}

/** Ctrl+Shift+S：未开 = 打开首个已连接 / 首个连接（零连接进 SSH 视图）；开着未活跃 = 激活；活跃 = 回任务终端 */
function toggleSshView(): void {
  const s = useAppStore.getState()
  if (s.sshConsoleCid === null) {
    const target =
      s.connections.find((c) => s.connectionStates[c.id]?.state === 'connected')?.id ??
      s.connections[0]?.id
    if (target !== undefined) void s.openSshConsole(target)
    else s.openSshView()
    return
  }
  if (s.sshActive) {
    if (s.activeTaskId !== null) s.setActive(s.activeTaskId)
    else useAppStore.setState({ sshActive: false })
  } else s.activateSshConsole()
}

// ── 注册表（顺序即「快捷键一览」的行序）──────────────────────────────────

export const SHORTCUTS: readonly ShortcutEntry[] = [
  {
    id: 'palette',
    combo: 'Ctrl+K',
    scope: 'both',
    labelKey: 'sheet.act.palette',
    match: (ev) => ctrlOnly(ev) && is(ev, 'k', 'KeyK'),
    when: overlayClosed,
    run: openPalette
  },
  // 切 tab 的三组键两个域都生效（收口评审 V-2）：循环到 Git 虚拟 tab 后任务终端被隐藏、焦点落到
  // 页面本体，下一键只能由页面级分发接住——只在终端域的话「两端环绕」到了 Git 就断链。
  // 终端聚焦时仍由终端处理器先拦（单次分发）；页面级照常遵守三条规则（终端宿主内、输入框
  // 内、有浮层时不分发）。不设 skipWhenTyping：与浏览器 tab 条一致，输入框里也能切 tab
  {
    id: 'cycle-next',
    combo: 'Ctrl+Tab',
    scope: 'both',
    labelKey: 'sheet.act.cycleNext',
    match: (ev) => ctrlOnly(ev) && is(ev, 'tab', 'Tab'),
    run: () => useAppStore.getState().cycleTab(1)
  },
  {
    id: 'cycle-prev',
    combo: 'Ctrl+Shift+Tab',
    scope: 'both',
    labelKey: 'sheet.act.cyclePrev',
    match: (ev) => ctrlShift(ev) && is(ev, 'tab', 'Tab'),
    run: () => useAppStore.getState().cycleTab(-1)
  },
  {
    id: 'jump-tab',
    combo: 'Ctrl+1…9',
    scope: 'both',
    labelKey: 'sheet.act.jump',
    match: (ev) => ctrlDigit(ev) !== null,
    // 序号从 1 起 → 统一 tab 序列（任务 → Git → SSH）的下标从 0 起；越界由 jumpToTab 自己挡
    run: (ev) => {
      const n = ctrlDigit(ev)
      if (n !== null) useAppStore.getState().jumpToTab(n - 1)
    }
  },
  {
    id: 'sheet',
    combo: 'Ctrl+/',
    scope: 'both',
    labelKey: 'sheet.act.sheet',
    match: (ev) => ctrlOnly(ev) && is(ev, '/', 'Slash'),
    when: overlayClosed,
    run: openShortcutSheet
  },
  {
    id: 'new-task',
    combo: 'Ctrl+N',
    scope: 'page',
    labelKey: 'sheet.act.newTask',
    match: (ev) => ctrlOnly(ev) && is(ev, 'n', 'KeyN'),
    // 旧 effect：没有选中项目就不动作
    when: () => pageShortcutsOn() && useAppStore.getState().selectedProjectId !== null,
    skipWhenTyping: true,
    run: () => {
      const s = useAppStore.getState()
      if (s.selectedProjectId !== null) s.requestNewTask(s.selectedProjectId)
    }
  },
  {
    id: 'focus-search',
    combo: 'Ctrl+F',
    scope: 'page',
    labelKey: 'sheet.act.search',
    match: (ev) => ctrlOnly(ev) && is(ev, 'f', 'KeyF'),
    when: pageShortcutsOn,
    skipWhenTyping: true,
    // 展开侧栏与聚焦搜索框由侧栏消费 tick 完成（旧 effect：先展开、下一帧聚焦）
    run: () => useAppStore.getState().requestSidebarSearchFocus()
  },
  {
    id: 'toggle-sidebar',
    combo: 'Ctrl+B',
    scope: 'page',
    labelKey: 'sheet.act.sidebar',
    match: (ev) => ctrlOnly(ev) && is(ev, 'b', 'KeyB'),
    when: pageShortcutsOn,
    skipWhenTyping: true,
    run: () => {
      const s = useAppStore.getState()
      s.setSidebarCollapsed(s.uiSettings.sidebarCollapsedPersist !== true)
    }
  },
  {
    id: 'git-workbench',
    combo: 'Ctrl+Shift+D',
    scope: 'page',
    labelKey: 'sheet.act.git',
    match: (ev) => ctrlShift(ev) && is(ev, 'd', 'KeyD'),
    // 旧 effect：面板未开且解析不出项目时什么都不做
    when: () => {
      const s = useAppStore.getState()
      return pageShortcutsOn() && (s.gitPanel !== null || gitTarget(s) !== null)
    },
    skipWhenTyping: true,
    run: toggleGitWorkbench
  },
  {
    id: 'open-terminal',
    combo: 'Ctrl+Shift+T',
    scope: 'page',
    labelKey: 'term.open',
    match: (ev) => ctrlShift(ev) && is(ev, 't', 'KeyT'),
    // 确认单 1.4：候选键待 W5 真机实测（与 TUI 冲突则退候选键）；无解析目标时什么都不做（同 Git 口径）
    when: () => {
      const s = useAppStore.getState()
      return pageShortcutsOn() && resolveTerminalTarget(s) !== null
    },
    skipWhenTyping: true,
    run: () => {
      const s = useAppStore.getState()
      const target = resolveTerminalTarget(s)
      if (target === null) return
      if (target.kind === 'local') void s.openTermLocal(target.projectId)
      else void s.openSshConsole(target.connectionId, target.dir)
    }
  },
  {
    id: 'ssh-view',
    combo: 'Ctrl+Shift+S',
    scope: 'page',
    labelKey: 'sheet.act.ssh',
    match: (ev) => ctrlShift(ev) && is(ev, 's', 'KeyS'),
    when: pageShortcutsOn,
    skipWhenTyping: true,
    run: toggleSshView
  },
  {
    id: 'palette-fallback',
    combo: 'Ctrl+Shift+P',
    scope: 'terminal',
    labelKey: 'sheet.act.palette',
    match: (ev) => ctrlShift(ev) && is(ev, 'p', 'KeyP'),
    // D-4：命令面板触发键实测冲突时的退路，默认停用——启用只需换掉这个条件
    when: () => false,
    unlisted: true,
    run: openPalette
  }
]

/** 终端白名单（xterm 自定义按键处理器里查这张表）：表外一律放行 */
export const TERMINAL_SHORTCUTS: readonly ShortcutEntry[] = SHORTCUTS.filter((e) => e.scope !== 'page')

const PAGE_SHORTCUTS: readonly ShortcutEntry[] = SHORTCUTS.filter((e) => e.scope !== 'terminal')

export function entryById(id: string): ShortcutEntry {
  const entry = SHORTCUTS.find((e) => e.id === id)
  if (entry === undefined) throw new Error(`unknown shortcut: ${id}`)
  return entry
}

// ── 分发 ────────────────────────────────────────────────────────────────

/**
 * 终端域分发：命中白名单且 when() 为真 → 执行并返回 true，调用方必须显式
 * `ev.preventDefault()` + `ev.stopPropagation()`（xterm 丢弃本处理器的返回值，返回 false 本身
 * 不阻止任何事）；否则返回 false，键交给 xterm 与终端里的程序。
 *
 * 规则③（有浮层打开时不响应）只门控会开浮层的两条（它们的 when）——切 tab 的键不开浮层，
 * 不受门控：收件箱这类不抢终端焦点的浮层开着时，放行会把 Tab / ESC 漏进终端里的程序。
 */
export function dispatchTerminalShortcut(ev: KeyboardEvent): boolean {
  // 输入法组合期不拦：键属于输入法（选字 / 确认），不是应用快捷键
  if (ev.isComposing) return false
  for (const entry of TERMINAL_SHORTCUTS) {
    if (!entry.match(ev)) continue
    if (entry.when !== undefined && !entry.when()) continue
    entry.run(ev)
    return true
  }
  return false
}

/** 事件目标是否落在终端宿主内（任务终端 .term-host / 纯 SSH 终端 .ssh-term-host） */
function inTerminalHost(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    (target.closest('.term-host') !== null || target.closest('.ssh-term-host') !== null)
  )
}

/** 事件目标是否是输入框（INPUT / TEXTAREA / 可编辑区） */
function inTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
}

/**
 * 页面级分发（window 冒泡监听）——三条不劫持 / 不分发规则：
 * ① 事件目标在 .term-host / .ssh-term-host 内 → false（其中的键由终端自己的按键处理器裁决）；
 * ② 焦点在输入框内且条目 skipWhenTyping → 该条目不分发；
 * ③ overlayDepth > 0（有浮层打开）→ false。
 * 返回 true 表示已执行，调用方负责 preventDefault（旧 effect 在 Ctrl+F / Ctrl+Shift+D / Ctrl+Shift+S
 * 上 preventDefault，Ctrl+N / Ctrl+B 不拦；Electron 里这几个键都没有浏览器默认动作，统一拦下
 * 不改变任何可观察行为）。
 */
export function dispatchPageShortcut(ev: KeyboardEvent): boolean {
  if (ev.isComposing) return false
  if (inTerminalHost(ev.target)) return false
  const typing = inTextInput(ev.target)
  if (useAppStore.getState().overlayDepth > 0) return false
  for (const entry of PAGE_SHORTCUTS) {
    if (typing && entry.skipWhenTyping === true) continue
    if (!entry.match(ev)) continue
    if (entry.when !== undefined && !entry.when()) continue
    entry.run(ev)
    return true
  }
  return false
}

// ── 快捷键一览的数据 ────────────────────────────────────────────────────

/** 「终端聚焦时」的三种标签 */
export type TerminalTag = 'active' | 'pass' | 'internal'

export const TERMINAL_TAG_KEY: Record<TerminalTag, MessageKey> = {
  active: 'sheet.tagActive',
  pass: 'sheet.tagPass',
  internal: 'sheet.tagInternal'
}

/** 终端域的条目在终端聚焦时生效；只有页面级的条目不劫持（照常送给终端里的程序） */
export function terminalTagOf(entry: Pick<ShortcutEntry, 'scope'>): TerminalTag {
  return entry.scope === 'page' ? 'pass' : 'active'
}

/**
 * 终端自身的按键功能：不经注册表分发——由 TerminalPanel 的自定义按键处理器直接处理
 * （那里先于本表登记在案，改那边时这里要一起改）。只供「快捷键一览」列出。
 */
export const TERMINAL_FEATURE_ROWS: ReadonlyArray<{ readonly combo: string; readonly labelKey: MessageKey }> = [
  { combo: 'Ctrl+Shift+F', labelKey: 'sheet.act.termSearch' }
]

export interface SheetRow {
  /** 行键（注册表条目 = id；终端自身功能 = terminal-feature:<序号>；末行说明 = others） */
  readonly key: string
  readonly combo: string
  /** 功能文案键 */
  readonly labelKey: MessageKey
  readonly tag: TerminalTag
}

/**
 * 「快捷键一览」的行：注册表里列出的条目（按注册表顺序）+ 终端自身功能 + 末行「其余组合键」
 * （确认单 2.13：表外的组合键交给终端里的程序——把 2.1 的取舍直接摊给用户看）。
 */
export function sheetRows(): SheetRow[] {
  return [
    ...SHORTCUTS.filter((e) => e.unlisted !== true).map(
      (e): SheetRow => ({ key: e.id, combo: e.combo, labelKey: e.labelKey, tag: terminalTagOf(e) })
    ),
    ...TERMINAL_FEATURE_ROWS.map(
      (r, i): SheetRow => ({ key: `terminal-feature:${i}`, combo: r.combo, labelKey: r.labelKey, tag: 'internal' })
    ),
    { key: 'others', combo: '…', labelKey: 'sheet.passHint', tag: 'pass' }
  ]
}
