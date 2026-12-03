import { create } from 'zustand'
import type {
  AnswerPendingInfo,
  AnswerResolvedEvent,
  AnswerRuntimeState,
  AgentId,
  AttentionKind,
  DesktopNotifyFlags,
  TaskAttentionEvent,
  AppUpdateInfo,
  ConnectionRecord,
  ConnectionRuntimeState,
  ConnectionStateChangedEvent,
  CreateTaskOptions,
  DiffFileDetail,
  DiffFileEntry,
  HandoffSuggestEvent,
  ProjectRecord,
  ProviderRegistryState,
  PtyDataEvent,
  RemoveTaskOptions,
  StopTaskOptions,
  RemoteServerLogEvent,
  ReviewHintEvent,
  ResumeRiskResult,
  SshClosedEvent,
  SshDataEvent,
  TaskActivityEvent,
  TaskRecord,
  TaskUsageSnapshot
} from '../../shared/types'
import {
  applyDomTheme,
  loadTermFollowsTheme,
  loadTheme,
  onSystemThemeChange,
  persistTermFollowsTheme,
  persistTheme,
  resolveTheme
} from './theme'
import type { EffectiveTheme, Theme } from './theme'
import { escapeStackSize, subscribeEscapeStack } from './hooks/escape-stack'
import { defaultDesktopNotifyFlags, resolveDesktopNotifyFlags } from '../../shared/desktop-notify'
import { normalizeContextWindowTokens } from '../../shared/context-window'

// ── PTY 数据轻量 pub-sub（高频流，不进 zustand）────────────────────────
// App mount 时经 initListeners 把 window.cwb.onPtyData 一次性接到 emitTaskData，
// TerminalPanel 按任务订阅 subscribeTaskData，避免每帧触发 React 渲染。

type TaskDataListener = (data: string) => void

const taskDataListeners = new Map<string, Set<TaskDataListener>>()

/**
 * v1.7.5 未订阅任务的待放数据（回放竞态修复——用户实测「连接后首开任务无上下文，
 * 关掉重开才有」）：连接成功瞬间 reconcile 的 task.attach 回放先于 React 挂终端
 * 订阅到达，此前无监听即丢弃 → 首开空白。现在缓冲之，订阅时先冲放。
 * 上限对齐 xterm scrollback 量级（超限丢最旧）。
 */
const taskDataPending = new Map<string, string[]>()
const TASK_DATA_PENDING_CAP = 2_000_000 // v2.1.4：≥ server 回放 1.5MB（防无监听期截断丢最旧→mid-escape 乱码）

export function subscribeTaskData(taskId: string, cb: TaskDataListener): () => void {
  let set = taskDataListeners.get(taskId)
  if (!set) {
    set = new Set()
    taskDataListeners.set(taskId, set)
  }
  set.add(cb)
  // 先冲放缓冲（订阅前到达的回放/输出）——新终端完整拿到历史上下文
  const pending = taskDataPending.get(taskId)
  if (pending !== undefined && pending.length > 0) {
    taskDataPending.delete(taskId)
    for (const d of pending) cb(d)
  }
  return () => {
    const s = taskDataListeners.get(taskId)
    if (!s) return
    s.delete(cb)
    if (s.size === 0) taskDataListeners.delete(taskId)
  }
}

/** 任务删除时清待放缓冲（防陈旧内存） */
export function discardTaskData(taskId: string): void {
  taskDataPending.delete(taskId)
}

export function emitTaskData(e: PtyDataEvent): void {
  taskLastDataAt.set(e.taskId, Date.now())
  taskDataSeen.add(e.taskId) // v2.0.2 首开自愈判据：本会话收到过数据=有上下文
  const set = taskDataListeners.get(e.taskId)
  if (set !== undefined && set.size > 0) {
    for (const cb of set) cb(e.data)
    return
  }
  // 无监听（tab 未开/终端未挂）——缓冲最近数据而非丢弃（见 taskDataPending 注释）
  const arr = taskDataPending.get(e.taskId) ?? []
  arr.push(e.data)
  let size = arr.reduce((n, s) => n + s.length, 0)
  while (size > TASK_DATA_PENDING_CAP && arr.length > 1) size -= arr.shift()!.length
  taskDataPending.set(e.taskId, arr)
}

/** 各任务最近一次 PTY 输出时间戳（v3.2 activityMap 无条目时的字节启发兜底源） */
const taskLastDataAt = new Map<string, number>()

/**
 * v2.0.2 首开自愈（远程任务失同步根治）：本会话收到过 PTY 数据的任务集
 * （emitTaskData 落名）+ 已自愈任务集（每任务一次，防循环）。
 * 背景（server.log 实证）：客户端重启后偶发「任务记录 running 而 server 注册表
 * 已无此任务」（任务在客户端切换间隙真死/失认领）——首开必空白（resize unknown），
 * 此前须手动关掉再打开（respawn claude --resume 才带回上下文）。现由 store 在
 * running→exited 且零数据时自动代发一次 resume，等价替用户完成该动作。
 */
const taskDataSeen = new Set<string>()
const taskAutoHealed = new Set<string>()

export function getLastDataAt(taskId: string): number | undefined {
  return taskLastDataAt.get(taskId)
}

// ── SSH 远程模式（S6）──────────────────────────────────────────────────

/** 连接运行时状态条目（5.4=A：独立运行时维度，不落盘；attempt=自动重连序号） */
export interface ConnectionStateEntry {
  state: ConnectionRuntimeState
  /** state='reconnecting' 时的自动重连尝试序号（5.7=A 指数退避） */
  attempt?: number
}

/** 侧栏持久化键（3.7/3.8/3.10；S1 批0 锁键——renderer 经 setAppSettings 写，main 仅存取） */
export interface SidebarPrefs {
  sidebarWidth?: number
  sidebarCollapsedPersist?: boolean
  serverNodesCollapsed?: Record<string, boolean>
  /** 第 2 步 W3（确认单 6.2）：SSH 侧栏分组（目录）节折叠态 */
  sshGroupCollapsed?: Record<string, boolean>
  /** v2.0 文件面板 per-connection 目录记忆 */
  filesPanelPath?: Record<string, string>
  /** v2.1.0 SSH 纯终端 per-connection 分栏比例 */
  sshSplit?: Record<string, number>
  /**
   * v2.3.0 桌面提醒开关（确认单 1.19=A：独立一组，存本机 settings.json）。
   * 与 sidebar 系列键同一白名单通道读入（loadSidebarPrefs）；缺省不落键，
   * 读回时经 resolveDesktopNotifyFlags 补齐成完整开关组——加载完成前为 undefined，
   * 消费点仍以 `?? defaultDesktopNotifyFlags()` 兜底。
   */
  desktopNotify?: DesktopNotifyFlags
  /** P3：新建任务默认 agent CLI（经 getAppSettings 白名单读入） */
  defaultAgentId?: AgentId
  /** v2.4.0 上下文窗口 token 数（经 getAppSettings 白名单读入，缺省 200k） */
  contextWindowTokens?: number
  /** v2.4.2 仅压缩不交接（不提示切换任务；缺省 false） */
  compactOnly?: boolean
}

/** v2.0.1 侧栏作用域（用户确认原型 design/sidebar-scope-v2.html）：
 *  'all'=现行分组视图 | 'local'=仅本机 | 连接 id=仅该服务器项目 */
export type SidebarScope = 'all' | 'local' | string

/** 作用域合法域集（连接删除后旧 id 失效 → 回退 all） */
export function normalizeSidebarScope(
  scope: SidebarScope,
  connectionIds: ReadonlyArray<string>
): SidebarScope {
  if (scope === 'all' || scope === 'local') return scope
  return connectionIds.includes(scope) ? scope : 'all'
}

/** 设置中心分类 id（v1.7.0 作用域化：本机 7 项 / 远程 7 项——见 SETTINGS_SECTIONS_OF）。
 *  'connections'=远程作用域的「连接与自检」（本机作用域不出现该分类）。 */
export type SettingsSectionId =
  | 'general'
  | 'connections'
  | 'providers'
  | 'cli'
  | 'agents'
  | 'proxy'
  | 'notify'
  | 'skills'
  | 'server'
  | 'about'

/** 侧栏宽度拖拽区间（3.7=A：240–480px） */
export const SIDEBAR_WIDTH_MIN = 240
export const SIDEBAR_WIDTH_MAX = 480
export const SIDEBAR_WIDTH_DEFAULT = 280

export function clampSidebarWidth(px: number): number {
  if (!Number.isFinite(px)) return SIDEBAR_WIDTH_DEFAULT
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(px)))
}

/**
 * 任务归属连接的运行时状态（本地任务=undefined）。
 * TaskStatusDot 连接态着色叠加（5.5）/ TerminalPanel 断连冻结层（5.3）共用。
 */
export function connectionStateOfTask(
  s: Pick<AppState, 'projects' | 'connectionStates'>,
  task: Pick<TaskRecord, 'projectId'>
): ConnectionStateEntry | undefined {
  const connId = s.projects.find((p) => p.id === task.projectId)?.connectionId
  return connId !== undefined ? s.connectionStates[connId] : undefined
}

/** 该任务此刻是否输入冻结（远程任务且连接态非 connected）——TerminalPanel 键入兜底用 */
export function isTaskInputFrozen(taskId: string): boolean {
  const s = useAppStore.getState()
  const task = s.tasks.find((t) => t.id === taskId)
  if (!task) return false
  const entry = connectionStateOfTask(s, task)
  return entry !== undefined && entry.state !== 'connected'
}

// ── v2.1.0 SSH 纯终端数据流（照 taskDataPending 缓冲先例——openSshShell 的
// 首包输出可能先于组件订阅到达，缓冲之；订阅时先冲放）──────────────────
const sshDataListeners = new Map<string, Set<(data: string) => void>>()
const sshDataPending = new Map<string, string[]>()
const SSH_DATA_PENDING_CAP = 800_000

// ── 第 2 步 W1 本机终端输出分发（xterm 直写；无缓冲需求——会话随 tab 挂载订阅）──
const termLocalDataListeners = new Map<string, Set<(data: string) => void>>()
function emitTermLocalData(id: string, data: string): void {
  const set = termLocalDataListeners.get(id)
  if (set === undefined) return
  for (const cb of set) cb(data)
}
export function subscribeTermLocalData(id: string, cb: (data: string) => void): () => void {
  let set = termLocalDataListeners.get(id)
  if (!set) {
    set = new Set()
    termLocalDataListeners.set(id, set)
  }
  set.add(cb)
  return () => {
    const s = termLocalDataListeners.get(id)
    if (!s) return
    s.delete(cb)
    if (s.size === 0) termLocalDataListeners.delete(id)
  }
}

export function subscribeSshData(
  connectionId: string,
  cb: (data: string) => void
): () => void {
  let set = sshDataListeners.get(connectionId)
  if (!set) {
    set = new Set()
    sshDataListeners.set(connectionId, set)
  }
  set.add(cb)
  const pending = sshDataPending.get(connectionId)
  if (pending !== undefined && pending.length > 0) {
    sshDataPending.delete(connectionId)
    for (const d of pending) cb(d)
  }
  return () => {
    const s = sshDataListeners.get(connectionId)
    if (!s) return
    s.delete(cb)
    if (s.size === 0) sshDataListeners.delete(connectionId)
  }
}

/** 清待放缓冲（关闭/换连接时） */
export function discardSshData(connectionId: string): void {
  sshDataPending.delete(connectionId)
}

/**
 * v2.1.3 原始流订阅（不冲放缓冲）——就绪门专用：subscribeSshData 订阅即冲放
 * 历史缓冲，banner 里以 `$ ` 结尾的旧块会让提示符正则瞬间误触发（用户实测
 * 「注入撞登录序列、卡续行需 Ctrl+C」根因）。此口只看订阅后的新输出。
 */
function onSshDataRaw(connectionId: string, cb: (data: string) => void): () => void {
  let set = sshDataListeners.get(connectionId)
  if (!set) {
    set = new Set()
    sshDataListeners.set(connectionId, set)
  }
  set.add(cb)
  return () => {
    const s = sshDataListeners.get(connectionId)
    if (!s) return
    s.delete(cb)
    if (s.size === 0) sshDataListeners.delete(connectionId)
  }
}

// ── v2.1.3 bootstrap 就绪门 + 分步注入 + OSC 7 回执确认 ─────────────────────
// v2.1.2 教训（用户实测：注入行被回显但不执行、需 Ctrl+C）：①门用 subscribeSshData
// 订阅即冲放历史，banner 旧提示符块瞬间击穿正则——注入撞在 sshd/bash 登录序列中间；
// ②整串「文本+回车」一包发出，echo 与 readline 启动交错。修法：原始订阅只看新
// 输出；注入分三步（回车同步→文本→回车提交）；发完等 OSC 7 回执，超时重试一次。
const sshBootstrapCancels = new Map<string, () => void>()
/**
 * v2.1.5：各台被「开发窗口/项目上下文」定向打开时给的目录——会话死重开时沿用
 * （rail 裸进的台无此记录，重开也不注入脚本）。
 */
const sshDirIntent = new Map<string, string>()

function cancelSshBootstrap(connectionId: string): void {
  sshBootstrapCancels.get(connectionId)?.()
  sshBootstrapCancels.delete(connectionId)
}

// ── 2026-12-03 远程 CodeBuddy 账号切换：交互式 SSH shell 注入 ────────────
// /login 是 TUI（↑↓ 选登录方式 + Enter），远程 exec 无 stdin，只能借 SSH PTY。
// 与 bootstrap 注入分开管理：key 用实例 sid，互不取消。
const sshAccountCancels = new Map<string, () => void>()
const CODEBUDDY_TUI_READY_RE =
  /(?:❯|›|Select login|登录方式|login method|输入 \/help|CodeBuddy Code|Welcome)/i

function cancelCodebuddyAccountInjection(sid: string): void {
  sshAccountCancels.get(sid)?.()
  sshAccountCancels.delete(sid)
}

/**
 * 就绪判定（只看新输出）：静默 400ms / 某拍以提示符结尾 / 8s 兜底，先到先注入；
 * 注入后等 OSC 7（\x1b]7;）回执，未到重试一轮（仅一次）。
 * v2.2.1（用户指令）：**仅定向打开**（dir 非空——任务/项目上下文带目录）才注入
 * cd+跟随钩子；裸进 SSH 终端不注入任何脚本（旧 v2.1.6「每次开台都装钩子」废止
 * ——用户实测裸进也看到 PROMPT_COMMAND 行；跟随语义只剩定向打开的会话）。
 */
function injectSshBootstrapWhenReady(connectionId: string, dir?: string): void {
  cancelSshBootstrap(connectionId)
  if (dir === undefined || dir.trim() === '') return // 裸进：直接连接，零注入
  // v2.2.1 定向开台（有目录意图）挂幕布：脚本回显不进视野，OSC 7 回执/超时揭幕
  useAppStore.setState((s) => ({
    sshBootVeiling: [...new Set([...s.sshBootVeiling, connectionId])],
    sshBootOkCids: s.sshBootOkCids.filter((c) => c !== connectionId)
  }))
  runBootstrapRound(connectionId, dir, true)
}

function runBootstrapRound(connectionId: string, dir: string | undefined, allowRetry: boolean): void {
  const timers: ReturnType<typeof setTimeout>[] = []
  let off: (() => void) | undefined
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    for (const t of timers) clearTimeout(t)
    off?.()
    sshBootstrapCancels.delete(connectionId)
    // v2.2.1 揭幕（幂等——无幕布也照跑，防状态滞留）
    useAppStore.setState((s) => ({ sshBootVeiling: s.sshBootVeiling.filter((c) => c !== connectionId) }))
  }
  sshBootstrapCancels.set(connectionId, finish)

  const fire = (): void => {
    if (done) return
    for (const t of timers) clearTimeout(t)
    off?.()
    off = undefined
    // 分步注入：①先把行清干净（首轮 \r 落定新鲜提示符；重试轮发 Ctrl+C，
    // 兼作卡在续行/半行输入时的脱困——否则整串会叠在旧输入后面）→ ②文本 → ③\r 提交
    window.cwb.writeSshShell(connectionId, allowRetry ? '\r' : '\u0003')
    timers.push(
      setTimeout(() => {
        // 引号纪律（v2.1.4 实测：整行不执行、界面停在 `>` 续行）：
        // `'` → `'\''` 只在「已处于单引号串内」时成立。此前把整段 hook 一并过
        // q()，落在非引号上下文 → bash 视作未闭合引号，cd 与钩子全不执行。
        // 现 hook 整体用单引号包裹、内部格式串改用双引号（printf 同样解析
        // \033/\007），内部再无单引号；只有 dir 走转义且确实处在引号串内。
        const sq = (v: string): string => v.replaceAll("'", `'\\''`)
        const hook =
          `PROMPT_COMMAND='printf "\\033]7;file://%s%s\\007" "$HOSTNAME" "$PWD"'`
        const text =
          dir !== undefined && dir.trim() !== ''
            ? `cd '${sq(dir.trim())}'; ${hook}`
            : hook
        window.cwb.writeSshShell(connectionId, text)
        timers.push(
          setTimeout(() => window.cwb.writeSshShell(connectionId, '\r'), 120)
        )
        // 回执确认：新输出里出现 OSC 7（\x1b]7;）即成功；超时重试一轮。
        // v2.2.1 成功标记先行（揭幕清屏的依据），再 finish（揭幕）
        off = onSshDataRaw(connectionId, (chunk) => {
          if (chunk.includes('\x1b]7;')) {
            useAppStore.setState((s) => ({
              sshBootOkCids: [...new Set([...s.sshBootOkCids, connectionId])]
            }))
            finish()
          }
        })
        timers.push(
          setTimeout(() => {
            if (done) return
            off?.()
            off = undefined
            if (allowRetry) {
              console.info('[cwb] ssh bootstrap 无 OSC 7 回执——重试一轮')
              runBootstrapRound(connectionId, dir, false)
            } else {
              finish()
            }
          }, 2_500)
        )
      }, 150)
    )
  }

  // 就绪门：只看订阅后的新输出（原始订阅不冲放）
  off = onSshDataRaw(connectionId, (chunk) => {
    if (done) return
    clearTimeout(timers[0])
    timers[0] = setTimeout(fire, 400)
    if (/(?:^|[\r\n])[^\r\n]*[$#%>]\s?$/.test(chunk)) fire()
  })
  timers.push(setTimeout(fire, 8_000))
}

export function emitSshData(e: SshDataEvent): void {
  const set = sshDataListeners.get(e.sid ?? e.connectionId)
  if (set !== undefined && set.size > 0) {
    for (const cb of set) cb(e.data)
    return
  }
  const arr = sshDataPending.get(e.connectionId) ?? []
  arr.push(e.data)
  let size = arr.reduce((n, x) => n + x.length, 0)
  while (size > SSH_DATA_PENDING_CAP && arr.length > 1) size -= arr.shift()!.length
  sshDataPending.set(e.connectionId, arr)
}

/**
 * v2.0.2 审查视图状态（主区审查模式）：单槽——同一时刻只审查一个目标
 * （projectId + cwd；worktree 任务传 worktree 路径）。文件清单/选中文件详情/
 * 加载与错误位；hunk 导航游标归组件本地（切文件即重置）。
 */
export interface ReviewState {
  projectId: string
  /** 审查目标目录（worktree 或项目根；main 侧 DiffList/DiffFile 的 cwd 参数） */
  cwd: string
  files: DiffFileEntry[]
  selectedPath: string | null
  detail: DiffFileDetail | null
  detailLoading: boolean
  /** 清单加载中（打开/刷新） */
  loading: boolean
  /** 清单错误文案（空=无错） */
  error: string
}

/**
 * S5 接线桩：远程项目注册。现契约 CWBApi.addProject(dir) 单参（本地注册语义）；
 * S5 将扩展可选 connectionId（契约变更走主控编译红流程）。桩期以宽签名调用——
 * mock（test-helpers）与 S5 落地后的 preload 均按 (dir, connectionId) 生效，
 * S5 前的真实 main 桩忽略第二参（差异即 NEEDS_CONTEXT，已随 S6 报告上报）。
 */
async function addProjectWithConnection(dir: string, connectionId: string): Promise<ProjectRecord> {
  const fn = window.cwb.addProject as unknown as (
    dir: string,
    connectionId?: string
  ) => Promise<ProjectRecord>
  return fn(dir, connectionId)
}

/**
 * connectFlow 失败 → 判定「需安装/升级 cwb-server」的错误信号：S2 未定形结构化
 * 错误码前以文案标记匹配（mock/真实实现统一在 message 带 'needInstall' 或
 * 'cwb-server' 字样，6.7=A 首连推送确认弹窗由此触发）；S2 联通后升级为结构化信号。
 */
const NEED_INSTALL_RE = /needinstall|cwb-server/i

/**
 * connectFlow 失败 → 判定「TOFU 首连待确认」的错误信号：main 侧 ConnectionsConnect
 * 对 hostKeyConfirm 类错误按 NEED_INSTALL_RE 先例在 message 前缀 [cwb:host-key-confirm]
 * （IPC 错误只保 message，ConnectionError 自定义字段不穿越序列化）。
 */
const HOST_KEY_CONFIRM_RE = /host-key-confirm/i

/** 错误文案中内嵌指纹的提取（SHA256:base64(32B)=43 字符无填充，与 ssh-keygen -lf 同源） */
const FINGERPRINT_RE = /(SHA256:[A-Za-z0-9+/]{43})/

/** server 日志环形缓冲上限（8.1=A：仅脱敏元数据，弹窗进度展示够用即可） */
const SERVER_LOG_CAP = 100

/** sidebarWidth 落盘去抖计时器（模块级——拖拽高频写只留最后一拍） */
let sidebarWidthPersistTimer: number | null = null

/** v2.0.2 审查流竞态序号（open/select/refresh/close 各自 ++；迟到响应按序号丢弃） */
let reviewSeq = 0

// ── app store ──────────────────────────────────────────────────────────

/** v2.3.0 注意力条目：一段 awaiting 的累计信息（离开 awaiting 即删除，见 S1a） */
export interface AttentionEntry {
  /** 本段最早时刻（epoch ms；「已等」文案） */
  firstAt: number
  lastAt: number
  /** 本段第几次待答复 hook */
  seq: number
  /** 最近一条事件的问题数 */
  questions: number
  /** 本段累计问题数（「N 个问题」） */
  episodeQuestions: number
  /** 本段出现过的事件种类（去重，保持出现顺序） */
  kinds: AttentionKind[]
}

/** 待答复类事件种类（其余 stop / stopFailure / exit = 一段 awaiting 的结束，见到即删条目） */
const AWAITING_ATTENTION_KINDS: ReadonlySet<AttentionKind> = new Set<AttentionKind>([
  'permission',
  'question',
  'plan',
  'form'
])

/** selectPendingTasks 的输出条目（收件箱 / 角标 / 通知的共同数据源；kinds 只读） */
export interface PendingTask {
  taskId: string
  /** 本段最早时刻（epoch ms，「已等」文案）；无 attention 条目时记 0——排最前 */
  firstAt: number
  kinds: AttentionKind[]
  /** 本段累计问题数（「N 个问题」文案）；无 attention 条目时 0 */
  episodeQuestions: number
}

/**
 * v2.3.0「待处理集」纯派生（确认单 1.4：running ∧ awaiting，不看 tab 是否打开、不看连接态）。
 * 不另存列表——每次从状态现算，1.7 的「停止 / 退出 / 删除即移出」靠 running 谓词自然成立。
 * 挂起任务（answerPendings 含该任务）排除：1.9 顺延后的硬口径——挂起期间终端里没有可答的
 * 对话框，把人引过去是死路；第一步只做「排除」，answerPendings 的既有逻辑不动。
 * attention 条目只是附加信息（事件与活动态可能乱序到达）：缺条目者 firstAt 记 0 排最前。
 */
export function selectPendingTasks(
  s: Pick<AppState, 'tasks' | 'activityMap' | 'attention' | 'answerPendings'>
): PendingTask[] {
  const heldTaskIds = new Set(s.answerPendings.map((p) => p.pending.taskId))
  const out: PendingTask[] = []
  for (const t of s.tasks) {
    if (t.status !== 'running' || s.activityMap[t.id] !== 'awaiting' || heldTaskIds.has(t.id)) continue
    const entry = s.attention[t.id]
    out.push(
      entry === undefined
        ? { taskId: t.id, firstAt: 0, kinds: [], episodeQuestions: 0 }
        : { taskId: t.id, firstAt: entry.firstAt, kinds: entry.kinds, episodeQuestions: entry.episodeQuestions }
    )
  }
  // sort 稳定：firstAt 相同保持任务顺序
  return out.sort((a, b) => a.firstAt - b.firstAt)
}

/** 统一 tab 序列的条目（确认单 2.4：任务、Git、SSH 按显示顺序统一编号与循环） */
export type TabSeqItem =
  | { kind: 'task'; taskId: string }
  | { kind: 'git' }
  | { kind: 'ssh'; connectionId: string }
  | { kind: 'ssh-empty' }
  | { kind: 'term'; id: string }

/** 第 2 步 W1 本机终端记录（renderer 镜像；确认单 2.3 每项目单实例） */
export interface TermLocalRecord {
  id: string
  projectId: string
  cwd: string
  shell: string
  status: 'running' | 'exited'
  exitCode: number | null
}

/**
 * TabBar 渲染的 tab 逐项镜像（顺序与出现条件一致，见 components/TabBar.tsx）：
 * 已开任务 tab（按打开顺序；tasks 里已不存在的过滤掉）→ Git 虚拟 tab（审查视图与 Git 面板
 * 共用一个合并 tab，任一非空才出现）→ 每台 SSH 一个 tab → 零台空态占位（无台且 cid 非 null
 * 或 SSH 视图在前台）。cycleTab / jumpToTab（Ctrl+Tab / Ctrl+1..9）共用；TabBar 改渲染条件时
 * 这里要一起改。
 */
/** W6（2026-12-01）：SSH 控制台实例 id 解析——首实例 sid=cid（旧键全兼容），多实例 cid#n */
export const sidCidOf = (sid: string): string => {
  const i = sid.indexOf('#')
  return i < 0 ? sid : sid.slice(0, i)
}
export const sidIndexOf = (sid: string): number => {
  const i = sid.indexOf('#')
  return i < 0 ? 1 : Number(sid.slice(i + 1))
}

export function selectTabSequence(
  s: Pick<
    AppState,
    'tasks' | 'openTaskIds' | 'reviewState' | 'gitPanel' | 'sshOpenCids' | 'sshConsoleCid' | 'sshActive' | 'termLocals'
  >
): TabSeqItem[] {
  const seq: TabSeqItem[] = []
  for (const taskId of s.openTaskIds) {
    if (s.tasks.some((t) => t.id === taskId)) seq.push({ kind: 'task', taskId })
  }
  // 第 2 步 W1（确认单 2.4）：本机终端 tab 插任务与 Git 之间
  for (const t of s.termLocals) seq.push({ kind: 'term', id: t.id })
  if (s.reviewState !== null || s.gitPanel !== null) seq.push({ kind: 'git' })
  for (const connectionId of s.sshOpenCids) seq.push({ kind: 'ssh', connectionId })
  if (s.sshOpenCids.length === 0 && (s.sshConsoleCid !== null || s.sshActive)) {
    seq.push({ kind: 'ssh-empty' })
  }
  return seq
}

/**
 * cycleTab 的当前位置：从状态推断哪个 tab 在前台（与 TabBar 的 active 判定同口径）。
 * SSH 前台按当前台找（零台空态找占位，对不上即推断不出）；其次 Git 前台（审查与 Git 面板是
 * 同一个合并 tab）；再次 activeTaskId 对应的任务 tab。推断不出返回 -1。
 */
function currentTabIndex(
  s: Pick<AppState, 'activeTaskId' | 'reviewActive' | 'gitActive' | 'sshActive' | 'sshConsoleCid' | 'activeTermLocalId'>,
  seq: TabSeqItem[]
): number {
  if (s.sshActive) {
    return s.sshConsoleCid !== null
      ? seq.findIndex((x) => x.kind === 'ssh' && x.connectionId === s.sshConsoleCid)
      : seq.findIndex((x) => x.kind === 'ssh-empty')
  }
  if (s.gitActive || s.reviewActive) {
    const git = seq.findIndex((x) => x.kind === 'git')
    if (git >= 0) return git
  }
  if (s.activeTermLocalId !== null) {
    const term = seq.findIndex((x) => x.kind === 'term' && x.id === s.activeTermLocalId)
    if (term >= 0) return term
  }
  if (s.activeTaskId !== null) {
    const task = seq.findIndex((x) => x.kind === 'task' && x.taskId === s.activeTaskId)
    if (task >= 0) return task
  }
  return -1
}

/**
 * 第 2 步 W1 胶囊终端按钮目标解析（确认单 2.5 / 流程 E2）：SSH 前台 → 当前连接纯 SSH 终端；
 * 前台任务 → 本机项目=本机终端 / 远程项目=上下文 SSH 终端（任务目录）；无前台 → 选中项目同规则 →
 * null（置灰，随 Git 解析器口径）。
 */
export function resolveTerminalTarget(
  s: Pick<AppState, 'tasks' | 'activeTaskId' | 'projects' | 'selectedProjectId' | 'sshActive' | 'sshConsoleCid'>
): { kind: 'local'; projectId: string } | { kind: 'ssh'; connectionId: string; dir?: string } | null {
  if (s.sshActive) return s.sshConsoleCid !== null ? { kind: 'ssh', connectionId: s.sshConsoleCid } : null
  const fromProject = (pid: string, dir?: string): { kind: 'local'; projectId: string } | { kind: 'ssh'; connectionId: string; dir?: string } | null => {
    const p = s.projects.find((x) => x.id === pid)
    if (p === undefined) return null
    return p.connectionId === undefined
      ? { kind: 'local', projectId: p.id }
      : { kind: 'ssh', connectionId: p.connectionId, dir }
  }
  const task = s.tasks.find((t) => t.id === s.activeTaskId)
  if (task !== undefined) return fromProject(task.projectId, task.worktreePath ?? task.cwd)
  if (s.selectedProjectId !== null) return fromProject(s.selectedProjectId)
  return null
}

/**
 * 前台任务（确认单 1.21，桌面提醒的抑制依据）：有活动任务且它在前台可见才返回该 id，
 * 其余一律 null——有浮层遮挡（overlayDepth > 0，收件箱 / 命令面板 / 设置等入了 Esc 栈的浮层）、
 * 设置中心开着、Git / 审查 / SSH 在前台、或没有活动任务。initListeners 据此上报，
 * 值变化才发 IPC。
 */
export function selectForegroundTask(
  s: Pick<AppState, 'overlayDepth' | 'settingsOpen' | 'gitActive' | 'reviewActive' | 'sshActive' | 'activeTaskId'>
): string | null {
  if (s.overlayDepth > 0 || s.settingsOpen || s.gitActive || s.reviewActive || s.sshActive) return null
  return s.activeTaskId
}

interface AppState {
  projects: ProjectRecord[]
  tasks: TaskRecord[]
  selectedProjectId: string | null
  /** 已打开终端 tab 的任务 id，按打开顺序 */
  openTaskIds: string[]
  activeTaskId: string | null
  /**
   * 任务活动状态（v3.2 事件驱动）：taskId→'busy'|'awaiting'|'idle'。
   * 经 onTaskActivity 订阅落地（低频推送，入 zustand 可接受）；running 任务视觉
   * 优先查此表，无条目回退字节启发（见 statusVisual）。
   */
  activityMap: Partial<Record<string, TaskActivityEvent['activity']>>

  // ── v2.3.0 注意力与效率（契约 C-5；骨架由 S0b 落定，逻辑由 S1a 实现）────────
  /**
   * hook 级注意力条目（taskId → 本段 awaiting 的累计信息）。与 activityMap 的清理点同步；
   * 「待处理集」是纯派生（running ∧ awaiting ∧ 未被手机应答挂起），不另存列表。
   */
  attention: Partial<Record<string, AttentionEntry>>
  /** 待处理收件箱浮层 / 命令面板 / 快捷键一览的开合 */
  inboxOpen: boolean
  paletteOpen: boolean
  shortcutSheetOpen: boolean
  /** 打开中的浮层数（订阅 Esc 栈得出）：>0 即视为有遮挡——前台上报为 null、页面级键不分发 */
  overlayDepth: number
  /** 会话内「最近使用」的任务 tab（setActive 时前插去重，上限 20；命令面板排序用） */
  recentTaskIds: string[]
  /** 系统通知发送失败后的应用内提示（taskId=null 表示合并通知） */
  notifyFailedNotice: { taskId: string | null; at: number } | null
  /** 「新建任务」请求（命令面板与页面级快捷键同源；ProjectSidebar 消费 tick） */
  newTaskRequest: { projectId: string | null; tick: number } | null
  /** 「聚焦侧栏搜索」请求（tick 递增即触发一次） */
  sidebarSearchFocusTick: number
  /**
   * 「聚焦活动终端」请求（tick 递增即触发一次）。通知点击 / 收件箱「前往」只切 store 状态，
   * 终端 DOM 的聚焦由装配层（App）监听本 tick 后调 focusActiveTerminal——store 不碰 DOM。
   */
  terminalFocusTick: number
  /**
   * 页面级快捷键总开关：只门控 5 个既有页面级条目（Ctrl+N / F / B / Shift+D / Shift+S）。
   * 缺省 false——S7b 挂载快捷键宿主时旧行为不变；S8a 删除旧 effect 的同一改动里置 true。
   */
  pageShortcutsEnabled: boolean
  /** hook 级注意力事件落地（S1a 实现） */
  applyTaskAttention: (e: TaskAttentionEvent) => void
  /** 系统通知点击的落点（S1a 实现）：切到该任务（不自动恢复）；null = 退出 SSH 视图并开收件箱 */
  focusTaskFromNotice: (taskId: string | null) => void
  setInboxOpen: (open: boolean) => void
  setPaletteOpen: (open: boolean) => void
  setShortcutSheetOpen: (open: boolean) => void
  /** 在统一 tab 序列（任务 → Git → SSH）里循环 / 跳转（S1a 实现） */
  cycleTab: (dir: 1 | -1) => void
  jumpToTab: (index: number) => void
  dismissNotifyFailed: () => void
  requestNewTask: (projectId?: string | null) => void
  requestSidebarSearchFocus: () => void
  /** 请求聚焦活动终端（见 terminalFocusTick）；focusTaskFromNotice 切换成功后调用 */
  requestTerminalFocus: () => void
  /** 桌面提醒开关变更（写回本机 settings.json；S1a 实现） */
  setDesktopNotify: (patch: Partial<DesktopNotifyFlags>) => void

  /** v0.5①/③：Skills 弹窗开合 + v0.9 设置中心——折叠 rail、侧栏按钮多入口共用。
   *  v1.2.1：关于并入设置中心（同一弹窗的「关于」分类），不再有独立 aboutOpen；
   *  v1.2.2：ⓘ 入口删除（用户指令只保留 Skills 与设置）——关于仍可从设置左栏进入 */
  skillsOpen: boolean
  settingsOpen: boolean
  /** v1.0.8 面板内搜索浮层（作用于 activeTaskId 终端） */
  searchOpen: boolean

  /** v1.1.0 应用更新检查结果（启动静默检查/手动检查落地；侧栏版本按钮角标消费） */
  appUpdateInfo: AppUpdateInfo | null
  setAppUpdateInfo: (info: AppUpdateInfo | null) => void

  /** v0.5.3 主题：三态偏好（持久化）+ 解析后的生效值（system 跟随时随 OS 切换刷新） */
  theme: Theme
  effectiveTheme: EffectiveTheme
  setTheme: (t: Theme) => void
  /** 终端跟随界面主题（默认关：claude TUI ANSI 彩色在浅底上不可读，评审④-1） */
  termFollowsTheme: boolean
  setTermFollowsTheme: (on: boolean) => void

  loadAll: () => Promise<void>
  selectProject: (id: string) => void
  /** 打开目录流：pickDirectory→取消(null)则中止→addProject→选中 */
  openProjectFlow: () => Promise<void>
  removeProjectFlow: (id: string) => Promise<void>
  renameProjectFlow: (id: string, name: string) => Promise<void>

  createTaskFlow: (projectId: string, name: string, opts: CreateTaskOptions) => Promise<void>
  /** v2.2.2 opts.quiet=关任务窗口引发的停止——不推「已停止」到手机 */
  stopTaskFlow: (taskId: string, opts?: StopTaskOptions) => Promise<void>
  resumeTaskFlow: (taskId: string, cold?: boolean) => Promise<void>
  /** R1：陈旧会话恢复确认（null=无待决提示） */
  coldResume: (ResumeRiskResult & { taskId: string }) | null
  dismissColdResume: () => void
  /** 用户坚持恢复：带 cold=true 走首采样排除 + 60s 抑制 */
  proceedColdResume: () => Promise<void>
  /** 按推荐处理：写 handoff.md 并开新任务，不恢复旧会话 */
  handoffColdResume: () => Promise<void>
  removeTaskFlow: (taskId: string, opts: RemoveTaskOptions) => Promise<void>
  renameTaskFlow: (taskId: string, name: string) => Promise<void>
  /** 切换单任务"跳过权限确认"（v0.3.1）：仅元数据，下次 spawn 生效 */
  setTaskSkipPermissionsFlow: (taskId: string, on: boolean) => Promise<void>
  /** v1.4 任务级 provider/model 修改：仅元数据，下次 spawn/resume 生效；modelMode:'auto'=CLI 自主 */
  setTaskProviderFlow: (
    taskId: string,
    opts: { providerId?: string; model?: string; modelMode?: 'auto' | '' }
  ) => Promise<void>
  /** 第 2 步 W4（确认单 4.2）：taskId → 上下文占用快照（前台任务 2s 轮询回写） */
  usageByTask: Record<string, TaskUsageSnapshot>
  fetchTaskUsage: (taskId: string) => Promise<void>
  /** 4.1 主路线：PTY 注入 /model 热切换 */
  switchTaskModelInject: (taskId: string, model: string) => void
  /** 4.1 兜底路线：元数据改模型 + 停止 + resume 重启（v1.4 既有机制） */
  switchTaskModelRestart: (taskId: string, model: string) => Promise<void>

  /** v1.4 模型服务档案（启动 loadAll 拉取；任务行徽标/新建选择/编辑弹窗共用） */
  providers: ProviderRegistryState
  reloadProviders: () => Promise<void>

  // ── SSH 远程模式（S6）─────────────────────────────────────────────────
  /** 连接档案（启动拉取；设置中心「远程连接」与侧栏服务器节点数据源） */
  connections: ConnectionRecord[]
  /** 连接运行时状态（onConnectionState 推送落地；5.4=A 独立维度不落 tasks.json） */
  connectionStates: Record<string, ConnectionStateEntry>
  /** 远程 server 日志环形缓冲（≤100 条；安装弹窗进度消费。8.1=A 仅脱敏元数据） */
  serverLogs: RemoteServerLogEvent[]
  /** 侧栏持久化键（getAppSettings 启动拉取；写入经 setAppSettings） */
  uiSettings: SidebarPrefs
  /** v2.0.1 侧栏作用域（'all' | 'local' | 连接 id——消费点经 normalizeSidebarScope 归一） */
  sidebarScope: SidebarScope
  /** v2.0.1 文件面板目标连接（openFilesPanel 显式指定；null=回落首个已连接） */
  filesTargetConn: string | null
  /** server 安装/升级确认弹窗目标（connectFlow 的 needInstall 信号触发，6.7=A） */
  pendingServerInstall: { connectionId: string } | null

  // ── v2.0.2 git diff 审查（主区审查模式）─────────────────────────────
  /** 审查视图（null=未开；TabBar 虚拟「审查」tab 的数据源） */
  reviewState: ReviewState | null
  /** v2.2.5 Git 管理面板（虚拟 tab 单槽：projectId 绑定项目；数据在组件内自取） */
  gitPanel: { projectId: string } | null
  gitActive: boolean
  /** 审查视图是否处于前台（false=终端可见；tab 切换经 setActive 隐式落 false） */
  reviewActive: boolean
  /** 任务结束审查提示（main ReviewHint 推送；toast 消费，点开或超时清除） */
  reviewHint: ReviewHintEvent | null
  /** T1：上下文交接建议（TokenGovernor 推送；HandoffToast 消费） */
  handoffSuggest: HandoffSuggestEvent | null
  /** 打开/激活审查（同目标幂等激活；异目标重拉清单）。cwd 缺省=项目根 */
  openGitPanel: (projectId: string) => void
  activateGit: () => void
  closeGitPanel: () => void
  openReview: (projectId: string, cwd?: string) => Promise<void>
  /** 关闭审查（虚拟 tab 移除；下次打开重新拉快照） */
  closeReview: () => void
  /** 激活审查视图（虚拟 tab 点击 / Ctrl+Shift+D） */
  activateReview: () => void
  /** 选中审查文件（拉取单文件 diff 详情；竞态经序号守卫） */
  selectReviewFile: (path: string) => Promise<void>
  /** 刷新清单（保留仍在清单内的选中文件并重拉详情） */
  refreshReview: () => Promise<void>
  /** 关闭审查提示 toast */
  dismissReviewHint: () => void
  /** T1：关闭交接提示 */
  dismissHandoff: () => void
  /** T1：交接动作（切换并交接 / 稍后 / 仅压缩） */
  handoffCreateFlow: (taskId: string) => Promise<void>
  handoffSnoozeFlow: (taskId: string) => Promise<void>
  handoffCompactFlow: (taskId: string) => Promise<void>

  // ── v2.2.0 手机答复（待答复横幅 + 通道状态）────────────────────────────
  /** 待答复条目（本地挂起与远程挂起合并；resolved 到达按 pendingId 清除） */
  answerPendings: AnswerPendingInfo[]
  /** 通道状态（key=connectionId；'local'=本地配置视角） */
  answerStates: Record<string, AnswerRuntimeState>
  /** 最近一次「已由手机答复」提示（toast 消费；点击/超时清除） */
  answerNotice: AnswerResolvedEvent | null
  /** 收到待答复（去重并入横幅） */
  applyAnswerPending: (info: AnswerPendingInfo) => void
  /** 已处理（清横幅 + 手机作答提示） */
  applyAnswerResolved: (e: AnswerResolvedEvent) => void
  /** 通道状态更新 */
  applyAnswerState: (s: AnswerRuntimeState) => void
  /** 桌面中止挂起（「回电脑处理」；乐观清横幅，失败靠 resolved 广播兜底） */
  cancelAnswer: (pendingId?: string, taskId?: string, cid?: string) => void
  /** 关闭「已由手机答复」提示 */
  dismissAnswerNotice: () => void

  // ── v2.1.0 SSH 纯终端（不启 claude CLI——裸 shell + 文件面板分栏）────────
  /** SSH 控制台目标连接（null=未开；单槽——TabBar 虚拟 tab「SSH」） */
  sshConsoleCid: string | null
  /** SSH 控制台是否前台（false=任务/审查可见；三方互斥互切） */
  sshActive: boolean
  /** 当前 SSH 会话已结束（远端 exit/断连）——冻结层给重开按钮 */
  sshSessionDead: boolean
  /**
   * v2.1.5（用户需求：切换不同 SSH 连接=不同窗口）：本次运行中已开着的台——
   * 每连接一个独立 shell 会话+独立终端实例（回滚保留），切回即恢复，不重开。
   */
  sshOpenCids: string[]
  /** 第 2 步 W1 本机终端（确认单 2.3 粒度=项目+cwd）；activeTermLocalId 非 null = 终端前台 */
  termLocals: TermLocalRecord[]
  activeTermLocalId: string | null
  /** v2.1.5：各连接会话是否已结束（后台台的死态不污染当前台；sshSessionDead=当前台镜像） */
  sshDeadCids: string[]
  /**
   * v2.2.1 定向开台引导幕布（cid 集）：注入 cd+钩子完成前遮住该台终端——
   * 切目录脚本的回显与登录 banner 不进用户视野；OSC 7 回执（或超时兜底）揭幕。
   */
  sshBootVeiling: string[]
  /** v2.2.1 最近一次引导拿到 OSC 7 回执（成功）的 cid——揭幕时清屏（banner+脚本回显一并抹去） */
  sshBootOkCids: string[]
  /**
   * v2.1.1 目录跟随（用户需求：shell cd 后文件面板自动进入对应目录）：
   * OSC 7 / 初始定位写入，RemoteFilesPanel 按 seq 变化导航。
   */
  sshFollowDir: { sid?: string; connectionId: string; path: string; seq: number; source: 'osc' | 'explicit' } | null
  /** 目录跟随开关（默认开；关闭后 OSC 7 只更新不导航） */
  sshFollowEnabled: boolean
  /** 显式定位（项目菜单/任务上下文打开 SSH 终端直达项目目录） */
  setSshFollowDir: (connectionId: string, path: string, source?: 'osc' | 'explicit') => void
  setSshFollowEnabled: (on: boolean) => void
  /**
   * 打开/切换 SSH 控制台。**每连接一台**（v2.1.5）：已开着的连接切回即恢复
   * （会话与回滚都在），不关旧会话。dir=初始目录（仅开发窗口/项目上下文给）——
   * 有 dir 注入 cd + 跟随钩子；无 dir 只装跟随钩子（PROMPT_COMMAND 报告 cwd，
   * 不改目录）；从竖条裸进 SSH 视图不注入改目录的脚本。
   */
  openSshConsole: (connectionId: string, dir?: string) => Promise<void>
  /**
   * 2026-12-03：远程 CodeBuddy 账号切换——打开交互式 SSH 控制台，分步注入
   * `codebuddy` 与 `/login`|`/logout`，让用户在 TUI 里用 ↑↓/Enter 完成登录认证。
   */
  openCodebuddyAccountShell: (
    connectionId: string,
    command: '/login' | '/logout'
  ) => Promise<{ ok: boolean; sid?: string; error?: string }>
  cancelCodebuddyAccountShell: (sid: string) => void
  /** 关闭 SSH 控制台（断全部 shell，退出视图） */
  closeSshConsole: () => void
  /**
   * v2.1.6（用户需求：每台独立 tab）：只关一个连接的台——断该 shell、下其 tab；
   * 关的是当前台则切到其余任一台（无剩余=退出 SSH 视图）。
   */
  closeSshConsoleFor: (connectionId: string) => void
  /** v2.1.6：切到某个已开台（不重开 shell；TabBar 每台一 tab 的点击动作） */
  activateSshConsoleCid: (connectionId: string) => void
  /** 激活 SSH 控制台前台（虚拟 tab 点击 / Ctrl+Shift+S） */
  activateSshConsole: () => void
  /** 第 2 步 W1 本机终端：打开（每项目+cwd 单实例，已存在则聚焦）/ 聚焦 / 关闭 / 重开 */
  /** W6（2026-12-01）：tab 栏「复制连接」开同连接新实例（继承源台跟随目录） */
  duplicateSshConsole: (sid: string) => Promise<void>
  openTermLocal: (projectId: string, cwd?: string) => Promise<void>
  activateTermLocal: (id: string) => void
  closeTermLocal: (id: string) => Promise<void>
  reopenTermLocal: (id: string) => Promise<void>
  /**
   * v2.1.2：进入 SSH 视图（不要求已有连接）——左侧换服务器列表、主区给空态引导。
   * 打破「零连接死锁」：纯 SSH 连接唯一创建入口在 SSH 视图侧栏，而竖条入口原先
   * 要求 connections.length>0，零连接时永远进不去。选中/新建服务器后经
   * openSshConsole 落 cid 开终端。
   */
  openSshView: () => void
  /**
   * TOFU 首连待确认（connectFlow 的 hostKeyConfirm 信号触发——main 侧 ConnectionsConnect
   * 以 [cwb:host-key-confirm] token 前缀标记；设置页「测试连接」路径已有同等确认 UI，
   * 此处补齐侧栏/终端等直连入口：确认后写档案锁定指纹并自动重连）
   */
  pendingHostKeyConfirm: { connectionId: string; fingerprint: string } | null
  /** 保存连接档案的具体错误文案（saveConnectionFlow 失败落值；设置表单在通用文案旁展示） */
  connectionSaveError: string
  /** 连接失败的具体错误（connectFlow 非 needInstall/hostKeyConfirm 失败；轻提示浮层消费） */
  connectError: { connectionId: string; message: string } | null

  loadConnectionsFlow: () => Promise<void>
  /** 侧栏持久化键拉取（getAppSettings → uiSettings；loadAll 独立调用） */
  loadSidebarPrefs: () => Promise<void>
  /** P3：持久化新建任务默认 agent CLI */
  setDefaultAgent: (id: AgentId) => Promise<void>
  /** v2.4.0：持久化上下文窗口 token 数（非法值归一为缺省） */
  setContextWindowTokens: (value: number) => Promise<void>
  /** v2.4.2：持久化「仅压缩不交接」开关 */
  setCompactOnly: (value: boolean) => Promise<void>
  /** 新增/编辑连接档案；失败返回 null（具体错误文案落 connectionSaveError） */
  saveConnectionFlow: (input: ConnectionRecord) => Promise<ConnectionRecord | null>
  /**
   * 删除连接档案（3.9=A 级联语义：仅删客户端记录与档案，不删 VM 内任何文件）。
   * 删除后重拉 projects 对齐 tasks 视图——项目/任务记录级联去留以 S2/S5 落地为准。
   */
  removeConnectionFlow: (id: string) => Promise<void>
  /** 手动连接（懒连接 2.5=a 之外的显式入口；状态迁移经 onConnectionState 推送） */
  connectFlow: (id: string) => Promise<void>
  /** 显式请求安装/升级 cwb-server（代理面板等非 connectFlow 入口——弹 ServerInstallDialog） */
  requestServerInstall: (connectionId: string) => void
  /** TOFU 确认（HostKeyConfirmDialog）：锁定指纹到档案 → 自动重连 */
  confirmHostKeyFlow: (fingerprint: string) => Promise<void>
  /** 关闭 TOFU 确认弹窗（不确认、不重连） */
  dismissHostKeyConfirm: () => void
  /** 关闭连接失败提示 */
  dismissConnectError: () => void
  /** 断开（5.9=b：断开不杀远端会话，server 保活） */
  disconnectFlow: (id: string) => Promise<void>
  /**
   * 注册远程项目（3.1=C：手输 VM 绝对路径）。远端存在性/git 检测由 main 侧
   * addProject 链完成（存在性反馈=返回记录 isGit / 失败 error）。
   */
  registerRemoteProjectFlow: (
    connectionId: string,
    dir: string
  ) => Promise<{ ok: true; project: ProjectRecord } | { ok: false; error: string }>
  /** onConnectionState 推送落地；迁入 connected 时触发 5.6 重连自动恢复 */
  applyConnectionState: (e: ConnectionStateChangedEvent) => void
  /** onRemoteServerLog 推送落地（环形 ≤100 条） */
  appendServerLog: (e: RemoteServerLogEvent) => void
  /** 侧栏持久化键动作（setAppSettings patch 落盘，失败静默——仅本会话生效） */
  setSidebarWidth: (px: number) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  /** v2.0.1 侧栏作用域切换（持久化 appSettings.sidebarScope） */
  setSidebarScope: (scope: SidebarScope) => void
  /** v2.0.1 文件面板显式打开（绑目标连接；dir=直接定位远程目录——远程项目菜单入口） */
  openFilesPanel: (connectionId: string, dir?: string) => void
  toggleServerNodeCollapsed: (connectionId: string) => void
  /** 第 2 步 W3（确认单 6.1/6.2）：SSH 侧栏分组（目录）节折叠态翻转并持久化 */
  toggleSshGroupCollapsed: (name: string) => void
  /** 关闭 server 安装确认弹窗（取消路径） */
  dismissServerInstall: () => void

  openTask: (taskId: string) => void
  /** 打开 tab 且任务非 running 时自动恢复（用户 v3.2 确认：点击=加载上下文）；2s 节流防抖 */
  openTaskAutoResume: (taskId: string) => void
  closeTab: (taskId: string) => void
  setActive: (taskId: string) => void
  /** onTaskUpdate 推送落地（存在则替换，不存在则追加） */
  applyTaskUpdate: (t: TaskRecord) => void
  /** onTaskActivity 推送落地（v3.2） */
  applyTaskActivity: (taskId: string, activity: TaskActivityEvent['activity']) => void

  openSkills: () => void
  closeSkills: () => void
  /** 打开设置中心（v1.2.2：ⓘ 入口已删，无直达分类需求——一律从「外观」进；
   *  S6 起可选 section/editConnectionId 直达「远程连接」分类/编辑目标档案） */
  openSettings: (section?: SettingsSectionId, editConnectionId?: string) => void
  closeSettings: () => void
  /** 设置中心打开时展示的分类（openSettings 直达用；关闭后保留无副作用） */
  settingsOpenSection: SettingsSectionId
  /** v1.7.0 设置作用域：'local'=本机 | 连接 id（远程）——顶部作用域条切换 */
  settingsScope: 'local' | string
  /** 切换设置作用域（远程作用域切入时分类重置为「连接与自检」由弹窗处理） */
  setSettingsScope: (scope: 'local' | string) => void
  /** openSettings 携带的连接档案编辑目标（SettingsDialog 消费一次后自行管理） */
  settingsEditConnectionId: string | null
  /** v1.0.8 面板内搜索浮层（作用于当前活跃终端；切换 tab 自动关） */
  openSearch: () => void
  closeSearch: () => void
}

/** openTaskAutoResume 的 2s 节流表（防连击重复 resume） */
const autoResumeAt = new Map<string, number>()

/** v0.5.3 主题初始化：store 创建时读持久化并落 DOM（FOUC 内联脚本已设过——幂等重申） */
const initialTheme = loadTheme()
const initialEffective = resolveTheme(initialTheme)
applyDomTheme(initialEffective)

function upsertTask(tasks: TaskRecord[], t: TaskRecord): TaskRecord[] {
  return tasks.some((x) => x.id === t.id) ? tasks.map((x) => (x.id === t.id ? t : x)) : [...tasks, t]
}

/**
 * S6 懒连接（2.5=a）：点开远程任务先确保 SSH 连接建立（幂等；实际状态迁移经
 * onConnectionState 事件回填；spawn/resume 的远程路由与 re-attach 由 S4 接管）。
 * openTaskAutoResume（任务行点击）与 focusTaskFromNotice（通知点击，v2.3.0）共用同一段
 * ——通知点击不自动恢复（1.27），但连接照补。
 */
function ensureTaskConnection(get: () => AppState, taskId: string): void {
  const task = get().tasks.find((t) => t.id === taskId)
  if (task === undefined) return
  const connId = get().projects.find((p) => p.id === task.projectId)?.connectionId
  if (connId === undefined) return
  const st = get().connectionStates[connId]?.state
  if (st !== 'connected' && st !== 'connecting') void get().connectFlow(connId)
}

/** v2.3.0 会话内 MRU 上限（命令面板「已打开最近使用」排序用） */
export const RECENT_TASK_IDS_MAX = 20

/** MRU 前插去重（已在内则提到最前），超出上限丢最旧 */
function pushRecent(recent: readonly string[], taskId: string): string[] {
  return [taskId, ...recent.filter((x) => x !== taskId)].slice(0, RECENT_TASK_IDS_MAX)
}

export const useAppStore = create<AppState>()((set, get) => ({
  projects: [],
  tasks: [],
  selectedProjectId: null,
  openTaskIds: [],
  activeTaskId: null,
  activityMap: {},
  // v2.3.0 注意力与效率（初值；逻辑由 S1a 实现）
  attention: {},
  inboxOpen: false,
  paletteOpen: false,
  shortcutSheetOpen: false,
  overlayDepth: 0,
  recentTaskIds: [],
  notifyFailedNotice: null,
  newTaskRequest: null,
  sidebarSearchFocusTick: 0,
  terminalFocusTick: 0,
  pageShortcutsEnabled: false,
  skillsOpen: false,
  settingsOpen: false,
  searchOpen: false,
  appUpdateInfo: null,
  theme: initialTheme,
  effectiveTheme: initialEffective,
  termFollowsTheme: loadTermFollowsTheme(),

  setTheme: (t) => {
    const eff = resolveTheme(t)
    set({ theme: t, effectiveTheme: eff })
    persistTheme(t)
    applyDomTheme(eff)
  },

  setTermFollowsTheme: (on) => {
    set({ termFollowsTheme: on })
    persistTermFollowsTheme(on)
  },

  loadAll: async () => {
    // v1.4 注：providers 档案不并入本批 Promise.all——延长全量加载完成时机会放大
    // "启动加载迟到覆盖并发变更"竞态（如用户秒点打开目录后被全量 set 抹掉），
    // 独立拉取只写自己的字段，零竞态面。
    // S6：connections 同理独立拉取（并发起跑、只写 connections 字段——批1 真实
    // listConnections 仍是 NotImplemented 桩，失败仅丢服务器分组不炸 projects/tasks；
    // 并入主 Promise.all 会给其落定加一拍，实测会翻动上述竞态，App.test 打开目录流变红）
    const connP = get().loadConnectionsFlow()
    try {
      const [projects, tasks] = await Promise.all([
        window.cwb.listProjects(),
        window.cwb.listTasks()
      ])
      set((s) => ({
        projects,
        tasks,
        selectedProjectId:
          s.selectedProjectId && projects.some((p) => p.id === s.selectedProjectId)
            ? s.selectedProjectId
            : (projects[0]?.id ?? null)
      }))
    } catch (err) {
      console.error('[cwb] loadAll failed:', err)
    }
    void connP
    void get().reloadProviders()
    void get().loadSidebarPrefs()
  },

  loadConnectionsFlow: async () => {
    try {
      set({ connections: await window.cwb.listConnections() })
    } catch (err) {
      console.error('[cwb] loadConnections failed:', err)
    }
  },

  loadSidebarPrefs: async () => {
    try {
      const s = await window.cwb.getAppSettings()
      set({
        uiSettings: {
          sidebarWidth:
            typeof s.sidebarWidth === 'number' ? clampSidebarWidth(s.sidebarWidth) : undefined,
          sidebarCollapsedPersist: s.sidebarCollapsedPersist === true,
          serverNodesCollapsed: s.serverNodesCollapsed ?? {},
          sshGroupCollapsed: s.sshGroupCollapsed ?? {},
          ...(typeof s.defaultAgentId === 'string' ? { defaultAgentId: s.defaultAgentId } : {}),
          ...(s.contextWindowTokens !== undefined
            ? { contextWindowTokens: normalizeContextWindowTokens(s.contextWindowTokens) }
            : {}),
          ...(typeof s.compactOnly === 'boolean' ? { compactOnly: s.compactOnly } : {}),
        ...(s.sshSplit !== undefined ? { sshSplit: s.sshSplit } : {}),
          // v2.3.0：本对象整体替换 uiSettings——新键必须写进这个字面量，否则写了读不回。
          // 存储语义「缺省不落键」：读回时经 resolve 补齐成完整开关组
          desktopNotify: resolveDesktopNotifyFlags(s.desktopNotify)
        },
        // v2.0.1 侧栏作用域恢复（合法域集校验在消费点——此处存原值，连接后载入时归一）
        ...(typeof s.sidebarScope === 'string' ? { sidebarScope: s.sidebarScope } : {})
      })
    } catch (err) {
      console.error('[cwb] loadSidebarPrefs failed:', err)
    }
  },

  setDefaultAgent: async (id) => {
    try {
      await window.cwb.setAppSettings({ defaultAgentId: id })
      set((s) => ({ uiSettings: { ...s.uiSettings, defaultAgentId: id } }))
    } catch (err) {
      console.error('[cwb] setDefaultAgent failed:', err)
    }
  },

  setContextWindowTokens: async (value) => {
    const normalized = normalizeContextWindowTokens(value)
    try {
      await window.cwb.setAppSettings({ contextWindowTokens: normalized })
      set((s) => ({ uiSettings: { ...s.uiSettings, contextWindowTokens: normalized } }))
    } catch (err) {
      console.error('[cwb] setContextWindowTokens failed:', err)
    }
  },

  setCompactOnly: async (value) => {
    try {
      await window.cwb.setAppSettings({ compactOnly: value })
      set((s) => ({ uiSettings: { ...s.uiSettings, compactOnly: value } }))
    } catch (err) {
      console.error('[cwb] setCompactOnly failed:', err)
    }
  },

  saveConnectionFlow: async (input) => {
    try {
      const saved = await window.cwb.saveConnection(input)
      set({ connectionSaveError: '' })
      await get().loadConnectionsFlow()
      return saved
    } catch (err) {
      console.error('[cwb] saveConnection failed:', err)
      // 具体错误文案透传 UI（「详见运行日志」在打包态对用户不可达——DevTools 不开）
      set({ connectionSaveError: err instanceof Error ? err.message : String(err) })
      return null
    }
  },

  removeConnectionFlow: async (id) => {
    try {
      await window.cwb.removeConnection(id)
    } catch (err) {
      console.error('[cwb] removeConnection failed:', err)
      return
    }
    // 级联语义（3.9=A）：VM 内文件不动；客户端记录以删除后的 listProjects 为准对齐
    // （S2/S5 决定是否连带删项目记录——mock 侧 projects 保留，孤儿远程项目回根级平铺）
    let projects: ProjectRecord[]
    try {
      projects = await window.cwb.listProjects()
    } catch (err) {
      console.error('[cwb] listProjects failed:', err)
      projects = get().projects
    }
    void get().loadConnectionsFlow()
    // v2.1.0 F4：SSH 台目标连接被删 → 先断 shell 会话再清台（级联对齐 reviewGone）
    // W6：关该连接全部实例 shell（sid 循环）；首实例 sid=cid 兼容旧形态
    for (const sid of get().sshOpenCids.filter((x) => sidCidOf(x) === id)) {
      void window.cwb.closeSshShell(sid).catch(() => {})
    }
    set((s) => {
      const ids = new Set(projects.map((p) => p.id))
      const tasks = s.tasks.filter((t) => ids.has(t.projectId))
      const openTaskIds = s.openTaskIds.filter((tid) => tasks.some((t) => t.id === tid))
      const activityMap = { ...s.activityMap }
      // v2.3.0：注意力条目与 activityMap 的清理点同步（1.7）；已删任务同时移出 MRU
      const attention = { ...s.attention }
      for (const t of s.tasks) if (!ids.has(t.projectId)) {
        delete activityMap[t.id]
        delete attention[t.id]
      }
      const connectionStates = { ...s.connectionStates }
      delete connectionStates[id]
      const nodesCollapsed = { ...(s.uiSettings.serverNodesCollapsed ?? {}) }
      delete nodesCollapsed[id]
      // v2.0.2：审查目标项目随级联消失 → 审查视图一并关闭
      const reviewGone = s.reviewState !== null && !ids.has(s.reviewState.projectId)
      // v2.1.0 F4（评审）：SSH 控制台目标连接被删 → 台一并关（防空名 tab+死按钮）
      const sshGone = s.sshConsoleCid === id
      // v2.1.5：多台下也把该连接从「已开台」清单剔除（其余台不受影响）
      const sshOpenCids = s.sshOpenCids.filter((c) => sidCidOf(c) !== id)
      const sshDeadCids = s.sshDeadCids.filter((c) => sidCidOf(c) !== id)
      sshDirIntent.delete(id)
      return {
        projects,
        tasks,
        openTaskIds,
        activityMap,
        attention,
        recentTaskIds: s.recentTaskIds.filter((id) => tasks.some((t) => t.id === id)),
        connectionStates,
        uiSettings: { ...s.uiSettings, serverNodesCollapsed: nodesCollapsed },
        ...(reviewGone ? { reviewState: null, reviewActive: false, gitActive: false } : {}),
        sshOpenCids,
        sshDeadCids,
        // v2.1.6：删的是当前台且还有别的台 → 切到剩余台（tab 语义）；无剩余才退出视图
      ...(sshGone
        ? sshOpenCids.length > 0
          ? {
              sshConsoleCid: sshOpenCids[sshOpenCids.length - 1]!,
              sshSessionDead: sshDeadCids.includes(sshOpenCids[sshOpenCids.length - 1]!)
            }
          : { sshConsoleCid: null, sshActive: false, sshSessionDead: false }
        : {}),
        selectedProjectId:
          s.selectedProjectId !== null && ids.has(s.selectedProjectId)
            ? s.selectedProjectId
            : (projects[0]?.id ?? null),
        activeTaskId:
          s.activeTaskId !== null && openTaskIds.includes(s.activeTaskId)
            ? s.activeTaskId
            : (openTaskIds[openTaskIds.length - 1] ?? null)
      }
    })
  },

  connectFlow: async (id) => {
    try {
      await window.cwb.connectConnection(id)
      set({ connectError: null })
      // 状态迁移不在此落地——A2 权属：ConnectionStateChanged 由 S2 唯一产生（经订阅回填）
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (NEED_INSTALL_RE.test(message)) {
        // 6.7=A 首连推送：server 组件缺失/需升级 → 确认弹窗（installRemoteServer
        // 的 promise 形态由弹窗消费）
        set({ pendingServerInstall: { connectionId: id } })
        return
      }
      // TOFU 首连（main 侧 [cwb:host-key-confirm] token；指纹内嵌于错误文案）→
      // 确认弹窗（设置页测试连接路径的同等语义——侧栏/终端直连入口补齐）
      if (HOST_KEY_CONFIRM_RE.test(message)) {
        const fingerprint = FINGERPRINT_RE.exec(message)?.[1]
        if (fingerprint !== undefined) {
          set({ pendingHostKeyConfirm: { connectionId: id, fingerprint } })
          return
        }
      }
      console.error('[cwb] connectConnection failed:', err)
      // 其余失败（refused/timeout/auth/自检阻断…）：具体文案浮出（此前仅
      // console.error——用户侧表现为「点了没反应」）
      set({ connectError: { connectionId: id, message } })
    }
  },

  confirmHostKeyFlow: async (fingerprint) => {
    const pending = get().pendingHostKeyConfirm
    if (pending === null) return
    set({ pendingHostKeyConfirm: null })
    const existing = get().connections.find((c) => c.id === pending.connectionId)
    if (existing === undefined) return
    // 照设置页 confirmHostKey 先例：指纹写入档案锁定 → 自动重连
    const saved = await get().saveConnectionFlow({ ...existing, lastHostKeyFingerprint: fingerprint })
    if (saved !== null) void get().connectFlow(pending.connectionId)
  },

  dismissHostKeyConfirm: () => set({ pendingHostKeyConfirm: null }),

  dismissConnectError: () => set({ connectError: null }),

  requestServerInstall: (connectionId) => set({ pendingServerInstall: { connectionId } }),

  disconnectFlow: async (id) => {
    try {
      await window.cwb.disconnectConnection(id)
    } catch (err) {
      console.error('[cwb] disconnectConnection failed:', err)
    }
  },

  registerRemoteProjectFlow: async (connectionId, dir) => {
    let project: ProjectRecord
    try {
      project = await addProjectWithConnection(dir, connectionId)
    } catch (err) {
      console.error('[cwb] registerRemoteProject failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    set((s) => ({
      projects: s.projects.some((p) => p.id === project.id)
        ? s.projects.map((p) => (p.id === project.id ? project : p))
        : [...s.projects, project],
      selectedProjectId: project.id
    }))
    return { ok: true, project }
  },

  // ── v2.2.5 Git 管理（虚拟 tab 单槽——数据加载在 GitPanel 组件内）──────
  openGitPanel: (projectId) => {
    set({
      gitPanel: { projectId },
      gitActive: true,
      reviewActive: false,
      sshActive: false
    })
  },

  activateGit: () => {
    if (get().gitPanel !== null) {
      set({ gitActive: true, reviewActive: false, sshActive: false })
    }
  },

  closeGitPanel: () => {
    set({ gitPanel: null, gitActive: false })
  },

  // ── v2.0.2 git diff 审查（主区审查模式）─────────────────────────────
  openReview: async (projectId, cwd) => {
    const project = get().projects.find((p) => p.id === projectId)
    if (project === undefined) return
    const target = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : project.dir
    const cur = get().reviewState
    // 同目标幂等激活（不清状态——滚动位置/选中文件在组件里原样）
    if (cur !== null && cur.projectId === projectId && cur.cwd === target) {
      set({ reviewActive: true, gitActive: false })
      return
    }
    const seq = ++reviewSeq
    set({
      reviewActive: true,
      sshActive: false, // v2.1.0：三方互斥

      reviewState: {
        projectId,
        cwd: target,
        files: [],
        selectedPath: null,
        detail: null,
        detailLoading: false,
        loading: true,
        error: ''
      }
    })
    try {
      const r = await window.cwb.listDiff(projectId, target)
      if (seq !== reviewSeq) return // 竞态：期间已切换目标/关闭
      set({ reviewState: { ...get().reviewState!, files: r.files, loading: false, error: '' } })
    } catch (err) {
      if (seq !== reviewSeq) return
      set({
        reviewState: {
          ...get().reviewState!,
          loading: false,
          error: err instanceof Error ? err.message : String(err)
        }
      })
    }
  },

  closeReview: () => {
    reviewSeq++
    set({ reviewState: null, reviewActive: false,
      gitActive: false })
  },

  activateReview: () => {
    if (get().reviewState !== null) set({ reviewActive: true, sshActive: false,
      gitActive: false })
  },

  selectReviewFile: async (path) => {
    const cur = get().reviewState
    if (cur === null) return
    const entry = cur.files.find((f) => f.path === path)
    if (entry === undefined || entry.status === 'U') {
      // 未跟踪文件无 HEAD diff——列表可选中但不拉详情
      set({ reviewState: { ...cur, selectedPath: path, detail: null, detailLoading: false } })
      return
    }
    const seq = ++reviewSeq
    set({ reviewState: { ...cur, selectedPath: path, detail: null, detailLoading: true } })
    try {
      const detail = await window.cwb.diffFile(cur.projectId, cur.cwd, path, entry.status)
      if (seq !== reviewSeq) return
      set({ reviewState: { ...get().reviewState!, detail, detailLoading: false } })
    } catch (err) {
      if (seq !== reviewSeq) return
      set({
        reviewState: {
          ...get().reviewState!,
          detail: { path, status: entry.status, binary: false, truncated: false, hunks: [] },
          detailLoading: false,
          error: err instanceof Error ? err.message : String(err)
        }
      })
    }
  },

  refreshReview: async () => {
    const cur = get().reviewState
    if (cur === null) return
    const seq = ++reviewSeq
    set({ reviewState: { ...cur, loading: true, error: '' } })
    try {
      const r = await window.cwb.listDiff(cur.projectId, cur.cwd)
      if (seq !== reviewSeq) return
      const stillThere = cur.selectedPath !== null && r.files.some((f) => f.path === cur.selectedPath)
      set({
        reviewState: {
          ...get().reviewState!,
          files: r.files,
          loading: false,
          error: '',
          ...(stillThere ? {} : { selectedPath: null, detail: null, detailLoading: false })
        }
      })
      if (stillThere && cur.selectedPath !== null) await get().selectReviewFile(cur.selectedPath)
    } catch (err) {
      if (seq !== reviewSeq) return
      set({
        reviewState: {
          ...get().reviewState!,
          loading: false,
          error: err instanceof Error ? err.message : String(err)
        }
      })
    }
  },

  dismissReviewHint: () => set({ reviewHint: null }),

  handoffSuggest: null,
  dismissHandoff: () => set({ handoffSuggest: null }),

  coldResume: null,
  dismissColdResume: () => set({ coldResume: null }),
  proceedColdResume: async () => {
    const pending = get().coldResume
    if (pending === null) return
    set({ coldResume: null })
    await get().resumeTaskFlow(pending.taskId, true)
  },
  handoffColdResume: async () => {
    const pending = get().coldResume
    if (pending === null) return
    set({ coldResume: null })
    try {
      const created = await window.cwb.handoffCreate(pending.taskId)
      set((s) => ({ tasks: upsertTask(s.tasks, created) }))
    } catch (err) {
      console.error('[cwb] handoffColdResume failed:', err)
    }
  },
  handoffCreateFlow: async (taskId) => {
    try {
      await window.cwb.handoffCreate(taskId)
      set({ handoffSuggest: null })
    } catch (err) {
      console.error('[cwb] handoffCreate failed:', err)
    }
  },
  handoffSnoozeFlow: async (taskId) => {
    await window.cwb.handoffSnooze(taskId)
    set({ handoffSuggest: null })
  },
  handoffCompactFlow: async (taskId) => {
    await window.cwb.handoffCompactNow(taskId)
    set({ handoffSuggest: null })
  },

  // ── v2.2.0 手机答复 ────────────────────────────────────────────────
  applyAnswerPending: (info) => {
    set((s) => {
      // 同 pendingId 幂等（本地挂起：回执与本地上行各来一次）
      if (s.answerPendings.some((p) => p.pending.pendingId === info.pending.pendingId)) return s
      return { answerPendings: [...s.answerPendings, info] }
    })
  },
  applyAnswerResolved: (e) => {
    set((s) => ({
      answerPendings: s.answerPendings.filter(
        (p) =>
          !(
            (e.pendingId !== undefined
              ? p.pending.pendingId === e.pendingId
              : p.pending.taskId === e.taskId)
          )
      ),
      answerNotice: e.by === 'phone' && e.action === 'answered' ? e : s.answerNotice
    }))
  },
  applyAnswerState: (s0) => {
    const key = s0.connectionId ?? 'local'
    set((s) => ({ answerStates: { ...s.answerStates, [key]: s0 } }))
  },
  cancelAnswer: (pendingId, taskId, cid) => {
    set((s) => ({
      answerPendings: s.answerPendings.filter(
        (p) =>
          !(
            (pendingId !== undefined && p.pending.pendingId === pendingId) ||
            (pendingId === undefined && taskId !== undefined && p.pending.taskId === taskId)
          )
      )
    }))
    void window.cwb.cancelAnswer(pendingId, taskId, cid)
  },
  dismissAnswerNotice: () => set({ answerNotice: null }),

  // ── v2.1.0 SSH 纯终端 ──────────────────────────────────────────────
  openSshConsole: async (connectionId, dir) => {
    if (get().connections.every((c) => c.id !== connectionId)) return
    const wantDir = dir !== undefined && dir.trim() !== '' ? dir.trim() : undefined
    if (wantDir !== undefined) sshDirIntent.set(connectionId, wantDir)
    // W6（2026-12-01 所有者指令：同连接多实例）：控制台 id = 实例 sid（首实例 sid=cid，
    // 多实例 cid#n）。纯入口复用当前前台台（同档）否则该档首台；定向入口（带 dir）落同一台补 cd。
    const s0 = get()
    const cur =
      (s0.sshConsoleCid !== null && sidCidOf(s0.sshConsoleCid) === connectionId
        ? s0.sshConsoleCid
        : (s0.sshOpenCids.find((x) => sidCidOf(x) === connectionId) ?? null))
    if (cur !== null && cur === s0.sshConsoleCid) {
      // 会话死后台重开（冻结层「重开」也走这里——open=后端关旧建新，wantSid 保住实例槽）
      if (get().sshSessionDead) {
        cancelSshBootstrap(cur)
        discardSshData(cur) // 清死会话残留，防旧尾巴回放进新终端
        set({
          sshActive: true,
          reviewActive: false,
          gitActive: false,
          sshSessionDead: false,
          sshDeadCids: get().sshDeadCids.filter((c) => c !== cur)
        })
        try {
          await window.cwb.closeSshShell(cur)
        } catch {
          /* 已死可忽略 */
        }
        try {
          const r = await window.cwb.openSshShell(connectionId, cur)
          // 重开沿用该台的目录意图：定向打开过的重新 cd；裸进零注入（v2.2.1）
          const bootDir = wantDir ?? sshDirIntent.get(connectionId)
          if (!r.ok && get().sshConsoleCid === cur) {
            set({
              sshSessionDead: true,
              sshDeadCids: [...new Set([...get().sshDeadCids, cur])]
            })
            return
          }
          if (r.ok) injectSshBootstrapWhenReady(cur, bootDir)
        } catch {
          /* 失败留冻结层 */
        }
        return
      }
      // 从开发窗口/项目上下文再来一次：补定向（cd + 跟随钩子）；裸激活不注入
      if (wantDir !== undefined) {
        get().setSshFollowDir(cur, wantDir, 'explicit')
        injectSshBootstrapWhenReady(cur, wantDir)
      }
      set({ sshActive: true, reviewActive: false, gitActive: false })
      return
    }
    // v2.1.5：切换=换到该连接自己的台——已在运行则直接恢复（不重开、不关旧台）；W6：台=sid
    if (cur !== null) {
      set({
        sshConsoleCid: cur,
        sshActive: true,
        reviewActive: false,
        gitActive: false,
        sshSessionDead: get().sshDeadCids.includes(cur)
      })
      if (wantDir !== undefined) {
        // 从开发窗口/项目上下文进入且台已在：只补 cd + 跟随钩子
        get().setSshFollowDir(cur, wantDir, 'explicit')
        if (!get().sshDeadCids.includes(cur)) injectSshBootstrapWhenReady(cur, wantDir)
      }
      return
    }
    // 首开：先以 cid 占位入列，main 分配落地 sid（并发边况不同则纠正列表键）
    const opened = get().sshOpenCids
    let sid = connectionId
    discardSshData(sid)
    set({
      sshConsoleCid: sid,
      sshActive: true,
      reviewActive: false,
      gitActive: false,
      sshSessionDead: false,
      sshOpenCids: [...opened, sid]
    })
    // v2.1.1 初始目录直达（任务/项目上下文）：面板先行定位
    if (wantDir !== undefined) get().setSshFollowDir(sid, wantDir, 'explicit')
    try {
      const r = await window.cwb.openSshShell(connectionId)
      if (r.ok && r.sid !== undefined && r.sid !== sid) {
        const allocated = r.sid
        set((st) => ({
          sshOpenCids: st.sshOpenCids.map((x) => (x === sid ? allocated : x)),
          sshConsoleCid: st.sshConsoleCid === sid ? allocated : st.sshConsoleCid
        }))
        if (wantDir !== undefined) get().setSshFollowDir(allocated, wantDir, 'explicit')
        sid = allocated
      }
      // F2（评审）：失败落 dead 态——冻结层给出「重开会话」恢复入口
      if (!r.ok && get().sshConsoleCid === sid) {
        console.error('[cwb] openSshShell failed:', r.error)
        set({
          sshSessionDead: true,
          sshDeadCids: [...new Set([...get().sshDeadCids, sid])]
        })
        return
      }
      // v2.2.1（用户指令）：只有定向打开才注入；裸进零脚本
      injectSshBootstrapWhenReady(sid, wantDir)
    } catch (err) {
      console.error('[cwb] openSshShell failed:', err)
      if (get().sshConsoleCid === sid)
        set({
          sshSessionDead: true,
          sshDeadCids: [...new Set([...get().sshDeadCids, sid])]
        })
    }
  },

  // 2026-12-03：远程账号切换——复用交互式 SSH shell（exec 无 stdin，TUI 必须 PTY）
  openCodebuddyAccountShell: async (connectionId, command) => {
    if (get().connections.every((c) => c.id !== connectionId)) {
      return { ok: false, error: 'connection not found' }
    }
    // 不带 dir：裸 shell 才不会有 PROMPT_COMMAND / OSC 7 注入干扰
    await get().openSshConsole(connectionId)
    const sid = get().sshConsoleCid
    if (sid === null || sidCidOf(sid) !== connectionId) {
      return { ok: false, error: 'ssh console unavailable' }
    }
    if (get().sshSessionDead || get().sshDeadCids.includes(sid)) {
      return { ok: false, error: 'ssh session dead' }
    }
    cancelCodebuddyAccountInjection(sid)

    const timers: Array<ReturnType<typeof setTimeout>> = []
    const push = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const t = setTimeout(fn, ms)
      timers.push(t)
      return t
    }
    let off: (() => void) | undefined
    let phase = 0
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      for (const t of timers) clearTimeout(t)
      off?.()
      off = undefined
      sshAccountCancels.delete(sid)
    }
    sshAccountCancels.set(sid, finish)

    // 阶段 B：TUI 起来了再送命令字，避免 /login 落在 shell 提示符上
    const startTui = (): void => {
      if (done || phase !== 0) return
      phase = 1
      if (promptSilence !== undefined) clearTimeout(promptSilence)
      off?.()
      off = undefined
      // 分步注入（同 bootstrap 教训）：清行 → 文本 → 回车
      window.cwb.writeSshShell(sid, '\u0003')
      push(() => {
        if (!done) window.cwb.writeSshShell(sid, 'codebuddy')
      }, 120)
      push(() => {
        if (!done) window.cwb.writeSshShell(sid, '\r')
      }, 240)

      let fired = false
      let tuiFallback: ReturnType<typeof setTimeout> | undefined
      const sendCommand = (): void => {
        if (done || fired) return
        fired = true
        off?.()
        off = undefined
        if (tuiFallback !== undefined) clearTimeout(tuiFallback)
        window.cwb.writeSshShell(sid, command)
        push(() => {
          if (!done) window.cwb.writeSshShell(sid, '\r')
        }, 120)
        push(finish, 500)
      }
      off = onSshDataRaw(sid, (chunk) => {
        if (done || fired) return
        if (CODEBUDDY_TUI_READY_RE.test(chunk)) sendCommand()
      })
      // TUI 文本形态多变：兜底保证命令一定被送出
      tuiFallback = push(sendCommand, 1_200)
    }

    // 阶段 A：复用 bootstrap 的提示符门（只看新输出，避免历史 banner 误触发）
    let promptSilence: ReturnType<typeof setTimeout> | undefined
    off = onSshDataRaw(sid, (chunk) => {
      if (done || phase !== 0) return
      if (promptSilence !== undefined) clearTimeout(promptSilence)
      promptSilence = push(startTui, 400)
      if (/(?:^|[\r\n])[^\r\n]*[$#%>]\s?$/.test(chunk)) startTui()
    })
    push(startTui, 8_000)
    return { ok: true, sid }
  },

  cancelCodebuddyAccountShell: (sid) => {
    cancelCodebuddyAccountInjection(sid)
  },

  // W6（2026-12-01 所有者指令）：tab 栏「复制连接」开同连接新实例——继承源台跟随目录（有则 cd）
  duplicateSshConsole: async (sid) => {
    const cid = sidCidOf(sid)
    if (get().connections.every((c) => c.id !== cid)) return
    const srcFollow = get().sshFollowDir
    const dir = srcFollow !== null && srcFollow.sid === sid ? srcFollow.path : undefined
    try {
      const r = await window.cwb.openSshShell(cid)
      if (!r.ok) return
      const newSid = r.sid ?? cid
      set((s) => ({
        sshOpenCids: s.sshOpenCids.includes(newSid) ? s.sshOpenCids : [...s.sshOpenCids, newSid],
        sshConsoleCid: newSid,
        sshActive: true,
        reviewActive: false,
        gitActive: false,
        sshSessionDead: false,
        sshDeadCids: s.sshDeadCids.filter((c) => c !== newSid)
      }))
      if (dir !== undefined) {
        get().setSshFollowDir(newSid, dir, 'explicit')
        injectSshBootstrapWhenReady(newSid, dir)
      }
    } catch (err) {
      console.error('[cwb] duplicateSshConsole failed:', err)
    }
  },

  closeSshConsole: () => {
    // v2.1.5：一次关掉所有台（虚拟 tab × = 收工；单台关闭走后端 SshClosed 自愈）
    const open = get().sshOpenCids
    set({
      sshConsoleCid: null,
      sshActive: false,
      sshOpenCids: [],
      sshDeadCids: [],
      sshSessionDead: false
    })
    for (const cid of open) {
      cancelSshBootstrap(cid)
      cancelCodebuddyAccountInjection(cid)
      discardSshData(cid)
      sshDirIntent.delete(cid)
      void window.cwb.closeSshShell(cid)
    }
  },

  activateSshConsole: () => {
    // v2.1.2：cid 可为 null（SSH 视图空态——无连接时的前台 tab）
    set({ sshActive: true, reviewActive: false,
      gitActive: false })
  },

  // ── 第 2 步 W1 本机终端（确认单 2.1–2.6）─────────────────────────────
  openTermLocal: async (projectId, cwdOverride) => {
    const s = get()
    const project = s.projects.find((p) => p.id === projectId)
    if (project === undefined) return
    // 2.2 缺省=项目目录；右键「任务目录」经 cwdOverride 传入——单实例粒度=项目+cwd（实现期裁决，登记 design-r1）
    const wantCwd = cwdOverride !== undefined && cwdOverride.trim() !== '' ? cwdOverride.trim() : project.dir
    const existing = s.termLocals.find((t) => t.projectId === projectId && t.cwd === wantCwd && t.status === 'running')
    if (existing !== undefined) {
      get().activateTermLocal(existing.id)
      return
    }
    const session = await window.cwb.termLocalOpen(wantCwd)
    set((st) => ({
      termLocals: [
        ...st.termLocals,
        { id: session.id, projectId, cwd: session.cwd, shell: session.shell, status: 'running' as const, exitCode: null }
      ],
      activeTermLocalId: session.id,
      gitActive: false,
      reviewActive: false,
      sshActive: false
    }))
  },
  activateTermLocal: (id) => {
    if (get().termLocals.some((t) => t.id === id)) {
      set({ activeTermLocalId: id, gitActive: false, reviewActive: false, sshActive: false })
    }
  },
  closeTermLocal: async (id) => {
    await window.cwb.termLocalClose(id)
    set((st) => ({
      termLocals: st.termLocals.filter((t) => t.id !== id),
      activeTermLocalId: st.activeTermLocalId === id ? null : st.activeTermLocalId
    }))
  },
  reopenTermLocal: async (id) => {
    const rec = get().termLocals.find((t) => t.id === id)
    if (rec === undefined) return
    const session = await window.cwb.termLocalOpen(rec.cwd)
    set((st) => ({
      termLocals: st.termLocals.map((t) =>
        t.id === id ? { ...t, id: session.id, shell: session.shell, status: 'running' as const, exitCode: null } : t
      ),
      activeTermLocalId: session.id
    }))
  },

  activateSshConsoleCid: (connectionId) => {
    const s = get()
    if (!s.sshOpenCids.includes(connectionId)) return
    set({
      sshConsoleCid: connectionId,
      sshActive: true,
      reviewActive: false,
      gitActive: false,
      sshSessionDead: s.sshDeadCids.includes(connectionId)
    })
  },

  closeSshConsoleFor: (connectionId) => {
    const s = get()
    if (!s.sshOpenCids.includes(connectionId)) return
    cancelSshBootstrap(connectionId)
    cancelCodebuddyAccountInjection(connectionId)
    discardSshData(connectionId)
    sshDirIntent.delete(connectionId)
    void window.cwb.closeSshShell(connectionId)
    const rest = s.sshOpenCids.filter((c) => c !== connectionId)
    const deadRest = s.sshDeadCids.filter((c) => c !== connectionId)
    if (s.sshConsoleCid === connectionId) {
      // 关的是当前台：有剩余切到最后一台，无剩余退出 SSH 视图
      const next = rest.length > 0 ? rest[rest.length - 1] : null
      if (next !== null) {
        set({ sshOpenCids: rest, sshDeadCids: deadRest, sshConsoleCid: next, sshSessionDead: deadRest.includes(next) })
      } else {
        set({ sshOpenCids: rest, sshDeadCids: deadRest, sshConsoleCid: null, sshActive: false, sshSessionDead: false })
      }
    } else {
      set({ sshOpenCids: rest, sshDeadCids: deadRest })
    }
  },

  openSshView: () => {
    set({ sshActive: true, reviewActive: false,
      gitActive: false })
  },

  setSshFollowDir: (connectionId, path, source = 'osc') => {
    const cur = get().sshFollowDir
    const seq = (cur !== null && cur.connectionId === connectionId ? cur.seq : 0) + 1
    set({ sshFollowDir: { sid: connectionId, connectionId: sidCidOf(connectionId), path, seq, source } })
  },

  setSshFollowEnabled: (on) => set({ sshFollowEnabled: on }),

  applyConnectionState: (e) => {
    const prev = get().connectionStates[e.connectionId]
    set((s) => ({
      connectionStates: {
        ...s.connectionStates,
        [e.connectionId]: { state: e.state, ...(e.attempt !== undefined ? { attempt: e.attempt } : {}) }
      }
    }))
    // 5.6=A 重连自动恢复：迁入 connected 时，该连接下「视作运行中」的任务（5.9=b
    // server 保活——断连期间 status 仍为 running，含应用重启后的远程 running 记录）
    // 批量恢复视图。openTaskAutoResume 对 running 任务只开 tab 不重复 resume。
    if (e.state === 'connected' && prev?.state !== 'connected') {
      // S8 遗留清理（S6 报告建议）：安装成功 → 自动重连 → connected 迁移即收安装
      // 弹窗（pendingServerInstall 只服务「待确认安装」这一瞬时状态）
      if (get().pendingServerInstall?.connectionId === e.connectionId) {
        set({ pendingServerInstall: null })
      }
      const s = get()
      const connProjectIds = new Set(
        s.projects.filter((p) => p.connectionId === e.connectionId).map((p) => p.id)
      )
      for (const task of s.tasks) {
        if (task.status === 'running' && connProjectIds.has(task.projectId)) {
          s.openTaskAutoResume(task.id)
        }
      }
    }
  },

  appendServerLog: (e) =>
    set((s) => {
      const logs = [...s.serverLogs, e]
      return { serverLogs: logs.length > SERVER_LOG_CAP ? logs.slice(logs.length - SERVER_LOG_CAP) : logs }
    }),

  setSidebarWidth: (px) => {
    const width = clampSidebarWidth(px)
    set((s) => ({ uiSettings: { ...s.uiSettings, sidebarWidth: width } }))
    // 拖拽期间高频触发——落盘去抖（300ms），拖完只写一次
    if (sidebarWidthPersistTimer !== null) window.clearTimeout(sidebarWidthPersistTimer)
    sidebarWidthPersistTimer = window.setTimeout(() => {
      sidebarWidthPersistTimer = null
      window.cwb.setAppSettings({ sidebarWidth: width }).catch(() => {})
    }, 300)
  },

  setSidebarScope: (scope) => {
    set({ sidebarScope: scope })
    void window.cwb.setAppSettings({ sidebarScope: scope }).catch(() => {})
  },

  openFilesPanel: (connectionId, dir) => {
    const patch: Partial<AppState> = { filesTargetConn: connectionId }
    if (dir !== undefined && dir !== '') {
      const cur = useAppStore.getState().uiSettings.filesPanelPath ?? {}
      const next = { ...cur, [connectionId]: dir }
      patch.uiSettings = { ...useAppStore.getState().uiSettings, filesPanelPath: next }
      void window.cwb.setAppSettings({ filesPanelPath: next }).catch(() => {})
    }
    set(patch)
  },

  setSidebarCollapsed: (collapsed) => {
    set((s) => ({ uiSettings: { ...s.uiSettings, sidebarCollapsedPersist: collapsed } }))
    window.cwb.setAppSettings({ sidebarCollapsedPersist: collapsed }).catch(() => {})
  },

  toggleServerNodeCollapsed: (connectionId) => {
    const cur = get().uiSettings.serverNodesCollapsed ?? {}
    const serverNodesCollapsed = { ...cur, [connectionId]: !cur[connectionId] }
    set((s) => ({ uiSettings: { ...s.uiSettings, serverNodesCollapsed } }))
    window.cwb.setAppSettings({ serverNodesCollapsed }).catch(() => {})
  },

  toggleSshGroupCollapsed: (name) => {
    const cur = get().uiSettings.sshGroupCollapsed ?? {}
    const sshGroupCollapsed = { ...cur, [name]: !(cur[name] === true) }
    set((s) => ({ uiSettings: { ...s.uiSettings, sshGroupCollapsed } }))
    window.cwb.setAppSettings({ sshGroupCollapsed }).catch(() => {})
  },

  dismissServerInstall: () => set({ pendingServerInstall: null }),

  selectProject: (id) => set({ selectedProjectId: id }),

  openProjectFlow: async () => {
    let dir: string | null
    try {
      dir = await window.cwb.pickDirectory()
    } catch (err) {
      console.error('[cwb] pickDirectory failed:', err)
      return
    }
    if (dir === null) return // 用户取消 → 中止
    try {
      const project = await window.cwb.addProject(dir)
      set((s) => ({
        projects: s.projects.some((p) => p.id === project.id)
          ? s.projects.map((p) => (p.id === project.id ? project : p))
          : [...s.projects, project],
        selectedProjectId: project.id
      }))
    } catch (err) {
      console.error('[cwb] addProject failed:', err)
    }
  },

  removeProjectFlow: async (id) => {
    try {
      await window.cwb.removeProject(id)
    } catch (err) {
      console.error('[cwb] removeProject failed:', err)
      return
    }
    set((s) => {
      const projects = s.projects.filter((p) => p.id !== id)
      const tasks = s.tasks.filter((t) => t.projectId !== id)
      const openTaskIds = s.openTaskIds.filter((tid) => tasks.some((t) => t.id === tid))
      const activityMap = { ...s.activityMap }
      // v2.3.0：注意力条目与 activityMap 的清理点同步（1.7）；已删任务同时移出 MRU
      const attention = { ...s.attention }
      for (const t of s.tasks) if (t.projectId === id) {
        delete activityMap[t.id]
        delete attention[t.id]
      }
      // v2.0.2：审查目标项目被删 → 审查视图一并关闭；v2.2.5：Git 面板同理
      const gitGone = s.gitPanel !== null && s.gitPanel.projectId === id
      const reviewGone = s.reviewState?.projectId === id
      return {
        projects,
        tasks,
        openTaskIds,
        activityMap,
        attention,
        recentTaskIds: s.recentTaskIds.filter((tid) => tasks.some((t) => t.id === tid)),
        selectedProjectId: s.selectedProjectId === id ? (projects[0]?.id ?? null) : s.selectedProjectId,
        activeTaskId:
          s.activeTaskId && openTaskIds.includes(s.activeTaskId)
            ? s.activeTaskId
            : (openTaskIds[openTaskIds.length - 1] ?? null),
        ...(reviewGone ? { reviewState: null, reviewActive: false, gitActive: false } : {}),
        // 收口评审 V-6：Git 工作台在前台时删掉它所在的项目，gitActive 也要一起落——否则剩下的
        // 任务终端可见却没有 tab 显示选中，前台上报为 null，该任务的待答复通知不再静默（违 1.21）
        ...(gitGone ? { gitPanel: null, gitActive: false } : {})
      }
    })
  },

  renameProjectFlow: async (id, name) => {
    try {
      const project = await window.cwb.renameProject(id, name)
      set((s) => ({ projects: s.projects.map((p) => (p.id === id ? project : p)) }))
    } catch (err) {
      console.error('[cwb] renameProject failed:', err)
    }
  },

  createTaskFlow: async (projectId, name, opts) => {
    let task: TaskRecord
    try {
      task = await window.cwb.createTask(projectId, name, opts)
    } catch (err) {
      console.error('[cwb] createTask failed:', err)
      return
    }
    set((s) => ({
      tasks: upsertTask(s.tasks, task),
      openTaskIds: s.openTaskIds.includes(task.id) ? s.openTaskIds : [...s.openTaskIds, task.id],
      activeTaskId: task.id,
      reviewActive: false,
      gitActive: false, // v2.0.2：新建任务即切到终端
      sshActive: false, // v2.1.0：三方互斥
      recentTaskIds: pushRecent(s.recentTaskIds, task.id) // v2.3.0：新任务即前台，入 MRU
    }))
  },

  stopTaskFlow: async (taskId, opts) => {
    try {
      await window.cwb.stopTask(taskId, opts)
      set((s) => ({
        tasks: s.tasks.map((t) => (t.id === taskId ? { ...t, status: 'stopped' as const } : t))
      }))
    } catch (err) {
      console.error('[cwb] stopTask failed:', err)
    }
  },

  resumeTaskFlow: async (taskId, cold = false) => {
    try {
      // R1：冷回放防护——先问 main 风险，陈旧会话先在工作台确认，不直接恢复
      if (!cold) {
        const risk = await window.cwb.resumeRiskCheck(taskId)
        if (risk.stale) {
          set({ coldResume: { taskId, ...risk } })
          return
        }
      }
      const task = cold
        ? await window.cwb.resumeTask(taskId, true)
        : await window.cwb.resumeTask(taskId)
      set((s) => ({ tasks: upsertTask(s.tasks, task) }))
      // v3.2：刚恢复的绿色就绪窗由 main 侧 noteSpawn 广播 idle 落地（activityMap）
    } catch (err) {
      console.error('[cwb] resumeTask failed:', err)
    }
  },

  removeTaskFlow: async (taskId, opts) => {
    try {
      await window.cwb.removeTask(taskId, opts)
      discardTaskData(taskId) // v1.7.5：清待放缓冲（防陈旧内存）
      taskDataSeen.delete(taskId) // v2.0.2：自愈判据随任务清理
      taskAutoHealed.delete(taskId)
    } catch (err) {
      console.error('[cwb] removeTask failed:', err)
      return
    }
    closeTabIn(set, taskId)
    set((s) => {
      const activityMap = { ...s.activityMap }
      const attention = { ...s.attention }
      delete activityMap[taskId]
      // v2.3.0：注意力条目与 activityMap 的清理点同步（1.7）；任务删除同时移出 MRU
      delete attention[taskId]
      return {
        tasks: s.tasks.filter((t) => t.id !== taskId),
        activityMap,
        attention,
        recentTaskIds: s.recentTaskIds.filter((id) => id !== taskId)
      }
    })
  },

  renameTaskFlow: async (taskId, name) => {
    try {
      const task = await window.cwb.renameTask(taskId, name)
      set((s) => ({ tasks: upsertTask(s.tasks, task) }))
    } catch (err) {
      console.error('[cwb] renameTask failed:', err)
    }
  },

  setTaskSkipPermissionsFlow: async (taskId, on) => {
    try {
      const task = await window.cwb.setTaskSkipPermissions(taskId, on)
      set((s) => ({ tasks: upsertTask(s.tasks, task) }))
    } catch (err) {
      console.error('[cwb] setTaskSkipPermissions failed:', err)
    }
  },

  setTaskProviderFlow: async (taskId, opts) => {
    try {
      const task = await window.cwb.setTaskProvider(taskId, opts)
      set((s) => ({ tasks: upsertTask(s.tasks, task) }))
    } catch (err) {
      console.error('[cwb] setTaskProvider failed:', err)
    }
  },

  // ── 第 2 步 W4 模型与上下文占用（确认单 4.1–4.4）──────────────────────
  fetchTaskUsage: async (taskId) => {
    const t = get().tasks.find((x) => x.id === taskId)
    if (t === undefined || t.sessionId === undefined || t.sessionId === '') return
    try {
      const snap = await window.cwb.taskUsageGet(t.cwd, t.sessionId, t.agentId, t.id)
      set((s) => ({ usageByTask: { ...s.usageByTask, [taskId]: snap } }))
    } catch {
      /* 读失败保留旧值（占用条不闪） */
    }
  },
  switchTaskModelInject: (taskId, model) => {
    window.cwb.ptyWrite(taskId, `/model ${model}\r`)
  },
  switchTaskModelRestart: async (taskId, model) => {
    await get().setTaskProviderFlow(taskId, { model })
    await get().stopTaskFlow(taskId)
    get().openTaskAutoResume(taskId)
  },

  providers: { providers: [] },
  connections: [],
  connectionStates: {},
  serverLogs: [],
  uiSettings: {},
  /** v2.0.1 侧栏作用域（loadSidebarPrefs 从 appSettings 恢复；连接失效回退在消费点归一） */
  sidebarScope: 'all' as SidebarScope,
  filesTargetConn: null,
  pendingServerInstall: null,
  pendingHostKeyConfirm: null,
  connectionSaveError: '',
  connectError: null,
  settingsOpenSection: 'general',
  settingsScope: 'local',
  settingsEditConnectionId: null,
  reviewState: null,
  gitPanel: null,
  reviewActive: false,
  gitActive: false,
  reviewHint: null,
  answerPendings: [],
  answerStates: {},
  answerNotice: null,
  sshConsoleCid: null,
  sshActive: false,
  sshSessionDead: false,
  sshOpenCids: [],
  termLocals: [],
  activeTermLocalId: null,
  usageByTask: {},
  sshDeadCids: [],
  sshBootVeiling: [],
  sshBootOkCids: [],
  sshFollowDir: null,
  sshFollowEnabled: true,

  reloadProviders: async () => {
    try {
      set({ providers: await window.cwb.listProviders() })
    } catch {
      // 读取失败保持现值（调用方 UI 不被抖动清空）
    }
  },

  openTask: (taskId) =>
    set((s) => ({
      openTaskIds: s.openTaskIds.includes(taskId) ? s.openTaskIds : [...s.openTaskIds, taskId],
      activeTaskId: taskId,
      // v2.0.2：开/切任务 tab = 用户回终端——审查视图退后台（不销毁，虚拟 tab 留存）
      // v2.1.0：SSH 控制台同语义（三方互斥互切）
      reviewActive: false,
      gitActive: false,
      sshActive: false,
      recentTaskIds: pushRecent(s.recentTaskIds, taskId) // v2.3.0：开 tab 也是一次使用
    })),

  openTaskAutoResume: (taskId) => {
    get().openTask(taskId)
    ensureTaskConnection(get, taskId)
    // 用户确认（v3.2）：点击任务/最近记录时若无已加载上下文（非 running）→ 默认恢复操作
    const task = get().tasks.find((t) => t.id === taskId)
    if (!task || task.status === 'running') return
    const last = autoResumeAt.get(taskId) ?? 0
    if (Date.now() - last < 2_000) return // 节流：连击/竞态不重复 resume
    autoResumeAt.set(taskId, Date.now())
    void get().resumeTaskFlow(taskId)
  },

  closeTab: (taskId) => closeTabIn(set, taskId),

  setActive: (taskId) =>
    set((s) => ({
      activeTaskId: taskId,
      reviewActive: false,
      gitActive: false,
      sshActive: false,
      activeTermLocalId: null,
      recentTaskIds: pushRecent(s.recentTaskIds, taskId) // v2.3.0：会话内 MRU
    })),

  applyTaskUpdate: (t) => {
    const before = get()
    const prev = before.tasks.find((x) => x.id === t.id)
    set({ tasks: upsertTask(before.tasks, t) })
    // v2.0.2 首开自愈：远程任务 running→exited、tab 开着、本会话零 PTY 数据
    // （=点开空白那类失同步——server 注册表已无此任务，reconcile 合成 onExit 落
    // exited）→ 自动代发一次 resume（respawn claude --resume 带回上下文，等价用户
    // 手动「关掉再打开」）。'stopped' 不自愈（显式停止=用户意图）；有数据/已愈过
    // 不再动（正常 claude /exit 不误伤；每任务一次防循环）。
    if (
      prev !== undefined &&
      prev.status === 'running' &&
      t.status === 'exited' &&
      before.openTaskIds.includes(t.id) &&
      !taskDataSeen.has(t.id) &&
      !taskAutoHealed.has(t.id)
    ) {
      taskAutoHealed.add(t.id)
      void get().resumeTaskFlow(t.id)
    }
  },

  applyTaskActivity: (taskId, activity) =>
    set((s) => {
      const activityMap = { ...s.activityMap, [taskId]: activity }
      // v2.3.0（1.7）：离开 awaiting 即删注意力条目
      if (activity === 'awaiting' || s.attention[taskId] === undefined) return { activityMap }
      const attention = { ...s.attention }
      delete attention[taskId]
      return { activityMap, attention }
    }),

  openSkills: () => set({ skillsOpen: true }),
  closeSkills: () => set({ skillsOpen: false }),
  setSettingsScope: (scope) => set({ settingsScope: scope }),

  openSettings: (section, editConnectionId) =>
    set({
      // v2.4.1：连接档案只在本机作用域维护——携带编辑目标直达时保持/切回本机，
      // 不切到连接作用域（远程作用域已无「连接与自检」分类）
      settingsScope: 'local',
      settingsOpen: true,
      settingsOpenSection: section ?? 'general',
      settingsEditConnectionId: editConnectionId ?? null
    }),
  closeSettings: () => set({ settingsOpen: false }),
  openSearch: () => set({ searchOpen: true }),
  closeSearch: () => set({ searchOpen: false }),
  setAppUpdateInfo: (info) => set({ appUpdateInfo: info }),

  // ── v2.3.0 注意力与效率：契约骨架（S0b）。直写动作骨架即终版；带实现的是 S1a 落地。
  applyTaskAttention: (e) => {
    set((s) => {
      // 只处理 running 任务（1.4 口径）：已停止 / 退出 / 已删任务的残留事件不建条目
      const task = s.tasks.find((t) => t.id === e.taskId)
      if (task === undefined || task.status !== 'running') return s
      const attention = { ...s.attention }
      if (!AWAITING_ATTENTION_KINDS.has(e.kind)) {
        // 一段 awaiting 的结束（stop / stopFailure / exit）→ 条目移出（1.7）
        delete attention[e.taskId]
        return { attention }
      }
      const prev = attention[e.taskId]
      attention[e.taskId] = {
        firstAt: e.firstAt,
        lastAt: e.at,
        seq: e.seq,
        questions: e.questions,
        episodeQuestions: e.episodeQuestions,
        // 同一段（firstAt 相同）追加去重；换了段（上一段的结束事件没赶上）重新起算
        kinds:
          prev !== undefined && prev.firstAt === e.firstAt
            ? prev.kinds.includes(e.kind)
              ? prev.kinds
              : [...prev.kinds, e.kind]
            : [e.kind]
      }
      return { attention }
    })
  },
  focusTaskFromNotice: (taskId) => {
    const s = get()
    // 收口评审 V-1：除收件箱自身外还有浮层打开（对话框 / 面板 / 右键菜单）时，不把键盘焦点
    // 送进被遮住的终端——字符键会直接进 TUI；也不开收件箱——它会开在对话框下面，成为看不见
    // 的 Esc 栈顶。收件箱自己那一层不算遮挡：「前往」在同一动作里把它关掉。单任务通知此时
    // 照常切到该任务（对话框关掉后就是它），只是不抢焦点
    const covered = s.overlayDepth - (s.inboxOpen && !s.sshActive ? 1 : 0) > 0
    if (taskId === null || !s.tasks.some((t) => t.id === taskId)) {
      if (covered) return
      // 合并通知 / 任务已不存在 → 落收件箱。在 SSH 视图下先切回开发视图：与 TabBar 从 SSH
      // 切回任务同一复位（只换前台，SSH 台留存、不断 shell）
      if (s.sshActive) set({ sshActive: false, reviewActive: false, gitActive: false })
      set({ inboxOpen: true })
      return
    }
    set({ inboxOpen: false })
    // tab 未开则打开；远程任务先确保连接。**不自动恢复**（1.27：已停止 / 已退出的任务点过去
    // 保持原状，不同于任务行单击）；终端 DOM 的聚焦由消费方组件做
    if (!s.openTaskIds.includes(taskId)) get().openTask(taskId)
    ensureTaskConnection(get, taskId)
    get().setActive(taskId)
    if (covered) return
    // 终端 DOM 的聚焦由装配层监听 terminalFocusTick 完成（store 不碰 DOM）
    get().requestTerminalFocus()
  },
  setInboxOpen: (open) => set({ inboxOpen: open }),
  setPaletteOpen: (open) => set({ paletteOpen: open }),
  setShortcutSheetOpen: (open) => set({ shortcutSheetOpen: open }),
  cycleTab: (dir) => {
    const seq = selectTabSequence(get())
    if (seq.length < 2) return
    const cur = currentTabIndex(get(), seq)
    // 推断不出当前位置：向后从 0 起、向前从末尾起；两端环绕
    const next =
      cur < 0 ? (dir === 1 ? 0 : seq.length - 1) : (cur + dir + seq.length) % seq.length
    get().jumpToTab(next)
  },
  jumpToTab: (index) => {
    const s = get()
    const seq = selectTabSequence(s)
    if (!Number.isInteger(index) || index < 0 || index >= seq.length) return
    if (index === currentTabIndex(s, seq)) return // 已在该 tab：不产生多余写入
    const item = seq[index]
    if (item.kind === 'task') {
      get().setActive(item.taskId)
    } else if (item.kind === 'git') {
      // 与 TabBar Git tab 的 onClick 同一分派（合并 tab：reviewState 对得上回审查视图，否则 Git 面板）
      const pid = s.gitPanel?.projectId ?? s.reviewState?.projectId ?? ''
      if (s.reviewState !== null && s.reviewState.projectId === pid) get().activateReview()
      else if (s.gitPanel !== null) get().activateGit()
      else if (pid !== '') void get().openGitPanel(pid)
    } else if (item.kind === 'ssh') {
      get().activateSshConsoleCid(item.connectionId)
    } else {
      get().activateSshConsole()
    }
  },
  dismissNotifyFailed: () => set({ notifyFailedNotice: null }),
  requestNewTask: (projectId = null) =>
    set((s) => ({ newTaskRequest: { projectId, tick: (s.newTaskRequest?.tick ?? 0) + 1 } })),
  requestSidebarSearchFocus: () => set((s) => ({ sidebarSearchFocusTick: s.sidebarSearchFocusTick + 1 })),
  requestTerminalFocus: () => set((s) => ({ terminalFocusTick: s.terminalFocusTick + 1 })),
  setDesktopNotify: (patch) => {
    // 与当前值合并后逐字段取布尔（非法 / 缺失回缺省——单一事实源 defaultDesktopNotifyFlags）。
    // 乐观更新：落盘失败静默，仅本会话生效（照 setSidebarScope 先例）。
    const desktopNotify = resolveDesktopNotifyFlags({
      ...(get().uiSettings.desktopNotify ?? defaultDesktopNotifyFlags()),
      ...patch
    })
    set((s) => ({ uiSettings: { ...s.uiSettings, desktopNotify } }))
    void window.cwb.setAppSettings({ desktopNotify }).catch(() => {})
  }
}))

// v0.5.3 系统主题切换：偏好为 system 时重算 effectiveTheme 并刷 DOM；
// 终端经 store 订阅（effectiveTheme 变化）自动跟随。模块级注册一次——
// 不依赖 App mount（smoke 模式等任意渲染路径都生效），jsdom 测试下
// matchMedia 为 no-op stub（test-setup），注册无副作用。
onSystemThemeChange(() => {
  const { theme } = useAppStore.getState()
  if (theme !== 'system') return
  const eff = resolveTheme('system')
  if (eff === useAppStore.getState().effectiveTheme) return
  useAppStore.setState({ effectiveTheme: eff })
  applyDomTheme(eff)
})

/** 关 tab（仅视图）：openTaskIds 移除；若关的是 active 则收敛到剩余尾项 */
function closeTabIn(
  set: (partial: (s: AppState) => Partial<AppState>) => void,
  taskId: string
): void {
  set((s) => {
    const openTaskIds = s.openTaskIds.filter((x) => x !== taskId)
    return {
      openTaskIds,
      activeTaskId:
        s.activeTaskId === taskId ? (openTaskIds[openTaskIds.length - 1] ?? null) : s.activeTaskId
    }
  })
}

// ── 全局事件监听（App mount 时调用一次）────────────────────────────────

/**
 * 接入 preload 事件：onPtyData → emitTaskData 分发器；onTaskUpdate → store 落地；
 * onTaskActivity → activityMap 落地（v3.2）；v2.3.0 注意力 / 通知点击 / 通知失败 →
 * attention / focusTaskFromNotice / notifyFailedNotice，外加 Esc 栈深度同步与前台上报。
 * 返回清理函数（unmount 时全部退订）。
 */
export function initListeners(): () => void {
  const offPty = window.cwb.onPtyData(emitTaskData)
  const offTask = window.cwb.onTaskUpdate((t) => {
    useAppStore.getState().applyTaskUpdate(t)
  })
  const offActivity = window.cwb.onTaskActivity((e) => {
    useAppStore.getState().applyTaskActivity(e.taskId, e.activity)
  })
  // S6（A2 装配消费侧）：连接状态由 S2 唯一产生（S1 挂钩 broadcast）→ 落 store；
  // server 日志（S3 产生/S4 桥接）→ 环形缓冲
  const offConnState = window.cwb.onConnectionState((e) => {
    useAppStore.getState().applyConnectionState(e)
  })
  const offServerLog = window.cwb.onRemoteServerLog((e) => {
    useAppStore.getState().appendServerLog(e)
  })
  // v2.0.2 任务结束审查提示（toast 由 ReviewHintToast 组件消费；超时/点击自清）
  const offReviewHint = window.cwb.onReviewHint?.((e) => {
    useAppStore.setState({ reviewHint: e })
  })
  // T1：上下文交接建议（toast 消费；响应后由 store 清除）
  const offHandoff = window.cwb.onHandoffSuggest?.((e) => {
    useAppStore.setState({ handoffSuggest: e })
  })
  // v2.2.0 手机答复：待答复横幅 / 已处理 / 通道状态
  const offAnswerPending = window.cwb.onAnswerPending?.((e) => {
    useAppStore.getState().applyAnswerPending(e)
  })
  const offAnswerResolved = window.cwb.onAnswerResolved?.((e) => {
    useAppStore.getState().applyAnswerResolved(e)
  })
  const offAnswerState = window.cwb.onAnswerState?.((e) => {
    useAppStore.getState().applyAnswerState(e)
  })
  // v2.1.0 SSH 纯终端：输出流经 emitSshData（缓冲/冲放）；会话结束关台
  const offSshData = window.cwb.onSshData?.((e) => emitSshData(e))
  const offSshClosed = window.cwb.onSshClosed?.((e: SshClosedEvent) => {
    // W6：死态/就绪门/缓冲按实例 sid 记（首实例 sid=cid，旧事件缺省回退 connectionId）
    const sid = e.sid ?? e.connectionId
    // v2.1.2 ③：无条件作废该台的就绪门（后台关合同样不得悬空注入）
    cancelSshBootstrap(sid)
    const s = useAppStore.getState()
    // v2.1.5：死态按台记（后台台的死亡不污染当前台）；台仍留在已开清单——
    // 切回能看到最后画面 + 冻结层「重开会话」（重开走 openSshConsole wantSid 分支）
    const dead = [...new Set([...s.sshDeadCids, sid])]
    discardSshData(sid)
    if (s.sshConsoleCid === sid) {
      // 会话死但台还开着——留台显示「会话已结束/重开」态，不清 sshConsoleCid
      useAppStore.setState({ sshSessionDead: true, sshDeadCids: dead })
    } else {
      useAppStore.setState({ sshDeadCids: dead })
    }
  })
  // 第 2 步 W1 本机终端：输出分发 + 退出落地（exited 留 tab 显示「已退出·Enter 重开」，3.2）
  const offTermData = window.cwb.onTermLocalData((e) => emitTermLocalData(e.id, e.data))
  const offTermExit = window.cwb.onTermLocalExit((e) => {
    useAppStore.setState((st) => ({
      termLocals: st.termLocals.map((t) =>
        t.id === e.id ? { ...t, status: 'exited' as const, exitCode: e.exitCode } : t
      )
    }))
  })
  // v2.3.0 注意力与效率：hook 级注意力事件落库；系统通知点击 → 落点（S1a）；
  // 发送失败 → 应用内提示（1.31：只在 Notification 的 failed 事件时补一条，留元数据痕）
  const offAttention = window.cwb.onTaskAttention?.((e) => {
    useAppStore.getState().applyTaskAttention(e)
  })
  const offNotifyOpen = window.cwb.onNotifyOpen?.((e) => {
    useAppStore.getState().focusTaskFromNotice(e.taskId)
  })
  const offNotifyFailed = window.cwb.onNotifyFailed?.((e) => {
    useAppStore.setState({ notifyFailedNotice: { taskId: e.taskId, at: Date.now() } })
  })
  // 浮层数跟随 Esc 栈（确认单 2.12）：>0 即视为有遮挡（前台上报 null、页面级键不分发）。
  // 订阅后立即同步一次初值——栈里可能已有层（initListeners 晚于浮层挂载的路径）。
  const syncOverlayDepth = (): void => {
    const depth = escapeStackSize()
    if (useAppStore.getState().overlayDepth !== depth) useAppStore.setState({ overlayDepth: depth })
  }
  const offEscapeStack = subscribeEscapeStack(syncOverlayDepth)
  syncOverlayDepth()
  // 前台上报（确认单 1.21，桌面提醒的抑制依据）：每次 set 后重算，值变了才发 IPC
  // （subscribe 是状态订阅而非渲染订阅，配合值比较不产生冗余上报）。订阅后立即发一次初值——
  // 哨兵用 undefined，保证初值哪怕是 null 也会发出。
  let lastForeground: string | null | undefined
  const reportForeground = (s: AppState): void => {
    const next = selectForegroundTask(s)
    if (next === lastForeground) return
    lastForeground = next
    window.cwb.reportForeground(next)
  }
  const unsubForeground = useAppStore.subscribe(reportForeground)
  reportForeground(useAppStore.getState())
  return () => {
    offPty()
    offTermData()
    offTermExit()
    offTask()
    offActivity()
    offConnState()
    offServerLog()
    offReviewHint?.()
    offHandoff?.()
    offAnswerPending?.()
    offAnswerResolved?.()
    offAnswerState?.()
    offSshData?.()
    offSshClosed?.()
    offAttention?.()
    offNotifyOpen?.()
    offNotifyFailed?.()
    offEscapeStack()
    unsubForeground()
    // 退订后 overlayDepth 不再有人维护：复位，免得模块级单例里留着「有浮层」的陈旧值
    // （子组件的出栈发生在本清理之后，已无人同步）
    if (useAppStore.getState().overlayDepth !== 0) useAppStore.setState({ overlayDepth: 0 })
  }
}
