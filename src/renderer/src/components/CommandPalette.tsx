/**
 * v2.3.0 命令面板（确认单 2.7–2.12；效果图 design/workbench-shell-v1.html 第 3 页）。
 *
 * 键盘用户此前在终端聚焦时到不了任何界面入口——命令面板是统一的「跳转 + 无副作用打开类
 * 命令」入口：只索引显式白名单字段，排序把「在等我的」放最前，空结果不留死路。
 *
 * 本文件分两段：先是索引 / 匹配 / 排序的纯函数（单测直接打这里），再是组件。
 * 触发键（Ctrl+K）、与其它浮层的互斥、「有浮层时不打开」都不在这里——由快捷键宿主负责；
 * 组件只受 store 的 `paletteOpen` 控制。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { ConnectionRecord, ProjectRecord, TaskRecord } from '../../../shared/types'
import { useI18n } from '../i18n'
import type { MessageKey } from '../i18n'
import { useEscapeClose } from '../hooks/useEscapeClose'
import { resolveTerminalTarget, selectPendingTasks, useAppStore } from '../store'
import { SurfaceBoundary } from './ErrorBoundary'
import { Icon } from './icons'
import type { IconName } from './icons'
import { TaskStatusDot } from './TaskStatusDot'
import '../styles/command-palette.css'

type StoreState = ReturnType<typeof useAppStore.getState>

// ── 索引 / 匹配 / 排序（纯函数）────────────────────────────────────────────

/** 索引与排序读取的 store 切片（只读——命令面板不写这些字段） */
export type PaletteSource = Pick<
  StoreState,
  | 'tasks'
  | 'projects'
  | 'connections'
  | 'openTaskIds'
  | 'recentTaskIds'
  | 'activityMap'
  | 'attention'
  | 'answerPendings'
  | 'selectedProjectId'
  | 'activeTaskId'
  | 'sshConsoleCid'
  | 'sshActive'
  | 'gitPanel'
>

export type PaletteGroup = 'tasks' | 'projects' | 'connections' | 'commands'

/** 命令集（D-6：只这三条；停止任务、关闭 tab 一类有副作用的动作 2.7 已否决） */
export type PaletteCommandId = 'newTask' | 'git' | 'sheet' | 'term' | 'sshterm'

/** 三条命令的显示文案：组件从 i18n 取好后传入，纯函数不依赖语言状态 */
export interface PaletteLabels {
  newTask: string
  git: string
  sheet: string
  term: string
  sshTerm: string
}

interface PaletteEntryBase {
  /** 列表内稳定键（`task:<id>` / `project:<id>` / `connection:<id>` / `command:<id>`）：高亮按它记，列表增减不串行 */
  key: string
  label: string
  /** 副文案：任务 = 所属项目名；项目 = 目录；连接 = user@host；命令 = 作用目标 */
  detail: string
  /** 悬停完整路径（任务 cwd / 项目目录） */
  path: string
  /** 进索引的字段（已转小写）——匹配只看这里；来源见下面三个 *Fields 的参数类型（白名单） */
  fields: string[]
  /** 列出但不可执行（aria-disabled）：「新建任务」无选中项目；「Git 工作台」无目标项目 */
  disabled: boolean
  /** 组内档位（任务组：0 待答复 / 1 已打开最近使用 / 2 其余运行中 / 3 最近活跃；其余组恒 0） */
  tier: number
  /** 同档位内的自然序（升序）：待答复 = 等待起点、MRU = 位次、其余 = 最近活跃 */
  order: number
}

export type PaletteEntry =
  | (PaletteEntryBase & { group: 'tasks'; kind: 'task'; taskId: string })
  | (PaletteEntryBase & { group: 'projects'; kind: 'project'; projectId: string })
  | (PaletteEntryBase & { group: 'connections'; kind: 'connection'; connectionId: string })
  | (PaletteEntryBase & { group: 'commands'; kind: 'command'; commandId: PaletteCommandId })

/**
 * 索引白名单（确认单 2.8）——只有七个字段进索引，逐一列在下面三个取值函数的参数类型里：
 * 任务名 / cwd ｜ 项目名 ｜ 连接名 / host / user / 分组。
 * 参数类型用 Pick 收窄到白名单：会话内容、文件内容、hook 载荷本来就不在 store 的记录里，
 * 记录里白名单外的字段（sessionId / model / 项目目录 / 密码 / 指纹…）在类型层面就取不到。
 * 要加字段必须改这里（并同步 `palette.test` 的白名单用例）——不允许在别处拼索引。
 */
function lowerFields(values: readonly (string | undefined)[]): string[] {
  return values
    .filter((v): v is string => typeof v === 'string' && v !== '')
    .map((v) => v.toLowerCase())
}

function taskFields(t: Pick<TaskRecord, 'name' | 'cwd'>): string[] {
  return lowerFields([t.name, t.cwd])
}

function projectFields(p: Pick<ProjectRecord, 'name'>): string[] {
  return lowerFields([p.name])
}

function connectionFields(c: Pick<ConnectionRecord, 'name' | 'host' | 'user' | 'group'>): string[] {
  return lowerFields([c.name, c.host, c.user, c.group])
}

/** 分组顺序（2.9）：任务 → 项目 → SSH 连接 → 命令 */
const GROUP_ORDER: Record<PaletteGroup, number> = { tasks: 0, projects: 1, connections: 2, commands: 3 }

/** 命令的固定顺序（D-6 的列出顺序） */
const COMMAND_ORDER: Record<PaletteCommandId, number> = { newTask: 0, git: 1, sheet: 2, term: 3, sshterm: 4 }

/** ISO 时间戳 → epoch ms；非法值记 0（排最后），不让 NaN 进比较器 */
function timeOf(iso: string): number {
  const n = Date.parse(iso)
  return Number.isFinite(n) ? n : 0
}

/**
 * 「Git 工作台」的目标项目——与 App.tsx 里 Ctrl+Shift+D 的解析一致：
 * Git 面板已开则沿用它，否则选中项目，再否则首个 git 项目；都没有返回 null。
 */
export function resolveGitWorkbenchTarget(
  s: Pick<StoreState, 'projects' | 'selectedProjectId' | 'gitPanel' | 'tasks' | 'activeTaskId'>
): string | null {
  if (s.gitPanel !== null) return s.gitPanel.projectId
  // v2.3.0 真机验收更正（2026-11-30，所有者反馈「顶部 Git 打开的是本地 git 项目而不是当前项目」）：
  // 与右缘竖条 reviewEntry 同语义——任务上下文优先：当前前台任务的项目（isGit）→
  // 选中项目（isGit）→ 首个 git 项目；都没有则 null（胶囊 aria-disabled）
  const task = s.tasks.find((x) => x.id === s.activeTaskId)
  if (task !== undefined) {
    const byTask = s.projects.find((p) => p.id === task.projectId && p.isGit)
    if (byTask !== undefined) return byTask.id
  }
  const bySel = s.projects.find((p) => p.id === s.selectedProjectId && p.isGit)
  if (bySel !== undefined) return bySel.id
  return s.projects.find((p) => p.isGit)?.id ?? null
}

/**
 * 建索引：每个任务 / 项目 / 连接 / 命令一条，带档位与自然序（匹配与总排序见 searchPalette）。
 * 任务组档位（2.9）：待答复（取 selectPendingTasks，不直读 attention）> 已打开且最近使用
 * （按 recentTaskIds 顺序，按 openTaskIds 过滤——关 tab 不会把 id 移出 MRU）> 其余运行中 > 最近活跃。
 */
export function indexPalette(s: PaletteSource, labels: PaletteLabels): PaletteEntry[] {
  const pendingRank = new Map(selectPendingTasks(s).map((p, i) => [p.taskId, i] as const))
  const mruRank = new Map(s.recentTaskIds.map((id, i) => [id, i] as const))
  const openSet = new Set(s.openTaskIds)
  const projectNames = new Map(s.projects.map((p) => [p.id, p.name] as const))
  const restRunning: TaskRecord[] = []
  const inactive: TaskRecord[] = []
  const ranks = new Map<string, { tier: number; order: number }>()
  for (const t of s.tasks) {
    const pending = pendingRank.get(t.id)
    if (pending !== undefined) {
      ranks.set(t.id, { tier: 0, order: pending })
      continue
    }
    const mru = openSet.has(t.id) ? mruRank.get(t.id) : undefined
    if (mru !== undefined) {
      ranks.set(t.id, { tier: 1, order: mru })
      continue
    }
    if (t.status === 'running') restRunning.push(t)
    else inactive.push(t)
  }
  // 第 3 / 4 档按最近活跃倒序编号（并列保持任务原序：sort 稳定）
  const byRecency = (list: readonly TaskRecord[], tier: number): void => {
    const sorted = [...list].sort((a, b) => timeOf(b.lastActiveAt) - timeOf(a.lastActiveAt))
    sorted.forEach((t, i) => ranks.set(t.id, { tier, order: i }))
  }
  byRecency(restRunning, 2)
  byRecency(inactive, 3)

  const tasks: PaletteEntry[] = s.tasks.map((t): PaletteEntry => {
    const rank = ranks.get(t.id) ?? { tier: 3, order: 0 }
    return {
      key: `task:${t.id}`,
      group: 'tasks',
      kind: 'task',
      taskId: t.id,
      label: t.name,
      detail: projectNames.get(t.projectId) ?? '',
      path: t.cwd,
      fields: taskFields(t),
      disabled: false,
      tier: rank.tier,
      order: rank.order
    }
  })
  const projects: PaletteEntry[] = s.projects.map((p): PaletteEntry => ({
    key: `project:${p.id}`,
    group: 'projects',
    kind: 'project',
    projectId: p.id,
    label: p.name,
    detail: p.dir,
    path: p.dir,
    fields: projectFields(p),
    disabled: false,
    tier: 0,
    order: 0
  }))
  const connections: PaletteEntry[] = s.connections.map((c): PaletteEntry => {
    const at = `${c.user}@${c.host}`
    return {
      key: `connection:${c.id}`,
      group: 'connections',
      kind: 'connection',
      connectionId: c.id,
      label: c.name,
      detail: at,
      path: at,
      fields: connectionFields(c),
      disabled: false,
      tier: 0,
      order: 0
    }
  })
  const command = (
    commandId: PaletteCommandId,
    label: string,
    disabled: boolean,
    detail = ''
  ): PaletteEntry => ({
    key: `command:${commandId}`,
    group: 'commands',
    kind: 'command',
    commandId,
    label,
    detail,
    path: '',
    fields: lowerFields([label]),
    disabled,
    tier: 0,
    order: COMMAND_ORDER[commandId]
  })
  const commands: PaletteEntry[] = []
  // SSH 视图下项目侧栏整栏被卸载、newTaskRequest 没有消费者——「新建任务」不列出
  if (!s.sshActive) {
    const selectedName =
      s.selectedProjectId === null ? '' : (projectNames.get(s.selectedProjectId) ?? '')
    commands.push(command('newTask', labels.newTask, s.selectedProjectId === null, selectedName))
  }
  const gitTarget = resolveGitWorkbenchTarget(s)
  commands.push(
    command(
      'git',
      labels.git,
      gitTarget === null,
      gitTarget === null ? '' : (projectNames.get(gitTarget) ?? '')
    )
  )
  commands.push(command('sheet', labels.sheet, false))
  // 第 2 步 W1（确认单 1.2/1.3）：终端 / SSH 终端命令（open 类、无副作用，2.7 口径扩展）
  const termTarget = resolveTerminalTarget(s)
  commands.push(command('term', labels.term, termTarget === null))
  const sshTermCid = s.sshConsoleCid ?? s.connections[0]?.id ?? null
  commands.push(command('sshterm', labels.sshTerm, sshTermCid === null))
  return [...tasks, ...projects, ...connections, ...commands]
}

/** 0 = 前缀命中，1 = 子串命中，-1 = 不中（多字段取最好）。只做子串，不做模糊子序列（2.9：中文任务名下噪声大） */
function matchQuality(fields: readonly string[], needle: string): number {
  let best = -1
  for (const f of fields) {
    if (f.startsWith(needle)) return 0
    if (best < 0 && f.includes(needle)) best = 1
  }
  return best
}

/**
 * 匹配 + 排序：输入以 `>` 开头只看命令组（其后的词按命令名过滤）。
 * 排序键依次为 分组 → 档位 → 匹配质量（前缀先于子串）→ 自然序；空输入返回全部（自然序）。
 * 「在等我的」无条件放最前：档位优先于匹配质量。
 */
export function searchPalette(entries: readonly PaletteEntry[], rawQuery: string): PaletteEntry[] {
  const text = rawQuery.trim()
  const commandsOnly = text.startsWith('>')
  const needle = (commandsOnly ? text.slice(1) : text).trim().toLowerCase()
  const matched: Array<{ entry: PaletteEntry; quality: number }> = []
  for (const entry of entries) {
    if (commandsOnly && entry.group !== 'commands') continue
    const quality = needle === '' ? 0 : matchQuality(entry.fields, needle)
    if (quality < 0) continue
    matched.push({ entry, quality })
  }
  matched.sort(
    (a, b) =>
      GROUP_ORDER[a.entry.group] - GROUP_ORDER[b.entry.group] ||
      a.entry.tier - b.entry.tier ||
      a.quality - b.quality ||
      a.entry.order - b.entry.order
  )
  return matched.map((m) => m.entry)
}

/** 「打开 Git 工作台」：与 App.tsx 的 Ctrl+Shift+D 同一 store 动作（openGitPanel）与同一目标解析 */
export function openGitWorkbench(
  s: Pick<
    StoreState,
    'projects' | 'tasks' | 'activeTaskId' | 'selectedProjectId' | 'gitPanel' | 'openGitPanel' | 'activateGit'
  >
): void {
  const target = resolveGitWorkbenchTarget(s)
  if (target === null) return
  // 已开则置前。不做那条快捷键的「已在前台 → 回终端」切换——命令的名义是「打开」
  if (s.gitPanel !== null) s.activateGit()
  else s.openGitPanel(target)
}

/**
 * 执行一条结果（Enter / 点击）。只做跳转与无副作用的打开类命令（2.7）。
 * 面板自身的关闭由调用方在执行前完成；这里的 setPaletteOpen 只是让「关面板再开一览」不依赖调用顺序。
 * 任务类跳转会额外请求装配层聚焦终端（requestTerminalFocus）；项目 / 连接 / 命令不请求。
 */
export function runPaletteEntry(entry: PaletteEntry, s: StoreState): void {
  switch (entry.kind) {
    case 'task':
      // 等同单击任务行（侧栏「最近」区块同一调用）：开 tab；非 running 自动恢复（2.10），running 只切过去
      s.openTaskAutoResume(entry.taskId)
      // 面板只切 store 状态；终端 DOM 的聚焦由装配层监听 terminalFocusTick 后调 focusActiveTerminal
      //（与通知点击 / 收件箱「前往」同一契约）。跳到「已在前台 Git 面板后的同一任务」这类场景没有
      // tab 切换、TerminalView 的聚焦 effect 不会触发，全靠这一次请求把焦点落回终端
      useAppStore.getState().requestTerminalFocus()
      return
    case 'project':
      s.selectProject(entry.projectId)
      // SSH 视图下项目侧栏整栏被卸载——只改选中项用户看不见，等于白选。切回开发视图让结果可见：
      // 与 TabBar 从 SSH 切回任务同一复位（只换前台，SSH 台留存、不断 shell）
      if (s.sshActive) useAppStore.setState({ sshActive: false })
      return
    case 'connection':
      // 与 SSH 侧栏行点击同一动作：不带目录（裸进，不注入改目录脚本）
      void s.openSshConsole(entry.connectionId)
      return
    case 'command':
      if (entry.commandId === 'newTask') s.requestNewTask(s.selectedProjectId)
      else if (entry.commandId === 'git') openGitWorkbench(s)
      else if (entry.commandId === 'term') {
        const target = resolveTerminalTarget(s)
        if (target !== null) {
          if (target.kind === 'local') void s.openTermLocal(target.projectId)
          else void s.openSshConsole(target.connectionId, target.dir)
        }
      } else if (entry.commandId === 'sshterm') {
        const cid = s.sshConsoleCid ?? s.connections[0]?.id
        if (cid !== undefined) void s.openSshConsole(cid)
      } else {
        s.setPaletteOpen(false)
        s.setShortcutSheetOpen(true)
      }
  }
}

// ── 组件 ──────────────────────────────────────────────────────────────────

const LIST_ID = 'command-palette-list'
const optionId = (index: number): string => `command-palette-option-${index}`
const groupId = (group: PaletteGroup): string => `command-palette-group-${group}`

/** 空结果态「最近使用」最多列几条（面板高度有限；更早的靠输入过滤到达） */
const EMPTY_RECENT_MAX = 8

/**
 * 空结果态的「最近使用」：按 recentTaskIds（会话内 MRU）顺序取仍存在的任务，不看 tab 是否打开
 * ——点过去走 openTaskAutoResume，与侧栏「最近」区块同义。
 */
function recentEntries(
  entries: readonly PaletteEntry[],
  recentTaskIds: readonly string[]
): PaletteEntry[] {
  const byKey = new Map(entries.map((e) => [e.key, e] as const))
  const out: PaletteEntry[] = []
  for (const id of recentTaskIds) {
    if (out.length >= EMPTY_RECENT_MAX) break
    const entry = byKey.get(`task:${id}`)
    if (entry !== undefined && entry.kind === 'task') out.push(entry)
  }
  return out
}

const GROUP_LABEL_KEYS: Record<PaletteGroup, MessageKey> = {
  tasks: 'palette.group.tasks',
  projects: 'palette.group.projects',
  connections: 'palette.group.connections',
  commands: 'palette.group.commands'
}

/** 各类条目的行首图标（任务行不用它：渲染处直接放状态点） */
function iconFor(entry: PaletteEntry): IconName {
  switch (entry.kind) {
    case 'project':
      return 'folder'
    case 'connection':
      return 'server'
    case 'command':
      return entry.commandId === 'newTask' ? 'plus' : entry.commandId === 'git' ? 'git-branch' : 'keyboard'
    default:
      return 'terminal'
  }
}

/** 当前项按 key 记：列表因 store 变化增减时不串行。key 已不在或已禁用 → 落到首个可用项；全不可用 → -1 */
function activeIndexOf(visible: readonly PaletteEntry[], key: string | null): number {
  if (key !== null) {
    const i = visible.findIndex((e) => e.key === key)
    if (i >= 0 && !visible[i].disabled) return i
  }
  return visible.findIndex((e) => !e.disabled)
}

/** 从 from 沿 dir 找下一个可用项（禁用项跳过，两端环绕）；没有可用项返回 -1 */
function nextEnabled(visible: readonly PaletteEntry[], from: number, dir: 1 | -1): number {
  for (let step = 1; step <= visible.length; step++) {
    const i = (from + dir * step + visible.length) % visible.length
    if (!visible[i].disabled) return i
  }
  return -1
}

/** 已排序的结果按相邻分组切块（组序即结果序，不再排序）；offset = 块内首项在整表里的下标 */
interface PaletteBlock {
  group: PaletteGroup
  /** 组标题文案键：缺省取分组名；空结果态的「最近使用」块改用 palette.recent */
  label: MessageKey
  offset: number
  items: PaletteEntry[]
}

function groupConsecutive(list: readonly PaletteEntry[]): PaletteBlock[] {
  const blocks: PaletteBlock[] = []
  list.forEach((entry, index) => {
    const last = blocks[blocks.length - 1]
    if (last !== undefined && last.group === entry.group) last.items.push(entry)
    else {
      blocks.push({ group: entry.group, label: GROUP_LABEL_KEYS[entry.group], offset: index, items: [entry] })
    }
  })
  return blocks
}

/** 面板本体：只在打开期间挂载，所以「挂载」= 「打开」、「卸载」= 「关闭」 */
function PaletteDialog({ onClose }: { onClose: () => void }): ReactElement {
  const t = useI18n()
  const [query, setQuery] = useState('')
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // 挂载那一刻的焦点元素（此时输入框还没被聚焦）：关闭时还给它（确认单 2.12）
  const [restoreTarget] = useState<HTMLElement | SVGElement | null>(() =>
    document.activeElement instanceof HTMLElement || document.activeElement instanceof SVGElement
      ? document.activeElement
      : null
  )

  const tasks = useAppStore((s) => s.tasks)
  const projects = useAppStore((s) => s.projects)
  const connections = useAppStore((s) => s.connections)
  const openTaskIds = useAppStore((s) => s.openTaskIds)
  const recentTaskIds = useAppStore((s) => s.recentTaskIds)
  const activityMap = useAppStore((s) => s.activityMap)
  const attention = useAppStore((s) => s.attention)
  const answerPendings = useAppStore((s) => s.answerPendings)
  const selectedProjectId = useAppStore((s) => s.selectedProjectId)
  const activeTaskId = useAppStore((s) => s.activeTaskId)
  const sshConsoleCid = useAppStore((s) => s.sshConsoleCid)
  const sshActive = useAppStore((s) => s.sshActive)
  const gitPanel = useAppStore((s) => s.gitPanel)

  const labels = useMemo<PaletteLabels>(
    () => ({
      newTask: t('palette.cmd.newTask'),
      git: t('palette.cmd.git'),
      sheet: t('palette.cmd.sheet'),
      term: t('palette.cmd.term'),
      sshTerm: t('palette.cmd.sshTerm')
    }),
    [t]
  )
  const entries = useMemo(
    () =>
      indexPalette(
        {
          tasks,
          projects,
          connections,
          openTaskIds,
          recentTaskIds,
          activityMap,
          attention,
          answerPendings,
          selectedProjectId,
          activeTaskId,
          sshConsoleCid,
          sshActive,
          gitPanel
        },
        labels
      ),
    [
      tasks,
      projects,
      connections,
      openTaskIds,
      recentTaskIds,
      activityMap,
      attention,
      answerPendings,
      selectedProjectId,
      activeTaskId,
      sshConsoleCid,
      sshActive,
      gitPanel,
      labels
    ]
  )
  const results = useMemo(() => searchPalette(entries, query), [entries, query])
  // 空结果不留死路（2.11）：没有匹配时列表位置改列「最近使用」（仍是 option——键盘 ↑↓ / Enter 同样可用）
  const recents = useMemo(() => recentEntries(entries, recentTaskIds), [entries, recentTaskIds])
  const showingRecents = results.length === 0
  const visible = showingRecents ? recents : results
  // 选择器只取原数组（稳定引用），查找在 memo 里做
  const taskById = useMemo(() => new Map(tasks.map((x) => [x.id, x] as const)), [tasks])

  const activeIndex = activeIndexOf(visible, activeKey)

  const blocks: PaletteBlock[] = showingRecents
    ? recents.length === 0
      ? []
      : [{ group: 'tasks', label: 'palette.recent', offset: 0, items: recents }]
    : groupConsecutive(visible)

  // 当前项跟随滚动（列表超高时键盘移到可视区外要能看见）。scrollIntoView 可选调用：jsdom 没有这个 API
  useEffect(() => {
    if (activeIndex < 0) return
    document.getElementById(optionId(activeIndex))?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, visible])

  const restoreFocus = useCallback((): void => {
    // 打开前的元素可能已被卸载（跳转关掉了它所在的视图）——游离节点不聚焦
    if (restoreTarget !== null && restoreTarget.isConnected) {
      restoreTarget.focus({ preventScroll: true })
    }
  }, [restoreTarget])

  useEffect(() => {
    inputRef.current?.focus()
    // 卸载 = 关闭（Esc / 执行 / 宿主从外部关）：焦点还给打开前的元素
    return restoreFocus
  }, [restoreFocus])

  const execute = (entry: PaletteEntry): void => {
    if (entry.disabled) return // 禁用项：不动作，也不关面板
    // 先把焦点还给打开前的元素、再关面板：面板卸载的同一拍若有后继浮层挂载（如「快捷键一览」），
    // 它记到的「打开前元素」才是真正的原点，而不是即将卸载的本输入框
    restoreFocus()
    onClose()
    runPaletteEntry(entry, useAppStore.getState())
  }

  const move = (dir: 1 | -1): void => {
    if (visible.length === 0) return
    const next =
      activeIndex >= 0 ? nextEnabled(visible, activeIndex, dir) : visible.findIndex((e) => !e.disabled)
    if (next >= 0) setActiveKey(visible[next].key)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    // 输入法组合期：方向键在候选词间移动、Enter 是「上屏」——都不是面板的导航 / 执行（中文任务名是主场景）
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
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
        if (visible.length === 0) break // 没有结果时保留输入框自身的光标移动
        e.preventDefault()
        const i =
          e.key === 'Home'
            ? visible.findIndex((x) => !x.disabled)
            : visible.findLastIndex((x) => !x.disabled)
        if (i >= 0) setActiveKey(visible[i].key)
        break
      }
      case 'Enter':
        e.preventDefault()
        if (activeIndex >= 0) execute(visible[activeIndex])
        break
      case 'Tab':
        // 面板里只有输入框一个可聚焦控件：放行 Tab 焦点会穿到遮罩背后的页面。当作上 / 下移动
        e.preventDefault()
        move(e.shiftKey ? -1 : 1)
        break
      default:
        break
    }
  }

  return (
    <div
      className="cpal"
      role="dialog"
      aria-modal="true"
      aria-label={t('palette.placeholder')}
      data-testid="command-palette"
    >
      <div className="cpal-input">
        <Icon name="search" />
        <input
          ref={inputRef}
          className="cpal-q"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-label={t('palette.placeholder')}
          aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
          placeholder={t('palette.placeholder')}
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setQuery(e.target.value)
            setActiveKey(null) // 结果集变了：高亮回到第一项
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="cpal-body">
        {showingRecents && (
          <div className="cpal-empty">
            <div className="cpal-empty-title">{t('palette.emptyTitle')}</div>
            <div className="cpal-empty-hint">{t('palette.emptyHint')}</div>
          </div>
        )}
        <ul
          className="cpal-list"
          id={LIST_ID}
          role="listbox"
          // 空结果态列表里放的是「最近使用」而非匹配结果：给列表箱命名，读屏不致误解
          aria-label={showingRecents && recents.length > 0 ? t('palette.recent') : undefined}
          // 列表上按下鼠标不让输入框失焦（点了禁用项之后键盘仍然可用）
          onMouseDown={(e) => e.preventDefault()}
        >
          {blocks.map((block) => (
            <li key={block.group} role="group" aria-labelledby={groupId(block.group)}>
              <div className="cpal-group" id={groupId(block.group)} role="presentation">
                {t(block.label)}
              </div>
              <ul className="cpal-group-items" role="presentation">
                {block.items.map((entry, i) => {
                  const index = block.offset + i
                  // 任务行用状态点（与树 / tab / 最近区块同一视觉语言；待答复的红色感叹号在面板里同样可辨）
                  const task = entry.kind === 'task' ? taskById.get(entry.taskId) : undefined
                  const hintKey: MessageKey =
                    entry.kind === 'task' || entry.kind === 'command'
                      ? 'palette.hint.enter'
                      : 'palette.hint.open'
                  return (
                    <li
                      key={entry.key}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === activeIndex}
                      aria-disabled={entry.disabled || undefined}
                      data-key={entry.key}
                      className="cpal-item"
                      title={entry.path !== '' ? entry.path : undefined}
                      onMouseEnter={() => {
                        if (!entry.disabled) setActiveKey(entry.key)
                      }}
                      onClick={() => execute(entry)}
                    >
                      <span className="cpal-icon">
                        {task !== undefined ? <TaskStatusDot task={task} /> : <Icon name={iconFor(entry)} />}
                      </span>
                      <span className="cpal-label">{entry.label}</span>
                      {entry.detail !== '' ? <span className="cpal-path">{entry.detail}</span> : null}
                      <span className="cpal-hint" aria-hidden="true">
                        {t(hintKey)}
                      </span>
                    </li>
                  )
                })}
              </ul>
            </li>
          ))}
        </ul>
      </div>
      <div className="cpal-foot">
        <span>{t('palette.footNav')}</span>
        <span>{t('palette.footRun')}</span>
        <span>{t('palette.footCmd')}</span>
        {/* 结果数按匹配数记：空结果态显示 0，与「无匹配」一致 */}
        <span className="cpal-count">{t('palette.resultCount', { n: results.length })}</span>
      </div>
    </div>
  )
}

/**
 * 命令面板（无 props：状态全部来自 store）。受 `paletteOpen` 控制——关闭时返回 null，
 * 所以宿主既可以常驻挂载 `<CommandPalette />`，也可以 `{paletteOpen && <CommandPalette />}`。
 *
 * - 经 useEscapeClose 入 Esc 栈（active = paletteOpen）：Esc 只关最上层，store 的 overlayDepth 据此
 *   得出「有浮层打开」；关闭时不占栈位。
 * - 经 portal 挂 document.body：层级 230 / 240（契约 C-13）落在根层叠上下文，与对话框（300）、
 *   右键菜单（200）直接可比，不受宿主所在容器影响。
 * - 面板本体包在 SurfaceBoundary 里（5.4）：面板内抛错只塌面板并给「重试」，遮罩与 Esc 仍可用。
 *   触发键、与其它浮层的互斥由快捷键宿主负责，这里不管。
 */
export function CommandPalette(): ReactElement | null {
  const open = useAppStore((s) => s.paletteOpen)
  const close = useCallback((): void => {
    useAppStore.getState().setPaletteOpen(false)
  }, [])
  useEscapeClose(close, open)
  if (!open) return null
  return createPortal(
    <>
      {/* 遮罩：按下即关（与 SidebarMenu 的「点外部关闭」同为 mousedown 语义）；焦点由面板卸载时还原 */}
      <div className="cpal-scrim" onMouseDown={close} />
      <div className="cpal-slot">
        <SurfaceBoundary>
          <PaletteDialog onClose={close} />
        </SurfaceBoundary>
      </div>
    </>,
    document.body
  )
}
