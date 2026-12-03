import { app, BrowserWindow, clipboard, dialog, ipcMain, net, session, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { EVENT_CHANNELS, IpcChannels } from '../shared/ipc-channels'
import { translate } from '../shared/i18n'
import type {
  AnswerConfig,
  AppSettings,
  CliOutputEvent,
  ConnectionStateChangedEvent,
  CreateTaskOptions,
  DiffFileEntry,
  HandoffSuggestEvent,
  NotifyConfig,
  NotifyEventFlags,
  ProjectRecord,
  ProviderConfig,
  ProviderRegistryState,
  PtyDataEvent,
  RemoteProxyConfig,
  RemoteProxyStatus,
  RemoteServerLogEvent,
  RemoveTaskOptions,
  StopTaskOptions,
  SkillInfo,
  TaskActivityEvent,
  TaskAttentionEvent,
  TaskRecord
} from '../shared/types'
import { diffDetailOf, getDiffFile, getDiffList, localGitRunner, remoteGitRunner, type GitRunner } from './git-diff'
import {
  cherryPickArgs,
  createBranchArgs,
  deleteBranchArgs,
  gitCommitDetail,
  gitCurrentBranch,
  gitLog,
  gitRepoStatus,
  commitFileDiffArgs,
  isSafeHash,
  isSafeRef,
  isSafeRemoteName,
  isSafeRemoteUrl,
  mergeArgs,
  pullArgs,
  pushArgs,
  remoteAddArgs,
  remoteRemoveArgs,
  remoteSetUrlArgs,
  stashDropArgs,
  stashPopArgs,
  stashPushArgs,
  switchArgs,
  switchTrackArgs
} from './git-manager'
import type { GitActionPayload } from '../shared/types'
import type { SshShellSession } from './ssh/connection-manager'
import { checkClaudeUpdate, fetchClaudeChangelog, getClaudeVersionInfo, installClaudeCli } from './claude-version'
import { AppUpdater } from './app-updater'
import {
  CliRunner,
  checkClaudeUpdateRemote,
  installClaudeCliRemote,
  installCodebuddyCliRemote,
  installCodebuddyCliLocal,
  runCodebuddyAccountCommand,
  posixQuote,
  remoteClaudeVersion
} from './cli-runner'
import { isGitRepo, worktreeAdd, worktreeRemove } from './isolation'
import { countLiveRunningTasks } from './running-count'
import { AppSettingsStore } from './settings-store'
import { FontScanner } from './font-scan'
import { NotifyService } from './notify'
import { ProjectStore } from './project-store'
import { ProviderStore } from './providers-store'
import {
  probeRemoteModels,
  readRemoteProviders,
  removeRemoteProvider,
  saveRemoteProvider,
  setRemoteDefault
} from './remote-providers'
import { readRemoteNotify, writeRemoteNotify } from './remote-notify'
import { readRemoteNotifySettings, writeRemoteNotifyAnswer, writeRemoteNotifyEvents } from './remote-notify'
import { AnswerBridge } from './answer-bridge'
import {
  createDesktopNotifier,
  type DesktopNotifyDeps,
  type DesktopNotifier
} from './desktop-notify'
import { copyRemoteSkillFolder, importRemoteSkillFolder, removeRemoteSkill } from './remote-skills'
import { FileTransferManager, type TransferItem } from './file-transfer'
import { createModelsProbe, type ModelsProbeResult } from './provider-models'
import { createLocalProxy, type LocalProxyHandle } from './local-proxy'
import { mainLanguage, setMainLanguage } from './language'
import { PtyManager, buildNewSessionArgs, buildResumeArgs } from './pty-manager'
import { TermLocalManager, type TermLocalSession } from './term-local'
import {
  readUsageSnapshot,
  readObservedModels,
  readRecentUserTexts,
  sessionFileFor,
  readWrittenFiles,
  readWrittenFilesWithTime
} from './claude-usage'
import { getAdapter } from './agents/registry'
import { codebuddyProjectDirName } from './agents/codebuddy'
import { TokenGovernor, type PersistedState } from './token-governor'
import { inputDraft } from './input-draft'
import {
  buildRemoteFindCommand,
  filterDeliverableCandidates,
  lowerBoundMs,
  mergeDeliverables,
  parseDeliverables,
  parseRemoteFindOutput,
  scanLocalDeliverables,
  sortByMtimeDesc,
  toStoredFiles,
  type DeliverableItem,
  type ScannedFile
} from './deliverables'
import type { PtyBackend } from './pty-backend'
import { RemotePtyHub } from './remote-pty'
import {
  createRemoteSessionReader,
  importTasksFromSessionsImpl,
  type ImportTasksOptions
} from './session-import'
import { SkillsStore } from './skills-store'
import { PluginSkills, isValidPluginId, openRemoteClaudeHome } from './plugin-skills'
import { SkillMarket, validateInstallTarget } from './skill-market'
import { startTaskActivityServer, type TaskActivityHandle } from './task-activity'
import { SessionTombstoneStore, TaskStore } from './task-store'
import { StubConnectionManager, type ConnectionManager } from './ssh/connection-manager'
import {
  ConnectionsStore,
  connectionMessage,
  electronSafeStorage,
  parseConnectionInput
} from './connections-store'
import { testConnectionRecord } from './ssh/test-connection'
import { ConnectionError } from './ssh/errors'
import { RealSftpSession, browseRemoteDir } from './ssh/manager'
import { ensureServer } from './server-installer'
import { buildExistsCommand, buildTarCommand, compressEntriesError, compressNameError } from '../shared/remote-compress'

/** main→renderer 推送：广播到全部窗口 */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload)
  }
}

/**
 * SSH 远程模式事件外发（S1 挂钩，A2 权属）：
 * - ConnectionStateChanged 由 S2 唯一产生（ConnectionManager.onStateChange →
 *   broadcastConnectionState → EVENT 广播；S6 侧栏消费）；
 * - RemoteServerLog 由 S4 桥接 server.log 帧产生（S2 连接层日志同路）。
 * EVENT_CHANNELS 常量驱动成员校验：通道必须登记在 EVENT 契约全集内
 * （防手滑外发到 HANDLE/SEND 通道）。
 */
const BROADCAST_EVENT_CHANNELS: ReadonlySet<string> = new Set(EVENT_CHANNELS)

function broadcastEvent(channel: string, payload: unknown): void {
  if (!BROADCAST_EVENT_CHANNELS.has(channel)) {
    throw new Error(`broadcastEvent: ${channel} 不在 EVENT_CHANNELS 契约全集内`)
  }
  broadcast(channel, payload)
}

/** 连接状态变迁 → cwb:event:connection-state-changed【S2 唯一产生 / S6 消费】 */
export function broadcastConnectionState(e: ConnectionStateChangedEvent): void {
  broadcastEvent(IpcChannels.ConnectionStateChanged, e)
}

/** 远程 server 日志 → cwb:event:remote-server-log【S4 桥接（S2 连接层同路）/ S6 消费】 */
/**
 * v1.7.0 远程通知配置缓存（模块级：createAppContext 触发分流与 registerIpcHandlers
 * 写穿失效共用）。v1.7.7：加 60s TTL——配置可在 VM 侧直接编辑（如运维排障），
 * 仅靠 App 内保存写穿失效会让客户端无限期持有旧值（实测：VM 侧启用后推送仍不触
 * 发，根因即此）。TTL 过期后下次 awaiting 事件重读。
 */
const remoteNotifyCache = new Map<string, { cfg: NotifyConfig | null; at: number }>()

const REMOTE_NOTIFY_CACHE_TTL_MS = 60_000

export function broadcastRemoteServerLog(e: RemoteServerLogEvent): void {
  broadcastEvent(IpcChannels.RemoteServerLog, e)
}

/**
 * v2.3.0 系统通知被点击 → cwb:event:notify-open【S3a 产生（通知器点击回调；先还原窗口
 * 再广播）/ S1a 消费（focusTaskFromNotice）】。taskId=null 落收件箱（合并通知、未知任务）。
 */
export function broadcastNotifyOpen(taskId: string | null): void {
  broadcastEvent(IpcChannels.NotifyOpen, { taskId })
}

/**
 * v1.0.8 外部链接协议白名单（纯函数，单测覆盖）：仅 http/https 放行。
 * 终端输出（claude 回显、文件内容）属不可信输入——OSC 8 / WebLinks 拼出的链接
 * 可能是 javascript:、file: 或磁盘路径，shell.openExternal 一律拒绝非白名单协议。
 */
export function isSafeExternalUrl(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
}

/**
 * v1.4 provider 入参校验（IPC 边界，纯函数单测覆盖）：unknown → 归一化 ProviderConfig，
 * 非法拒绝抛带 i18n 文案 Error（renderer catch 后直接展示）。
 * 归一化：name/models 逐项 trim、baseUrl 去尾斜杠、models 上限 50 项。
 * apiKey 允许空串（内网免鉴权网关合法形态）；id 空串=新增语义（save 分配 uuid）。
 */
export function validateProviderInput(lang: 'zh' | 'en', raw: unknown): ProviderConfig {
  const t = (key: Parameters<typeof translate>[1]): string => translate(lang, key)
  if (typeof raw !== 'object' || raw === null) throw new Error(t('provider.errShape'))
  const o = raw as Record<string, unknown>

  const name = typeof o['name'] === 'string' ? o['name'].trim() : ''
  if (name === '' || name.length > 64) throw new Error(t('provider.errName'))

  if (o['format'] !== 'anthropic' && o['format'] !== 'openai') throw new Error(t('provider.errFormat'))

  const rawUrl = typeof o['baseUrl'] === 'string' ? o['baseUrl'].trim() : ''
  if (!isSafeExternalUrl(rawUrl) || rawUrl.length > 512) throw new Error(t('provider.errBaseUrl'))
  const baseUrl = rawUrl.replace(/\/+$/, '')

  const apiKey = typeof o['apiKey'] === 'string' ? o['apiKey'] : ''
  if (apiKey.length > 512) throw new Error(t('provider.errShape'))
  const apiKeyType = o['apiKeyType'] === undefined ? undefined : o['apiKeyType']
  if (apiKeyType !== undefined && apiKeyType !== 'auth_token' && apiKeyType !== 'api_key') {
    throw new Error(t('provider.errShape'))
  }

  let models: string[] = []
  if (o['models'] !== undefined) {
    if (!Array.isArray(o['models']) || o['models'].length > 50) throw new Error(t('provider.errModels'))
    models = (o['models'] as unknown[]).map((m) => (typeof m === 'string' ? m.trim() : ''))
    if (models.some((m) => m === '' || m.length > 128)) throw new Error(t('provider.errModels'))
  }
  // v1.4.1 1M 声明（可选；字符串数组，归一为 models 内子集去重）
  let models1M: string[] | undefined
  if (o['models1M'] !== undefined) {
    if (!Array.isArray(o['models1M'])) throw new Error(t('provider.errModels'))
    const declared = (o['models1M'] as unknown[])
      .map((m) => (typeof m === 'string' ? m.trim() : ''))
      .filter((m) => m !== '' && m.length <= 128 && models.includes(m))
    models1M = [...new Set(declared)]
  }
  let defaultModel: string | undefined
  if (o['defaultModel'] !== undefined) {
    if (typeof o['defaultModel'] !== 'string' || o['defaultModel'].length > 128) {
      throw new Error(t('provider.errShape'))
    }
    defaultModel = o['defaultModel'].trim() || undefined
  }

  const id = typeof o['id'] === 'string' ? o['id'] : ''
  if (id.length > 64) throw new Error(t('provider.errShape'))

  // v1.4 档位映射（可选；对象且值为 ≤128 字符字符串，空白归一为未设置）
  let slotModels: ProviderConfig['slotModels'] | undefined
  if (o['slotModels'] !== undefined) {
    if (typeof o['slotModels'] !== 'object' || o['slotModels'] === null) {
      throw new Error(t('provider.errSlots'))
    }
    const raw = o['slotModels'] as Record<string, unknown>
    const slots: NonNullable<ProviderConfig['slotModels']> = {}
    let any = false
    for (const key of ['sonnet', 'opus', 'fable', 'haiku'] as const) {
      const v = raw[key]
      if (v === undefined) continue
      if (typeof v !== 'string' || v.trim().length > 128) throw new Error(t('provider.errSlots'))
      const trimmed = v.trim()
      if (trimmed !== '') {
        slots[key] = trimmed
        any = true
      }
    }
    if (any) slotModels = slots
  }

  // v1.4 网络代理（可选；非空须为 http(s) URL）
  let proxyUrl: string | undefined
  if (o['proxyUrl'] !== undefined) {
    if (typeof o['proxyUrl'] !== 'string') throw new Error(t('provider.errProxy'))
    proxyUrl = o['proxyUrl'].trim() || undefined
    if (proxyUrl !== undefined && (!isSafeExternalUrl(proxyUrl) || proxyUrl.length > 512)) {
      throw new Error(t('provider.errProxy'))
    }
  }

  return {
    id,
    name,
    format: o['format'],
    baseUrl,
    apiKey,
    ...(apiKeyType !== undefined ? { apiKeyType } : {}),
    models,
    ...(models1M !== undefined && models1M.length > 0 ? { models1M } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(slotModels !== undefined ? { slotModels } : {}),
    ...(proxyUrl !== undefined ? { proxyUrl } : {})
  }
}

/**
 * main 侧 app 上下文（S4 抽出）：stores + pty + 全部业务 action。
 * 抽出动机：--smoke/--smoke-recovery 编排（main.ts）需要走与 IPC handler 完全相同的
 * 真实路径（createTask/resumeTask/stopTask 等），不得绕过逻辑层另写一份。
 */
export interface AppContext {
  readonly projects: ProjectStore
  readonly tasks: TaskStore
  /**
   * PTY 后端（S4 路由）：按 task→project.connectionId 分派 Local（PtyManager）/
   * Remote（RemotePtyManager，经 RemotePtyHub per-connection 懒建）——renderer
   * 通道面零改动（4.1=A：PtyWrite/PtyResize 等经此自动路由）。
   */
  readonly pty: PtyBackend
  /** 第 2 步 W1 本机终端后端（term-local.* 通道组；确认单 2.1/2.2/2.6；7.2 命名空间自洽） */
  readonly termLocal: TermLocalManager
  /** 任务活动裁决器 + hooks HTTP 接收端（v3.2；ptyWrite Esc 检测等经此消费） */
  readonly activity: TaskActivityHandle
  /** v0.5③ skill 扫描/导入/移除（回收站） */
  readonly skills: SkillsStore
  /** v2.4.2 Skills 矩阵：CodeBuddy 用户级 skills（无插件来源） */
  readonly skillsCodebuddy: SkillsStore
  /** v0.5③ CLI 命令执行器（独立隐藏 PTY，输出走 cwb:event:cli-output） */
  readonly cli: CliRunner
  /** v1.2.0 skill 市场（读本机 marketplace 目录；联网由 CLI 自身完成） */
  readonly skillMarket: SkillMarket
  /** v1.2.1 插件 skill 来源（读 ~/.claude/plugins 的安装记录与启用状态） */
  readonly pluginSkills: PluginSkills
  /** v0.5④N webhook 推送（awaiting 防抖推送；配置 userData/notify.json） */
  readonly notify: NotifyService
  /**
   * v2.2.2（用户 2026-11-17 指令）：应用退出前调用——before-quit 杀本地任务树引发的
   * 「已退出」终态推送全部静默（退出是用户在场的动作）。幂等；此后 markStatus 不再外送推送。
   */
  markQuitting(): void
  /** smoke:report 回执累积（S4：renderer→main 冒烟回执；编排侧轮询消费） */
  readonly smokeReports: string[]
  /**
   * 注册项目（S5 远程化 3.1=C/7.1）：connectionId 缺省=本机路径（行为逐字节不变）；
   * 非空=远程注册——已连接则远端存在性/git 检测（test -d）+ 立即会话导入，
   * 未连接则登记挂起（连接成功事件补跑，3.12=a）。
   */
  addProject(dir: string, connectionId?: string): Promise<ProjectRecord>
  removeProject(id: string): Promise<void>
  renameProject(id: string, name: string): Promise<ProjectRecord>
  createTask(projectId: string, name: string, opts: CreateTaskOptions): Promise<TaskRecord>
  resumeTask(taskId: string): Promise<TaskRecord>
  stopTask(taskId: string, opts?: StopTaskOptions): Promise<void>
  removeTask(taskId: string, opts: RemoveTaskOptions): Promise<void>
  renameTask(taskId: string, name: string): Promise<TaskRecord>
  /** 切换"跳过权限确认"（v0.3.1 契约第 17 法）：仅元数据，下次 spawn 生效 */
  setTaskSkipPermissions(taskId: string, on: boolean): Promise<TaskRecord>
  /** v1.4 任务级 provider/model 事后修改：仅元数据，下次 spawn/resume 生效 */
  setTaskProvider(
    taskId: string,
    opts: { providerId?: string; model?: string; modelMode?: 'auto' | '' }
  ): Promise<TaskRecord>
  /** v1.4 模型列表探测（GET {baseUrl}/v1/models；官方端点经 provider 代理出口） */
  probeProviderModels(id: string): Promise<ModelsProbeResult>
  /** v2.2.5 草稿探测：不落盘的临时 ProviderConfig（新增表单当前输入） */
  probeProviderModelsDraft(provider: ProviderConfig): Promise<ModelsProbeResult>
  pickDirectory(): Promise<string | null>
  /**
   * v0.9 S13 会话导入（第 33 法）：扫描项目目录的 claude CLI 历史会话 → 生成可恢复任务
   * （幂等，跳过已导入 sessionId）；返回新增列表。addProject 完成后自动调用一次。
   */
  importTasksFromSessions(projectId: string): Promise<TaskRecord[]>
  /** v0.9 应用设置（main settings.json：关闭行为/自启） */
  readonly appSettings: AppSettingsStore
  /** v0.9.4 本机等宽字体扫描（缓存） */
  readonly fontScanner: FontScanner
  /** v1.1.0 应用自更新（检测/下载校验/退出替换；进度经 cwb:event:app-update-progress） */
  readonly appUpdate: AppUpdater
  /** v1.4 模型服务 provider 档案（providers.json；createTask/resumeTask 解析注入 env） */
  readonly providers: ProviderStore
  /** v1.4 本地代理（纯隧道；运行期间任务 HTTP_PROXY 统一指向它，按端点域名路由） */
  readonly localProxy: LocalProxyHandle
  /** v1.4 provider 解析（任务 providerId > 默认 > 不注入）→ ANTHROPIC_* env；测试直接调用 */
  resolveProviderEnv: (providerId: string | undefined, model: string | undefined) => Record<string, string> | undefined
  /**
   * SSH 远程连接管理器（S1 批0 接线桩注入 StubConnectionManager 占位；
   * S2 以真实 ssh2 实现替换——A0=S1 桩+S2 实）。连接档案 CRUD/懒连接/断开/
   * exec/sftp/forwardOut/forwardIn 经它承载。
   */
  readonly connection: ConnectionManager
  /**
   * S4 远程 PTY 枢纽：per-connection RemotePtyManager（协议帧驱动的远程 PTY
   * 生命周期）+ hooks 反向转发接线（forwardIn→task-activity 接收端）+ 代理帧
   * 透传（proxy.* 三通道）+ 连接流程健康检查（needInstall 判定）。
   */
  readonly remotePty: RemotePtyHub
  /** v2.2.0 本地任务手机答复桥（hook 挂起 resolve / presence / 桌面中止） */
  readonly answer: AnswerBridge
  /** v2.3.0 桌面提醒通知器（依赖注入；S0a 骨架为惰性桩，S3a 实现逻辑） */
  readonly desktopNotify: DesktopNotifier
  /**
   * v2.3.0 处于手机应答挂起中的任务 id 集合（只读视图）。仅用于把挂起任务排除出托盘
   * 待答复数与桌面通知（确认单 1.9 顺延第二步：挂起期间终端里没有可答的对话框）；
   * 由 answerBridge 的 pending / resolved 回调维护，不改手机应答行为。
   */
  readonly heldTaskIds: ReadonlySet<string>
  /**
   * v2.3.0 当前托盘待答复计数（running ∧ 活动态 awaiting ∧ 不在手机应答挂起中；确认单 1.32 / 1.33）。
   * 与 `AppContextOptions.onAttentionChange` 同一真值源——托盘异步建成后用它取种子，
   * 不依赖是否赶上了启动期的变化回调。S2 产生 / S3b 消费。
   */
  attentionAwaitingCount(): number
}

export interface AppContextOptions {
  /** PTY 输出旁路观察者（S4 smoke/recovery 编排用；在广播之外追加调用，不影响 broadcast 行为） */
  onPtyData?: (event: PtyDataEvent) => void
  /** 任务记录变更旁路（v0.5⑥ 托盘 tooltip 运行数刷新——同 onPtyData 注入缝先例） */
  onTaskUpdate?: (record: TaskRecord) => void
  /** v1.2.0 应用设置变更旁路（托盘菜单/退出确认文案随语言切换刷新） */
  onSettingsChange?: (settings: AppSettings) => void
  /**
   * SSH 远程连接管理器注入缝（S1 批0）：组合根（main.ts）传入；缺省=
   * StubConnectionManager 桩（全方法抛「S2 未实现」——registerIpcHandlers
   * 无参路径/测试可用，接线完整性先行）。
   */
  connection?: ConnectionManager
  /**
   * v2.3.0 待答复计数变化旁路（托盘 tooltip / 菜单首项 / 角标；确认单 1.32 / 1.33）。
   * 组合根（main.ts）传入；仅计数变化时回调。只送 awaiting——running 仍由既有的
   * `onTaskUpdate` 路径（runningCountOf）提供，避免双真值源。S2 产生 / S3b 消费。
   */
  onAttentionChange?: (c: { awaiting: number }) => void
  /**
   * v2.3.0 桌面提醒通知器的依赖注入缝：`notificationFactory`（生产=Electron Notification）
   * 与 `windowState`（含 `revealWindow`）由 main.ts 传入；缺省=惰性桩，不发任何通知
   * （registerIpcHandlers 无参路径 / 测试 / smoke 可用）。
   */
  desktopNotify?: DesktopNotifyDeps
}

/** S4 远程任务 settings 落点（VM 侧；4.6=A 单轨——客户端构造+SFTP 写入） */
const REMOTE_SETTINGS_DIR = '.cwb-server/task-settings'

/**
 * S4 路由 PTY 后端：按 task→project.connectionId 分派 Local（PtyManager）/ Remote
 * （RemotePtyManager，hub per-connection 懒建）——4.1=A：renderer 通道面零改动
 * （PtyWrite/PtyResize/stopTask 等经 ctx.pty 自动路由）。
 *
 * spawn/spawnClaude 的远程分支不经此（createTask 时任务记录尚未落盘、且需 SFTP
 * 写 settings 的参数化路径——ipc 显式走 remotePtyHub.managerFor）；本类按已落盘
 * 记录路由（resume 后的 write/resize/kill 等全在记录存在后发生）。
 */
export class RoutingPtyManager implements PtyBackend {
  constructor(
    private readonly local: PtyBackend,
    private readonly hub: RemotePtyHub,
    private readonly connectionIdOf: (taskId: string) => string | undefined
  ) {}

  private backendFor(taskId: string): PtyBackend {
    const cid = this.connectionIdOf(taskId)
    return cid !== undefined ? this.hub.managerFor(cid) : this.local
  }

  async spawnClaude(
    taskId: string,
    claudeArgs: string[],
    cwd: string,
    providerEnv?: Record<string, string>,
    name?: string
  ): Promise<void> {
    await this.backendFor(taskId).spawnClaude(taskId, claudeArgs, cwd, providerEnv, name)
  }

  spawn(
    taskId: string,
    file: string,
    args: string[],
    cwd: string,
    providerEnv?: Record<string, string>
  ): void {
    this.backendFor(taskId).spawn(taskId, file, args, cwd, providerEnv)
  }

  write(taskId: string, data: string): void {
    this.backendFor(taskId).write(taskId, data)
  }

  resize(taskId: string, cols: number, rows: number): void {
    this.backendFor(taskId).resize(taskId, cols, rows)
  }

  kill(taskId: string, quiet?: boolean): void {
    this.backendFor(taskId).kill(taskId, quiet)
  }

  isRunning(taskId: string): boolean {
    return this.backendFor(taskId).isRunning(taskId)
  }

  pid(taskId: string): number | undefined {
    return this.backendFor(taskId).pid(taskId)
  }

  /**
   * 双语义分发（H2 契约）：Local=定点杀树（退出清理）；Remote=detach-only
   * （5.9=b server 保活，禁杀）——各自后端实现自己的语义。
   */
  killAllTrees(): void {
    this.local.killAllTrees()
    this.hub.detachAll()
  }

  currentSize(taskId: string): { cols: number; rows: number } | undefined {
    return this.backendFor(taskId).currentSize(taskId)
  }

  forget(taskId: string): void {
    this.backendFor(taskId).forget(taskId)
  }
}

/** 创建 app 上下文（含启动归一化 running→stopped）；registerIpcHandlers 默认调它 */
export function createAppContext(options: AppContextOptions = {}): AppContext {
  const baseDir = app.getPath('userData')
  const projects = new ProjectStore(baseDir)
  const tasks = new TaskStore(baseDir)
  // v2.2.1 已删任务会话墓碑：removeTask 记录 / 导入跳过（防增量导入复活已删任务）
  const deletedSessions = new SessionTombstoneStore(baseDir)
  // 应用重启归一：本地任务 PTY 已死 → stopped；远程任务不归一（5.9=b server 保活，
  // 保持 running 语义——重连后 5.6 自动恢复视图，M11 分流）
  tasks.normalizeOnStartup((t) => {
    const cid = projects.get(t.projectId)?.connectionId
    return cid !== undefined && cid !== ''
  })

  const smokeReports: string[] = []
  /** v1.2.1：任务记录变更后的补钩（appUpdate 在下方创建，避免 TDZ；自动升级等任务结束时续上） */
  let onTaskUpdateHook: (() => void) | null = null
  const broadcastTaskUpdate = (record: TaskRecord): void => {
    broadcast(IpcChannels.TaskUpdate, record)
    options.onTaskUpdate?.(record) // v0.5⑥ 托盘 tooltip 运行数刷新旁路
    onTaskUpdateHook?.()
  }

  /** v2.2.2：before-quit 置位——退出应用杀任务树的「已退出」推送全部静默（#12 指令） */
  let quitting = false

  /**
   * 唯一的 running→终态迁移路径（显式 stop 与 PTY onExit 共用；幂等，防双写双播）。
   * v0.3.2：区分终态——stopTask 落 'stopped'，非显式停止的 onExit 落 'exited'（跟踪会话异常退出）。
   * v2.2.2 quiet=true：关任务窗口/显式停止引发的停止——跳过终态推送（用户 2026-11-17 指令）；
   * markQuitting() 后（应用退出杀树）「已退出」同理全部静默。
   */
  const markStatus = (taskId: string, status: 'stopped' | 'exited', exitCode?: number, quiet = false): void => {
    const task = tasks.get(taskId)
    if (!task || task.status !== 'running') return
    const updated = tasks.upsert({ ...task, status, lastActiveAt: new Date().toISOString() })
    broadcastTaskUpdate(updated)
    // v2.2.0 A 链：终态推送（stopped=显式停止；exited=进程退出，exitCode 透传）
    if (!quiet && !quitting) routeNotifyExit(taskId, status, status === 'stopped' ? 0 : (exitCode ?? -1))
    // v2.3.0（确认单 1.18）：进程自行退出 → 注意力事件 exit。与终态推送同门：显式停止
    //（status='stopped'）不发、quiet 停止不发、应用退出杀树（quitting）不发
    if (status === 'exited' && !quiet && !quitting) {
      const at = Date.now()
      emitAttention({ taskId, kind: 'exit', at, firstAt: at, seq: 1, questions: 0, episodeQuestions: 0 })
    }
    // v2.3.0：任务终结 → 通知器清理该任务的限频 / 合并状态；终态不再计入待答复
    desktopNotify.forgetTask(taskId)
    forgetHeldTask(taskId) // v2.3.0：挂起登记随任务终结清掉（收口评审 V-4b）
    recountAwaiting()
    // v2.0.2 任务结束审查提示（AI 开发完成 → toast [审查]）；尽力而为失败静默
    maybeReviewHint(task)
  }

  /** 审查提示节流钟（projectId → 上次推送时刻；10 分钟/项目一次，改动数为零不推不占额度） */
  const reviewHintLastAt = new Map<string, number>()
  const maybeReviewHint = (task: TaskRecord): void => {
    void (async () => {
      try {
        const project = projects.get(task.projectId)
        if (!project || !project.isGit) return
        const now = Date.now()
        if (now - (reviewHintLastAt.get(project.id) ?? 0) < 10 * 60_000) return
        const cwd = task.worktreePath ?? task.cwd
        const runner =
          project.connectionId !== undefined
            ? remoteGitRunner(cwd, (cmd) => connection.exec(project.connectionId!, cmd))
            : localGitRunner(cwd)
        const list = await getDiffList(runner)
        if (list.files.length === 0) return
        reviewHintLastAt.set(project.id, now)
        let add = 0
        let del = 0
        let anyCount = false
        for (const f of list.files) {
          if (f.add !== undefined) {
            add += f.add
            anyCount = true
          }
          if (f.del !== undefined) del += f.del
        }
        broadcast(IpcChannels.ReviewHint, {
          projectId: project.id,
          cwd,
          files: list.files.length,
          ...(anyCount ? { add, del } : {})
        })
      } catch {
        // git 不可用/远端未连——入口仍在项目菜单，提示静默失败可接受
      }
    })()
  }

  /**
   * v3.2 hooks settings 目录：固定走 %LOCALAPPDATA%\cwb\cwb-settings——userData 路径
   * 随 productName "SSH Workbench" 含空格（实测 --settings 值本身的引号由 node-pty
   * argsToCommandLine 按 MSDN 规则处理不断裂；真正断裂点是 claude.cmd 自身路径含空格
   * 的既有暴露，见评审 #9）。LOCALAPPDATA 缺失（非 Windows/CI）回退 userData。
   * CWB_HOOK_SETTINGS_DIR 为测试注入缝（同 main.ts 的 CWB_USER_DATA 先例），
   * 防测试污染真实用户目录。
   */
  const settingsFile = join(app.getPath('userData'), 'settings.json')
  const settingsDir =
    process.env['CWB_HOOK_SETTINGS_DIR'] ??
    join(process.env['LOCALAPPDATA'] ?? app.getPath('userData'), 'cwb', 'cwb-settings')

  // v1.2.0 语言变更：托盘菜单/退出确认文案随 AppSettings.language 刷新（onSettingsChange 旁路）
  // 同时写入 main 进程级语言（language.ts）——其余 main 模块的错误文案/推送文案读它
  const appSettings = new AppSettingsStore(settingsFile, (s) => {
    setMainLanguage(s.language === 'en' ? 'en' : 'zh')
    options.onSettingsChange?.(s)
    // v1.2.1 自动升级开关：关闭即取消挂起安装；重新打开则立即补跑一轮
    if (s.autoUpdate === false) appUpdate.cancelAutoInstall()
    else void appUpdate.runAutoUpdate()
  })
  setMainLanguage(appSettings.get().language === 'en' ? 'en' : 'zh')

  // v0.5④N webhook 推送：配置 userData/notify.json（URL 属凭据仅存本地）；推送文案带任务显示名
  const notify = new NotifyService({
    file: join(baseDir, 'notify.json'),
    taskNameOf: (taskId) => tasks.get(taskId)?.name,
    // v2.2.0 推送文案：项目名 + 耗时（tasks/projects 派生；任务删除后仍按 taskId 前 8 位）
    taskMetaOf: (taskId) => {
      const task = tasks.get(taskId)
      if (task === undefined) return {}
      const startedAt = Date.parse(task.createdAt)
      return {
        ...(task.name !== undefined && task.name !== '' ? { name: task.name } : {}),
        ...(projects.get(task.projectId)?.name !== undefined
          ? { projectName: projects.get(task.projectId)!.name }
          : {}),
        ...(Number.isFinite(startedAt) ? { startedAt } : {})
      }
    },
    language: mainLanguage
  })
  // v1.4 模型服务 provider 档案：userData/providers.json（apiKey 属凭据仅存本地）
  const providers = new ProviderStore(baseDir)
  // v1.4 本地代理：路由表 = provider 端点 host → 该 provider 的外部代理（无=直连）。
  // 每连接现取——provider 增删/改代理配置即时生效，无需重启代理
  const localProxy = createLocalProxy({
    resolveRouting: () =>
      providers.list().flatMap((p) => {
        try {
          return [{ host: new URL(p.baseUrl).hostname, ...(p.proxyUrl ? { upstream: p.proxyUrl } : {}) }]
        } catch {
          return []
        }
      })
  })
  // 随应用启动（缺省不开——测试环境零副作用；显式用例再开）
  if (appSettings.get().proxyAutoStart === true) void localProxy.start()
  // v1.4 模型列表探测：官方端点经 provider 代理出口（Electron net.fetch + 独立 partition
  // session setProxy）；测试 mock 无 net/session 时降级直连（probe 内部容错）
  const probeProviderModels = createModelsProbe({
    sessionFetch: async (proxyUrl) => {
      if (typeof net?.fetch !== 'function' || typeof session?.fromPartition !== 'function') {
        return undefined
      }
      const s = session.fromPartition('cwb-probe-models', { cache: false })
      await s.setProxy({ proxyRules: proxyUrl, proxyBypassRules: '127.0.0.1,localhost' })
      // session 级 fetch（走该 session 的代理规则；net.fetch 的 RequestInit 不收 session）
      return ((url: string | URL, init?: RequestInit) =>
        s.fetch(typeof url === 'string' ? url : url.toString(), init)) as typeof fetch
    }
  })
  const probeProviderModelsById = async (id: string): Promise<ModelsProbeResult> => {
    const provider = providers.get(id)
    if (provider === undefined) {
      return { ok: false, error: translate(mainLanguage(), 'provider.errNotFound', { id }) }
    }
    return probeProviderModels(provider)
  }

  /** v2.2.5（用户需求）：草稿探测——直接用传入配置（id 可为空/占位），不读写注册表 */
  const probeProviderModelsDraft = async (provider: ProviderConfig): Promise<ModelsProbeResult> =>
    probeProviderModels(provider)
  const fontScanner = new FontScanner()
  // v1.1.0 应用自更新：落点 userData/updates；进度广播全部窗口（quit 走 app.quit 正常路径
  // ——before-quit 杀 PTY 树释放文件锁后更新器才动手，见 app-updater.ts 头注）
  const appUpdate = new AppUpdater({
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    updateDir: join(baseDir, 'updates'),
    tempDir: app.getPath('temp'),
    onProgress: (e) => broadcast(IpcChannels.AppUpdateProgress, e),
    quit: () => app.quit(),
    // v1.2.1 自动升级：有任务在跑不打断，任务停完立即续上升级
    runningCount: () => countLiveRunningTasks(tasks.list(), (id) => pty.isRunning(id)),
    autoUpdate: () => appSettings.get().autoUpdate !== false
  })
  // v1.2.1：任务停下即重试自动安装（轮询是兜底——正常情况下最后一次 stop 就续上升级）
  onTaskUpdateHook = () => appUpdate.tryAutoInstall()
  /** 2.0.2 lastActiveAt 节流 touch 的每任务时间戳（见 onHookEvent 注释） */
  const lastActiveTouchAt = new Map<string, number>()
  /** v2.2.0 本地任务手机答复桥（remotePty 就绪后装配；hook 挂起回调查询此引用） */
  let answerBridgeRef: AnswerBridge | undefined
  const activity = startTaskActivityServer({
    settingsDir,
    onActivity: (e) => {
      broadcast(IpcChannels.TaskActivity, e)
      // v0.5④N 触发锚点：activity==='awaiting' 时防抖推送（终版评审高1——勿挂 markStatus，
      // 它只承载 stopped/exited 终态；推送内部吞错不阻塞状态机）。
      // v1.7.0：routeNotifyActivity 按任务归属分流本地/远程（VM ~/.cwb/notify.json）配置
      routeNotifyActivity(e)
      recountAwaiting() // v2.3.0 触发源②：活动态迁移（进入 / 离开 awaiting）
    },
    // v2.3.0 世代认领（确认单 1.1）：记录为 running 的任务在活动态缺失 / 世代为 0 时采纳
    // 到达 hook 的世代——重启后保活的远程任务重新同步（本地任务重启即归一 stopped，不认领）
    canAdopt: (taskId) => tasks.get(taskId)?.status === 'running',
    // v2.2.0 B 链（本地任务手机答复）：可作答 hook 延迟响应——answer 桥完成全部
    // 门控（配置/不在场/可用连接）后才挂起；桥未就绪/不放行=立即 null 回落 TUI
    onPending: (req) => answerBridgeRef?.requestHold(req) ?? null,
    // v2.3.0 触发源①：hook 级注意力事件（每个待答复 hook 一条；Stop / StopFailure 同出）
    onAttention: (e) => emitAttention(e),
    // 2.0.2 任务排序根因修复：lastActiveAt 原先只在建/恢复/停止时写，长跑任务持续
    // 在用却不刷新 → 项目树「按最近活跃倒序」的键失真（新任务压过昨恢复但在用的
    // 老任务）。用户真实交互信号（提交提示/轮次完成等 hook）到达时节流 touch——
    // 30s 粒度足够排序且不放大 tasks.json 写盘。
    onHookEvent: (taskId, event, body) => {
      // v2.2.0 A 链：Stop/StopFailure → 完成/异常推送（SubagentStop 在 notify 内部忽略）
      routeNotifyHookEvent(taskId, event, body)
      const task = tasks.get(taskId)
      if (!task || task.status !== 'running') return
      const now = Date.now()
      const last = lastActiveTouchAt.get(taskId) ?? 0
      if (now - last < 30_000) return
      lastActiveTouchAt.set(taskId, now)
      broadcastTaskUpdate(tasks.upsert({ ...task, lastActiveAt: new Date().toISOString() }))
    }
  })
  // R8 启动孤儿清扫：settings 目录下不在 tasks.json 的文件删除（崩溃残留/spawn 失败遗留）
  activity.cleanupOrphans(tasks.list().map((t) => t.id))

  // SSH 远程连接（S1 桩占位 / S2 真实 ssh2 实现——注入缝见 AppContextOptions.connection；
  // 状态/日志事件由组合根 main.ts 经 broadcastConnectionState/broadcastRemoteServerLog 挂钩外送）
  const connection = options.connection ?? new StubConnectionManager()

  // PTY 输出/退出外送（Local 与 Remote 同源——noteBytes 字节兜底、broadcast、
  // markStatus 终态迁移链路完全一致；远程 task.exit 帧驱动 onExit，H6）
  const ptyOnData = (event: PtyDataEvent): void => {
    activity.noteBytes(event.taskId) // v3.2 字节兜底信号（先记时间戳再广播）
    broadcast(IpcChannels.PtyData, event)
    options.onPtyData?.(event)
  }
  const ptyOnExit = (taskId: string, exitCode?: number): void => {
    inputDraft.clear(taskId) // 任务退出后不再保留未提交草稿，避免恢复后被误判为正在输入
    markStatus(taskId, 'exited', exitCode)
  }
  const localPty = new PtyManager({
    onData: ptyOnData,
    onExit: ptyOnExit
  })

  // 第 2 步 W1 本机终端：独立 manager（不走任务 PTY 链路；不写任务上下文，6.5 同族约束）
  const termLocal = new TermLocalManager({
    onData: (id, data) => broadcast(IpcChannels.TermLocalData, { id, data }),
    onExit: (id, exitCode) => broadcast(IpcChannels.TermLocalExit, { id, exitCode })
  })

  // S4 远程 PTY 枢纽：per-connection RemotePtyManager（协议帧生命周期）+ hooks
  // forwardIn 接线（入站流 pipe 回 task-activity 接收端）+ server.log 帧桥
  const remotePty = new RemotePtyHub({
    connection,
    callbacks: { onData: ptyOnData, onExit: ptyOnExit },
    onServerLog: broadcastRemoteServerLog,
    // v2.2.3（用户实测：VM 重启后每次连接都被要求重装）：WS 不通先自动拉起远端
    // **已装** cwb-server（ensureServer mode:'start'——零上传零解压，拉起 current
    // 指向版本），成功即重试连接；失败才让 needInstall token 上抛弹安装窗
    autoStartServer: async (cid) => {
      try {
        const r = await ensureServer(connection, cid, {
          mode: 'start',
          healthAttempts: 6,
          healthIntervalMs: 5_000,
          onProgress: (p) =>
            broadcastRemoteServerLog({
              connectionId: cid,
              level: p.stage === 'error' ? 'error' : p.stage === 'health' ? 'warn' : 'info',
              message: `[auto-start] ${p.message}`
            })
        })
        return r.ok
      } catch {
        return false // 拉起异常按失败处理（不阻断原错误上抛）
      }
    },
    // claude 裸名（server 侧登录 PATH 解析 nvm shim）；CWB_REMOTE_CLAUDE_BIN 测试注入缝
    claudeBin: process.env['CWB_REMOTE_CLAUDE_BIN'] ?? 'claude',
    hookSink: async () => {
      await activity.ready()
      return { host: '127.0.0.1', port: activity.port }
    },
    // v2.0.1：重启后首连认领——记录 running 的远程任务派生（reconcile attach+回放）
    runningTaskIdsOf: (cid) => {
      const out: string[] = []
      for (const t of tasks.list()) {
        if (t.status !== 'running') continue
        const pc = projects.get(t.projectId)
        if (pc !== undefined && pc.connectionId === cid) out.push(t.id)
      }
      return out
    },
    // v2.2.1：task.meta 补传源（attach/认领后上行——服务器推送文案用显示名+项目名）
    taskMetaOf: (cid, taskId) => {
      const t = tasks.get(taskId)
      if (t === undefined) return undefined
      const pc = projects.get(t.projectId)
      if (pc === undefined || pc.connectionId !== cid) return undefined
      return {
        ...(t.name !== '' ? { name: t.name } : {}),
        ...(pc.name !== '' ? { projectName: pc.name } : {})
      }
    },
    // v2.2.0 手机答复帧：转本地答复桥（本地挂起 resolve / 桌面横幅 / 手机停止）
    answer: {
      onPending: (cid, pending, url) => answerBridgeRef?.handleServerPending(cid, pending, url),
      onSubmit: (cid, pendingId, choice) =>
        answerBridgeRef?.handleServerSubmit(cid, pendingId, choice),
      onResolved: (cid, pendingId, taskId, by, action) =>
        answerBridgeRef?.handleServerResolved(cid, pendingId, taskId, by, action),
      onStop: (cid, taskId) => answerBridgeRef?.handleServerStop(cid, taskId),
      onState: (cid, state) => answerBridgeRef?.handleServerState(cid, state)
    }
  })
  /** task→project.connectionId 路由解析（远程=指向 hub 的 per-connection manager） */
  const connectionIdOfTask = (taskId: string): string | undefined => {
    const task = tasks.get(taskId)
    if (task === undefined) return undefined
    const cid = projects.get(task.projectId)?.connectionId
    return cid !== undefined && cid !== '' ? cid : undefined
  }

  // v2.3.0 桌面提醒通知器：工厂与窗口探针经 AppContextOptions 注入（main.ts 提供）；未注入
  // factory 即静默不发（构造期零 Electron API——ipc.test 以最小 Electron 替身构造 ctx 也不受影响）。
  // 本作用域的依赖在此合并（装配点 A-2 / A-12）：开关与语言取 settings、任务名 / 项目名与 running
  // 取 tasks / projects、挂起判定读 heldTaskIds、活动态读 activity。全是闭包、构造期不调
  //（heldTaskIds 在下方才初始化——通知器构造期不触碰任何依赖，见 desktop-notify.ts）。
  const desktopNotify = createDesktopNotifier({
    ...options.desktopNotify,
    storedFlags: () => appSettings.get().desktopNotify,
    language: () => appSettings.get().language ?? 'zh',
    taskMetaOf: (taskId) => {
      const task = tasks.get(taskId)
      if (task === undefined) return undefined
      return { taskName: task.name, projectName: projects.get(task.projectId)?.name ?? '' }
    },
    isRunning: (taskId) => tasks.get(taskId)?.status === 'running',
    isHeld: (taskId) => heldTaskIds.has(taskId),
    isAwaiting: (taskId) => activity.current(taskId) === 'awaiting',
    // 装配点 A-4（点击 → 先还原窗口再落点）与 1.31（发送失败 → 应用内提示）
    onOpen: (taskId) => broadcastNotifyOpen(taskId),
    onFailed: (e) => broadcastEvent(IpcChannels.NotifyFailed, e)
  })
  /**
   * v2.3.0 手机应答挂起登记（连接 → 任务 → 计数）。每条 pending 恰对应一条 resolved；
   * 仅用于把挂起任务排除出托盘待答复数与桌面通知，不改手机应答行为。
   * v2.3.0（S2b）计数分两栏：`local`=本地任务 hook 经 answerBridge.requestHold 挂起（任一
   * 连接断开时 releaseAll 全量释放且不经 onResolved——登记须随之清）；`remote`=server 帧
   * 送达的远程挂起（只随自己那条连接的断开清）。
   */
  const heldByConnection = new Map<string, Map<string, { remote: number; local: number }>>()
  const heldTaskIds = new Set<string>()
  /**
   * 本地上行、尚未回调 onPending 的挂起 pendingId：经下方 sendFrame 选项捕获 answer.pending
   * 帧（requestHold 对每个本地挂起恰上行一次，且先于其 onPending；远程挂起的 pendingId 由
   * server 生成、不经此路上行）。bridge 的 onPending 据此判定 local——按身份识别。不能用
   * 「本地挂起进行中」这类时序标记：requestHold 的 Promise 要到挂起落定才 resolve，标记
   * 只能覆盖整个挂起生命周期，期间到达的远程挂起会被误标 local。
   */
  const localPendingIds = new Set<string>()
  const syncHeldTaskIds = (): void => {
    heldTaskIds.clear()
    for (const counts of heldByConnection.values()) {
      for (const taskId of counts.keys()) heldTaskIds.add(taskId)
    }
  }
  /**
   * v2.3.0 托盘待答复计数（确认单 1.32 / 1.33）：running ∧ 活动态 awaiting ∧ 不在手机应答
   * 挂起中（1.9 顺延第二步：挂起期间终端里没有可答的对话框，由横幅独占）——与 renderer
   * 的待处理集同口径。仅在值变化时回调 onAttentionChange；初值 0（不回调）。触发源：
   * ① 注意力事件 ② 活动态迁移 ③ 任务状态迁移（markStatus）④ 删任务 / 删项目
   * ⑤ 挂起集合变化。函数声明（提升）：定义在前面的 markStatus 与 task-activity 的
   * 选项都可引用；实际调用最早发生在构造返回之后（hook / 退出均为异步到达），无 TDZ。
   */
  let attentionAwaiting = 0
  function recountAwaiting(): void {
    let awaiting = 0
    for (const t of tasks.list()) {
      if (t.status !== 'running' || heldTaskIds.has(t.id)) continue
      if (activity.current(t.id) === 'awaiting') awaiting += 1
    }
    if (awaiting === attentionAwaiting) return
    attentionAwaiting = awaiting
    options.onAttentionChange?.({ awaiting })
  }
  /**
   * v2.3.0 注意力事件唯一出口（hook 级与 exit 两条产线共用）：广播 + 刷新计数 + 桌面提醒。
   * 装配点 A-2：通知器只接在这里，不必分别追两条产线；通知器自身吞错，不影响前两步。
   */
  function emitAttention(e: TaskAttentionEvent): void {
    broadcastEvent(IpcChannels.TaskAttention, e)
    recountAwaiting()
    desktopNotify.onAttention(e)
  }
  /**
   * 挂起登记增减。+1 的 local 标见 localPendingIds。resolved 事件不带来源——同一任务的挂起
   * 同源（本地任务全 local、远程任务全 remote），两栏不会同时非零；万一同时非零先减
   * remote：宁可残余登记留在 local 栏（断连时多清）也不留在 remote 栏（残留）。
   */
  const noteHeld = (
    connectionId: string | undefined,
    taskId: string,
    delta: 1 | -1,
    local = false
  ): void => {
    const cid = connectionId ?? ''
    let counts = heldByConnection.get(cid)
    if (counts === undefined) {
      if (delta < 0) return
      counts = new Map()
      heldByConnection.set(cid, counts)
    }
    const entry = counts.get(taskId) ?? { remote: 0, local: 0 }
    if (delta > 0) {
      if (local) entry.local += 1
      else entry.remote += 1
    } else if (entry.remote > 0) {
      entry.remote -= 1
    } else {
      entry.local -= 1
    }
    if (entry.remote <= 0 && entry.local <= 0) counts.delete(taskId)
    else counts.set(taskId, entry)
    if (counts.size === 0) heldByConnection.delete(cid)
    syncHeldTaskIds()
    recountAwaiting() // v2.3.0 触发源⑤：挂起集合变化
  }
  /**
   * v2.3.0（收口评审 V-4b）：任务终结 / 被删 → 清它的挂起登记（所有分桶里的该任务条目）。
   * 挂起中的任务被停止或退出时，hook 进程随任务被杀，bridge 的 pending 与 server 上的挂起
   * 不经 onResolved——登记不清的话，这个任务重新跑起来后的下一次待答复会被一直排除出
   * 托盘计数 / 桌面通知 / 收件箱，直到用户处理掉那条陈旧横幅。与 desktopNotify.forgetTask
   * 同点调用；计数由调用方随后的 recountAwaiting 刷新。
   */
  function forgetHeldTask(taskId: string): void {
    let changed = false
    for (const [cid, counts] of heldByConnection) {
      if (counts.delete(taskId)) changed = true
      if (counts.size === 0) heldByConnection.delete(cid)
    }
    if (changed) syncHeldTaskIds()
  }
  // v2.2.0 手机答复桥（本地任务 hook 挂起 + presence 播报 + 桌面中止）
  const answerBridge: AnswerBridge = new AnswerBridge({
    getConfig: () => notify.getAnswer(),
    answerConnection: () => remotePty.answerConnectionId(),
    sendFrame: (cid, frame) => {
      // v2.3.0（S2b）：本地上行 answer.pending——记下 pendingId，供 onPending 判定 local
      const pendingId = frame.type === 'answer.pending' ? frame.pending.pendingId : undefined
      if (pendingId !== undefined) localPendingIds.add(pendingId)
      const sent = remotePty.sendFrame(cid, frame)
      // 未送出：requestHold 立即回落、不会有 onPending——不留待认的 id
      if (!sent && pendingId !== undefined) localPendingIds.delete(pendingId)
      return sent
    },
    broadcastPresence: (lastInputAt, focused) => remotePty.broadcastPresence(lastInputAt, focused),
    taskMetaOf: (taskId) => {
      const task = tasks.get(taskId)
      const project = task !== undefined ? projects.get(task.projectId) : undefined
      return {
        ...(task !== undefined ? { taskName: task.name } : {}),
        ...(project !== undefined ? { projectName: project.name } : {})
      }
    },
    stopTask: (taskId) => {
      // v2.2.2（用户 2026-11-17 指令）：手机发起的停止同样不推「已停止」——
      // 应答页自身即有停止反馈，推送是重复打扰
      void stopTask(taskId, { quiet: true }).catch(() => {
        /* 手机停止失败静默（任务可能已退出） */
      })
    },
    onPending: (info) => {
      // v2.3.0（S2b）：pendingId 出自本地上行=本地挂起（local）；否则是 server 帧送达的远程挂起
      const local = localPendingIds.delete(info.pending.pendingId)
      noteHeld(info.connectionId, info.pending.taskId, 1, local)
      broadcast(IpcChannels.AnswerPending, info)
    },
    onResolved: (e) => {
      noteHeld(e.connectionId, e.taskId, -1)
      broadcast(IpcChannels.AnswerResolved, e)
    },
    onState: (s) => broadcast(IpcChannels.AnswerState, s)
  })
  answerBridgeRef = answerBridge
  // 在场心跳：窗口焦点即时播报 + 30s 定时（键入节流在桥内）。
  // 可选调用：部分集成测试以最小 Electron 替身构造 ctx（无 app.on）。
  app.on?.('browser-window-focus', () => answerBridge.setFocused(true))
  app.on?.('browser-window-blur', () => answerBridge.setFocused(false))
  answerBridge.startPresenceHeartbeat()
  // 连接断开：本地挂起全部空响应释放（避免桌面永久无框——claude 回落 TUI）
  if (options.connection !== undefined) {
    connection.onStateChange((e) => {
      if (e.state === 'connected') return
      answerBridge.releaseAll()
      // v2.3.0：releaseAll 只落定挂起的 Promise、不回调 onResolved——挂起登记会残留，任务被
      // 永久排除出托盘待答复计数（claude 已回落 TUI，其实可答）。
      // v2.3.0（S2b）精确清理：① 断连连接自己的分桶整体清（其上的远程挂起随连接消亡）；
      // ② 其余分桶只清 local 栏——releaseAll 释放的是全部本地挂起，与承载连接无关；仍连接
      // 的其它连接上的远程挂起保留（只随自己那条连接的断开清）。
      let changed = heldByConnection.delete(e.connectionId)
      for (const [cid, counts] of heldByConnection) {
        for (const [taskId, entry] of counts) {
          if (entry.local === 0) continue
          entry.local = 0
          changed = true
          if (entry.remote === 0) counts.delete(taskId)
        }
        if (counts.size === 0) heldByConnection.delete(cid)
      }
      if (changed) {
        syncHeldTaskIds()
        recountAwaiting()
      }
    })
  }

  // v1.7.0 远程通知分流（用户指令：本地和远程都要 webhook 通知）：远程任务的
  // 推送取 VM 侧 ~/.cwb/notify.json 触发（缓存+写穿失效；远端无配置=不推送，
  // 绝不回落本地配置——两侧配置语义隔离）；本地任务走本地配置（不变）。
  /** 远端无配置/读取失败时的哨兵（enabled=false → 内部走 skipped 分支） */
  const DISABLED_NOTIFY: NotifyConfig = { url: '', enabled: false, channel: 'generic' }

  /** 远程任务 notify 配置解析（60s 缓存；失败缓存 null 且本次不推送） */
  function withRemoteNotifyConfig(cid: string, fn: (cfg: NotifyConfig) => void): void {
    const cached = remoteNotifyCache.get(cid)
    if (cached !== undefined && Date.now() - cached.at < REMOTE_NOTIFY_CACHE_TTL_MS) {
      fn(cached.cfg ?? DISABLED_NOTIFY)
      return
    }
    void readRemoteNotify(connection, cid)
      .then((cfg) => {
        remoteNotifyCache.set(cid, { cfg, at: Date.now() })
        fn(cfg ?? DISABLED_NOTIFY)
      })
      .catch(() => {
        remoteNotifyCache.set(cid, { cfg: null, at: Date.now() })
      })
  }

  /**
   * v2.2.2（用户 2026-11-17 指令）：推送的「桌面在场」门控——任一任务终端
   * presenceMin 分钟内有键入（AnswerBridge 键入心跳）= 人在电脑前，awaiting/
   * 完成/异常/退出全部静默。本地与远程（旧 server 补推）同门；新 server 侧
   * 有对称门控（cwb-server hook 路由/onTaskExit）。手动「测试推送」不经此。
   */
  function desktopNotifyPresent(): boolean {
    return !answerBridge.desktopAway(notify.getAnswer().presenceMin)
  }

  function routeNotifyActivity(e: TaskActivityEvent): void {
    if (e.activity !== 'awaiting') return
    if (desktopNotifyPresent()) return // v2.2.2 在场静默
    const cid = connectionIdOfTask(e.taskId)
    if (cid === undefined) {
      notify.onActivityEvent(e)
      return
    }
    // v2.0.2 推送服务器侧化：server ≥0.1.1 时 webhook 由 server 就地推送
    // （VM 侧 ~/.cwb/notify.json + VM 网络直达；客户端离线照常）——客户端不再重复推
    if (remotePty.serverPushesNotifyFor(cid)) return
    withRemoteNotifyConfig(cid, (cfg) => notify.onActivityEvent(e, cfg))
  }

  /**
   * v2.2.0 A 链（完成/停止/退出推送）hook 分流：
   * - 本地任务：本地 notify.json（Stop/StopFailure → 完成/异常文案）；
   * - 远程任务：server ≥0.2.0（能力 pushEvents）就地推送 → 客户端不重复；
   *   旧 server 由客户端按 VM 侧配置补推（配置语义与 awaiting 同源）。
   */
  function routeNotifyHookEvent(taskId: string, event: string, body: string): void {
    if (desktopNotifyPresent()) return // v2.2.2 在场静默
    const cid = connectionIdOfTask(taskId)
    if (cid === undefined) {
      notify.onHookEvent(taskId, event, body)
      return
    }
    void remotePty.serverPushesCompletionFor(cid).then((serverPushes) => {
      if (serverPushes) return
      withRemoteNotifyConfig(cid, (cfg) => notify.onHookEvent(taskId, event, body, cfg))
    })
  }

  /** v2.2.0 A 链：任务终态（markStatus 调用）→ 完成并退出/停止/异常退出文案 */
  function routeNotifyExit(taskId: string, status: 'stopped' | 'exited', exitCode: number): void {
    const stopped = status === 'stopped'
    if (desktopNotifyPresent()) return // v2.2.2 在场静默（app-quit 杀树已由 quitting 门控）
    const cid = connectionIdOfTask(taskId)
    if (cid === undefined) {
      notify.onTaskExit(taskId, exitCode, stopped)
      return
    }
    void remotePty.serverPushesCompletionFor(cid).then((serverPushes) => {
      if (serverPushes) return
      withRemoteNotifyConfig(cid, (cfg) => notify.onTaskExit(taskId, exitCode, stopped, cfg))
    })
  }
  // ctx.pty = 路由后端（本地/远程按 connectionId 分派；spawn 前的显式远程分支
  // 直接用 remotePty.managerFor——记录未落盘时路由查不到归属）
  const pty: PtyBackend = new RoutingPtyManager(localPty, remotePty, connectionIdOfTask)

  /**
   * S4 远程任务 settings（4.6=A 单轨）：
   * 1) hooks URL base=VM 侧 forwardIn 转发口（hub 接线，入站流回本机接收端）；
   * 2) 文件经 SFTP 写 VM ~/.cwb-server/task-settings/<taskId>.json（exec 预建目录+
   *    取 $HOME，一次往返；taskId 为 uuid 无注入面）；返回远端路径作 --settings 参数。
   * epoch 顺序照本地先例：调用方先 activity.noteSpawn 再调本函数（捕获新 epoch）。
   */
  /**
   * 远程任务 settings 构造（S4 hooks 载体；v1.6.0 增 provider env 注入缝）：
   * env 非空时并入 settings JSON 的 env 段（claude 启动时应用——与本地 spawn env
   * 等效；值源自 VM 侧 ~/.cwb/providers.json 解析，非客户端本地配置）。
   */
  async function buildRemoteSettings(
    connectionId: string,
    taskId: string,
    env?: Record<string, string>
  ): Promise<string> {
    // v2.0.2（用户指令：推送服务器侧化）：hooks 直 POST 到 server 本机口
    // （≥0.1.1；旧 server 自动回退 SSH forwardIn 转发口）
    const urlBase = await remotePty.hookUrlBaseFor(connectionId)
    const prep = await connection.exec(
      connectionId,
      `h=$(printf %s "$HOME"); mkdir -p "$h/${REMOTE_SETTINGS_DIR}" && printf %s "$h"`
    )
    if (prep.code !== 0) throw new Error(`remote settings dir prepare failed (exit ${prep.code})`)
    const home = prep.stdout.trim().split('\n').pop() ?? ''
    if (home === '') throw new Error('remote HOME unavailable')
    const path = `${home}/${REMOTE_SETTINGS_DIR}/${taskId}.json`
    const sftp = await connection.sftp(connectionId)
    return activity.buildSettings(taskId, {
      urlBase,
      sink: { path, write: (content) => sftp.writeFile(path, content) },
      ...(env !== undefined ? { env } : {})
    })
  }

  /**
   * v1.6.0 远程任务的 provider env 解析：注册表读 VM `~/.cwb/providers.json`
   * （缺失/损坏=空注册表=不注入——与本地容错同语义）。任何读取失败（SSH 异常/
   * 桩 exec 未支持等）一律降级为不注入——模型配置解析绝不阻断任务创建/恢复。
   * S5 的 3.3=A 边界（远程不注入 ANTHROPIC_*）就此升级：配置与任务同侧（VM），
   * 注入值全部源自 VM 文件，客户端本地配置不再参与远程任务。
   */
  async function resolveRemoteProviderEnv(
    connectionId: string,
    providerId: string | undefined,
    model: string | undefined,
    modelMode: 'auto' | undefined
  ): Promise<Record<string, string> | undefined> {
    try {
      const registry = await readRemoteProviders(connection, connectionId)
      return resolveProviderEnvFrom(registry, providerId, model, modelMode, 'remote')
    } catch {
      return undefined
    }
  }

  // v1.2.0 skill 市场 / v1.2.1 插件 skill 的注入缝（同 CWB_SKILLS_USER_ROOT 先例，防读真实 ~/.claude）
  const skillMarketHome = process.env['CWB_SKILL_MARKET_HOME']

  // v0.5③ skill 管理（只读扫描用户级+项目级；v1.2.1 增加插件级；移除走回收站+realpath 归属校验）
  const pluginSkills = new PluginSkills(skillMarketHome ? { home: () => skillMarketHome } : {})
  // S5：远程项目目录在 VM——本机 fs 扫描其 .claude/skills 无意义（开发机同路径会读到
  // 错误一侧），本机扫描只含本地项目；远程上下文的 skills 展示走 SkillsStore.listRemote
  const skills = new SkillsStore({
    projects: () =>
      projects.list().filter((p) => p.connectionId === undefined || p.connectionId === ''),
    pluginSkills
  })
  // v2.4.2 Skills 矩阵：CodeBuddy 无插件机制，只读 ~/.codebuddy/skills
  const codebuddySkills = new SkillsStore({
    userRoot: () => join(homedir(), '.codebuddy', 'skills'),
    projects: () => [],
    plugins: false,
    remoteSkillsDir: '.codebuddy/skills'
  })

  // v0.5③ CLI 命令执行器：独立隐藏 PTY，输出仅走 cwb:event:cli-output（不进 PtyData/noteBytes）
  const cli = new CliRunner({
    onData: (event: CliOutputEvent) => broadcast(IpcChannels.CliOutput, event),
    onExit: (commandId, exitCode) =>
      broadcast(IpcChannels.CliOutput, { commandId, type: 'exit', exitCode }),
    language: mainLanguage
  })

  // v1.2.0 skill 市场：只读本机 marketplace 目录（搜索/过滤）；安装与刷新复用 CLI 受控执行面
  const skillMarket = new SkillMarket(skillMarketHome ? { home: skillMarketHome } : {})

  /**
   * v0.9 S13 会话导入：持久化经 importTasksFromSessionsImpl，广播在此（renameTask 先例）。
   * renderer 任务列表经 onTaskUpdate 推送自动出现导入任务。
   * S5 6.2=a：远程项目（project.connectionId 非空）自动换远端数据源
   * （createRemoteSessionReader：SFTP 语义经 exec find/head 实现，HOME 根解析）——
   * 解析/落库/广播链路同本机。
   */
  async function importTasksFromSessions(projectId: string): Promise<TaskRecord[]> {
    const project = projects.get(projectId)
    const remoteCid =
      project?.connectionId !== undefined && project.connectionId !== ''
        ? project.connectionId
        : undefined
    // v2.2.1 墓碑集随每次导入现取（远程/本地两分支共用基底——远程分支不得整体覆写掉）
    let opts: ImportTasksOptions = { skipSessionIds: new Set(deletedSessions.all()) }
    if (remoteCid !== undefined) {
      opts = {
        ...opts,
        reader: createRemoteSessionReader(connection, remoteCid),
        resolveProjectsRoot: async () => {
          const r = await connection.exec(remoteCid, `printf %s "$HOME"`)
          const home = r.stdout
            .trim()
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l !== '')
            .pop() ?? ''
          if (home === '') throw new Error('remote HOME unavailable')
          return `${home}/.claude/projects`
        }
      }
    }
    const added = await importTasksFromSessionsImpl(projectId, projects, tasks, opts)
    for (const record of added) broadcastTaskUpdate(record)
    return added
  }

  /**
   * S5 3.12=a 远程会话导入的挂起/补跑：项目记录即挂起登记（带 connectionId 的项目
   * 天然构成 deferredImports——重启不丢），连接成功事件统一触发幂等增量补跑
   * （每次连接成功可再增量刷新；importTasksFromSessionsImpl 按 sessionId 全局查重）。
   * in-flight 去重防同连接并发补跑。
   */
  const importingConnections = new Set<string>()
  const runDeferredImports = async (connectionId: string): Promise<void> => {
    if (importingConnections.has(connectionId)) return
    importingConnections.add(connectionId)
    try {
      for (const project of projects.list()) {
        if (project.connectionId !== connectionId) continue
        try {
          await importTasksFromSessions(project.id)
        } catch {
          // 单项目扫描失败不阻断其余（连接恢复后下次连接成功可再补）
        }
      }
    } finally {
      importingConnections.delete(connectionId)
    }
  }
  // 仅在注入真实/mock 连接时订阅（缺省 StubConnectionManager 桩不支持订阅——S1 语义）
  if (options.connection !== undefined) {
    connection.onStateChange((e) => {
      if (e.state === 'connected') void runDeferredImports(e.connectionId)
    })
  }

  /**
   * S5 3.1=C 远端目录检测命令：一次往返取存在性（printf x）与 git（printf g）双标记。
   * bash -ic 包装（任务书口径；test 为 shell 内建本无 PATH 依赖——包装保持与
   * S2/S4 探测面一致，stderr 交互噪音由标记解析免疫）。
   */
  const remoteDirProbeCommand = (dir: string): string => {
    const script = `d=${posixQuote(dir)}; test -d "$d" && printf x; test -d "$d/.git" && printf g`
    return `bash -ic ${posixQuote(script)}`
  }

  async function addProject(dir: string, connectionId?: string): Promise<ProjectRecord> {
    // 本机路径（无参/空参）——行为逐字节不变
    if (connectionId === undefined || connectionId === '') {
      const record = projects.add(dir, isGitRepo(dir))
      // v0.9 S13：打开目录（注册项目）即自动导入该目录的 claude 历史会话（幂等——重复
      // addProject 同 dir 返回既有记录，再导入亦零新增）。导入是尽力而为，失败不阻断注册
      // （可经 cwb:tasks:import-from-sessions 手动重试）。
      try {
        await importTasksFromSessions(record.id)
      } catch {
        // 扫描/读盘失败静默：项目注册是主路径，会话导入为增值功能
      }
      return record
    }
    // S5 远程注册（3.1=C + 7.1 + 3.12=a）：未连接先尽力懒连接（失败不阻断注册——
    // 检测与导入推迟到连接成功事件补跑）
    const lang = mainLanguage()
    let online = connection.getState(connectionId) === 'connected'
    if (!online) {
      try {
        await connection.connect(connectionId)
        online = connection.getState(connectionId) === 'connected'
      } catch {
        online = false // VM 未启/认证错/TOFU 未确认——注册照常，检测/导入挂起
      }
    }
    let isGit = false
    if (online) {
      let probe
      try {
        probe = await connection.exec(connectionId, remoteDirProbeCommand(dir))
      } catch (err) {
        throw new Error(
          translate(lang, 'conn.proj.probeFailed', {
            detail: err instanceof Error ? err.message : String(err)
          })
        )
      }
      if (!probe.stdout.includes('x')) {
        throw new Error(translate(lang, 'conn.proj.dirMissing', { dir }))
      }
      isGit = probe.stdout.includes('g')
    }
    const record = projects.add(dir, isGit, connectionId)
    if (online) {
      try {
        await importTasksFromSessions(record.id) // 注册即导入（已连接分支）
      } catch {
        // 同本机语义：尽力而为
      }
    }
    return record
  }

  async function removeProject(id: string): Promise<void> {
    // 其任务逐个停止并删记录；worktree 保留磁盘，由用户手清（spec 约定）。
    // S4：远程项目经 hub 定向后端清理（kill=协议 task.kill；本地任务照旧杀树）
    const remoteCid = projects.get(id)?.connectionId
    for (const task of tasks.list(id)) {
      if (remoteCid !== undefined && remoteCid !== '') {
        const m = remotePty.managerFor(remoteCid)
        if (m.isRunning(task.id)) m.kill(task.id)
        m.forget(task.id)
      } else {
        if (pty.isRunning(task.id)) pty.kill(task.id)
        pty.forget(task.id)
      }
      tasks.remove(task.id)
      activity.forget(task.id)
      desktopNotify.forgetTask(task.id) // v2.3.0：删项目连带删任务——同 removeTask
      forgetHeldTask(task.id)
    }
    recountAwaiting() // v2.3.0 触发源④：删项目连带删任务
    projects.remove(id)
  }

  async function renameProject(id: string, name: string): Promise<ProjectRecord> {
    const record = projects.rename(id, name)
    if (!record) throw new Error(`project not found: ${id}`)
    return record
  }

  async function createTask(
    projectId: string,
    name: string,
    opts: CreateTaskOptions
  ): Promise<TaskRecord> {
    const project = projects.get(projectId)
    if (!project) throw new Error(`project not found: ${projectId}`)
    const taskId = randomUUID()
    // S4 远程路由（project.connectionId 非空 → RemotePtyManager）：argv=Linux 形态
    // （claude 裸名，server 侧登录 PATH 解析）、settings SFTP 写 VM、hooks URL 指向
    // VM 侧 forwardIn 转发口、不注入任何 ANTHROPIC_*（3.3=A，providerEnv 不解析）。
    // 远程项目暂不支持 worktree 隔离（本地 git worktree 操作不适用于 VM 路径——S5 域）。
    const remoteCid =
      project.connectionId !== undefined && project.connectionId !== ''
        ? project.connectionId
        : undefined
    // P1/P2：默认 claude；codebuddy 本地与远程均走适配器（远程平台 Auth 在 VM 侧完成）
    const agentId = opts.agentId ?? 'claude'
    let cwd = project.dir
    let worktreePath: string | undefined
    if (opts.isolation === 'worktree') {
      // S5：远程显式拒绝（校验前移——先于任何 worktree 磁盘操作抛出；正式文案 i18n）
      if (remoteCid !== undefined) {
        throw new Error(translate(mainLanguage(), 'task.errWorktreeRemote'))
      }
      if (!project.isGit) throw new Error(`worktree isolation requires a git project: ${project.dir}`)
      worktreePath = await worktreeAdd(project.dir, taskId)
      cwd = worktreePath
    }
    // v3.2：epoch+1（作废旧 PTY 迟到 hook）+ 本地合成 idle（绿）——本地/远程同序：
    // 先 noteSpawn 拿新 epoch 再构造 settings（URL 捕获该 epoch）
    activity.noteSpawn(taskId)
    try {
      if (remoteCid !== undefined) {
        // settings 写 VM 入 try：失败与 spawn 失败同路径清理（评审 #5 同语义）。
        // v1.6.0：provider env 自 VM 侧注册表解析并入 settings（用户指令——远程
        // 模型配置存 VM；S5 3.3=A 的「不注入」升级为「注入值源自 VM 文件」）
        const agent = getAdapter(agentId)
        // codebuddy 走平台 Auth：不注入任何 ANTHROPIC_*，envDenylist 按 agent 下发到 VM
        const remoteEnv =
          agentId === 'claude'
            ? await resolveRemoteProviderEnv(remoteCid, opts.providerId, opts.model, opts.modelMode)
            : undefined
        const settingsPath = await buildRemoteSettings(remoteCid, taskId, remoteEnv)
        const remoteArgs =
          agentId === 'claude'
            ? buildNewSessionArgs(taskId, name, {
                skipPermissions: opts.skipPermissions,
                settingsPath
              })
            : agent.buildArgs({
                sessionId: taskId,
                name,
                skipPermissions: opts.skipPermissions,
                settingsPath,
                model: opts.model
              })
        await remotePty.managerFor(remoteCid).spawnClaudeWithOutcome(
          taskId,
          remoteArgs,
          cwd,
          name, // v2.0.2：任务名随 spawn 上行（服务器侧 webhook 推送文案）
          projects.get(projectId)?.name, // v2.2.1：项目名（推送「任务（项目）」）
          {
            // claude 仍走 manager 的 CWB_REMOTE_CLAUDE_BIN 解析（测试/运维缝不动）
            ...(agentId === 'claude' ? {} : { bin: agent.remoteBin() }),
            envDenylist: agent.envDenylist()
          }
        )
      } else {
        // settings 写盘入 try：失败与 spawn 失败同路径清理 worktree/states（评审 #5）
        const settingsPath = await activity.buildSettings(taskId)
        if (agentId === 'claude') {
          // v1.4：任务指定 provider/model/modelMode（缺省走默认链）→ spawn env 注入
          const providerEnv = resolveProviderEnv(opts.providerId, opts.model, opts.modelMode)
          await pty.spawnClaude(
            taskId,
            buildNewSessionArgs(taskId, name, {
              skipPermissions: opts.skipPermissions,
              settingsPath
            }),
            cwd,
            providerEnv
          )
        } else {
          // P1：其它 agent 经适配器装配（平台 Auth，不注入 providerEnv）
          await localPty.spawnAgent(taskId, getAdapter(agentId), {
            sessionId: taskId,
            name,
            skipPermissions: opts.skipPermissions,
            settingsPath,
            model: opts.model
          }, cwd)
        }
      }
    } catch (err) {
      // spawn 失败不留孤儿 worktree/settings（尽力清理）
      activity.forget(taskId)
      if (worktreePath) {
        try {
          await worktreeRemove(project.dir, taskId)
        } catch {
          // 清理失败原样抛出 spawn 错误
        }
      }
      throw err
    }
    const now = new Date().toISOString()
    const record: TaskRecord = {
      id: taskId,
      agentId,
      projectId,
      name,
      sessionId: taskId,
      cwd,
      ...(worktreePath ? { worktreePath } : {}),
      ...(opts.skipPermissions ? { skipPermissions: true } : {}),
      ...(opts.providerId !== undefined && opts.providerId !== ''
        ? { providerId: opts.providerId }
        : {}),
      ...(opts.model !== undefined && opts.model !== '' ? { model: opts.model } : {}),
      ...(opts.modelMode === 'auto' ? { modelMode: 'auto' as const } : {}),
      status: 'running',
      createdAt: now,
      lastActiveAt: now
    }
    const saved = tasks.upsert(record)
    broadcastTaskUpdate(saved)
    return saved
  }

  async function resumeTask(taskId: string): Promise<TaskRecord> {
    const task = tasks.get(taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    if (task.status === 'running') throw new Error(`task ${taskId} is running, cannot resume`)
    // S4：远程任务的 resume 语义=5.9=b 保活恢复——server 侧仍存活则 re-attach（不
    // 重复 spawn，RemotePtyManager 内 task.list 对账），已消亡则正常重 spawn
    const remoteCid = connectionIdOfTask(taskId)
    // stop 后 PTY 异步 teardown（onExit 才清句柄）而状态是同步广播——恢复按钮立即可点。
    // 短暂等待句柄释放，关闭"点恢复撞上半退出态 → spawn 抛 already running → 静默失败"窗口（评审 F1）
    for (let waited = 0; pty.isRunning(taskId) && waited < 3000; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (pty.isRunning(taskId)) throw new Error(`task ${taskId} PTY still tearing down, retry shortly`)
    // v3.2：resume 同路径——epoch+1 + 本地合成 idle + settings 重写（捕获新 epoch）
    activity.noteSpawn(task.id)
    try {
      if (remoteCid !== undefined) {
        // v1.6.0：resume 同 createTask——远程 provider env 解析并入 settings 重写
        const agent = getAdapter(task.agentId)
        const remoteEnv =
          (task.agentId ?? 'claude') === 'claude'
            ? await resolveRemoteProviderEnv(remoteCid, task.providerId, task.model, task.modelMode)
            : undefined
        const settingsPath = await buildRemoteSettings(remoteCid, task.id, remoteEnv)
        const remoteArgs =
          (task.agentId ?? 'claude') === 'claude'
            ? buildResumeArgs(task.sessionId, task.name, {
                skipPermissions: task.skipPermissions === true,
                settingsPath
              })
            : agent.buildArgs({
                sessionId: task.sessionId,
                name: task.name,
                resume: true,
                skipPermissions: task.skipPermissions === true,
                settingsPath,
                model: task.model
              })
        const outcome = await remotePty.managerFor(remoteCid).spawnClaudeWithOutcome(
          task.id,
          remoteArgs,
          task.cwd,
          task.name, // v2.2.1 修复：resume 未传名——服务器推送显示 id
          projects.get(task.projectId)?.name,
          {
            ...((task.agentId ?? 'claude') === 'claude' ? {} : { bin: agent.remoteBin() }),
            envDenylist: agent.envDenylist()
          }
        )
        // v2.3.0（确认单 1.1，恢复后再挂）：接回的是 server 侧存活任务（断连时的停止请求
        // 压不出去、重启即丢 → 本地 stopped 而进程仍活；重连只认领 running 记录）。旧进程
        // 沿用启动时 settings 里的世代，上面 noteSpawn 的自增覆盖不到它，此后该任务的 hook
        // 会一直因世代不匹配被丢弃。把世代复位待认领：下一个 hook 经既有 canAdopt 规则
        // （任务在跑）采纳其世代。重新 spawn 的路径不复位——否则旧进程的迟到 hook 会劫持
        // 世代，那正是世代校验要防的。
        if (outcome === 'attached') activity.markGenerationPending(task.id)
      } else {
        const settingsPath = await activity.buildSettings(task.id)
        if ((task.agentId ?? 'claude') === 'claude') {
          // v1.4：沿用任务记录的 provider/model 元数据（与 skipPermissions 同语义——切换在下次恢复生效）
          const providerEnv = resolveProviderEnv(task.providerId, task.model, task.modelMode)
          await pty.spawnClaude(
            task.id,
            buildResumeArgs(task.sessionId, task.name, {
              skipPermissions: task.skipPermissions === true,
              settingsPath
            }),
            task.cwd,
            providerEnv
          )
        } else {
          await localPty.spawnAgent(
            task.id,
            getAdapter(task.agentId),
            {
              sessionId: task.sessionId,
              name: task.name,
              resume: true,
              skipPermissions: task.skipPermissions === true,
              settingsPath,
              model: task.model
            },
            task.cwd
          )
        }
      }
    } catch (err) {
      // spawn 失败清理 settings/内存态（评审 #4，与 createTask 对称）
      activity.forget(task.id)
      throw err
    }
    const updated = tasks.upsert({ ...task, status: 'running', lastActiveAt: new Date().toISOString() })
    broadcastTaskUpdate(updated)
    return updated
  }

  async function stopTask(taskId: string, opts: StopTaskOptions = {}): Promise<void> {
    const task = tasks.get(taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    // 显式停止先落 'stopped' 再 kill——防 onExit 抢先标 'exited'（v0.3.2 终态区分）
    // v2.2.2 quiet：关任务窗口停止（本地跳过终态推送；远程 task.kill 帧透传 server 侧静默）
    markStatus(taskId, 'stopped', undefined, opts.quiet === true)
    pty.kill(taskId, opts.quiet === true)
  }

  async function removeTask(taskId: string, opts: RemoveTaskOptions): Promise<void> {
    const task = tasks.get(taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    // S4：远程任务经 hub 定向后端（记录删除前解析归属——路由查 store 会落空）
    const remoteCid = connectionIdOfTask(taskId)
    if (remoteCid !== undefined) {
      const m = remotePty.managerFor(remoteCid)
      if (m.isRunning(taskId)) m.kill(taskId)
      m.forget(taskId)
    } else {
      if (pty.isRunning(taskId)) pty.kill(taskId)
      pty.forget(taskId)
    }
    tasks.remove(taskId)
    // v2.2.1 墓碑：会话 jsonl 仍在磁盘/VM 上——不记则连接成功的增量导入会把
    // 已删任务当新会话拉回（实测「删掉的任务重连后又显示出来」）
    deletedSessions.add(task.sessionId)
    activity.forget(taskId) // v3.2 R8：settings 文件 + 内存态清理（远端文件留置——见 S4 concerns）
    desktopNotify.forgetTask(taskId) // v2.3.0：通知器清理该任务的限频 / 合并状态
    forgetHeldTask(taskId)
    recountAwaiting() // v2.3.0 触发源④：删任务
    if (opts.deleteWorktree && task.worktreePath) {
      const project = projects.get(task.projectId)
      if (project) await worktreeRemove(project.dir, taskId)
    }
  }

  async function renameTask(taskId: string, name: string): Promise<TaskRecord> {
    const record = tasks.rename(taskId, name)
    if (!record) throw new Error(`task not found: ${taskId}`)
    broadcastTaskUpdate(record)
    return record
  }

  /** 切换"跳过权限确认"（v0.3.1）：仅元数据，下次 spawn（恢复）生效；立即广播 */
  async function setTaskSkipPermissions(taskId: string, on: boolean): Promise<TaskRecord> {
    const task = tasks.get(taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const updated = tasks.upsert({ ...task, skipPermissions: on ? true : undefined })
    broadcastTaskUpdate(updated)
    return updated
  }

  /**
   * v1.4 任务级 provider/model 事后修改（照 setTaskSkipPermissions 第 17 法先例）：
   * 仅元数据——下次 spawn/resume 生效（运行中会话不受影响）；空串=清除该字段回退默认链。
   * providerId 允许指向不存在的档案（删除后回退语义由 resolveProviderEnv 兜底）；
   * modelMode:'auto'=CLI 自主选择（清除 model），''/undefined=清除 auto 回到 model 链。
   */
  async function setTaskProvider(
    taskId: string,
    opts: { providerId?: string; model?: string; modelMode?: 'auto' | '' }
  ): Promise<TaskRecord> {
    const task = tasks.get(taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const providerId =
      opts.providerId !== undefined && opts.providerId !== '' ? opts.providerId : undefined
    const modelMode = opts.modelMode === 'auto' ? ('auto' as const) : undefined
    const model = modelMode === 'auto' ? undefined : opts.model !== undefined && opts.model !== '' ? opts.model : undefined
    const updated = tasks.upsert({
      ...task,
      providerId,
      model,
      modelMode,
      lastActiveAt: new Date().toISOString()
    })
    broadcastTaskUpdate(updated)
    return updated
  }

  async function pickDirectory(): Promise<string | null> {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  }

  /**
   * v1.4.2 1M 声明 → Claude Code `[1m]` 后缀（设置页「1M 上下文」勾选的模型注入前追加）。
   * 依据官方 model-config 文档：给模型 ID 追加 [1m] 后，CLI 按 1M 记账、请求前剥离后缀
   * （网关收到的仍是原模型名），同时显式开启 1m beta 头；200K 未识别警告随之消失。
   * 比对用去后缀形式：声明写成 glm-5.3 或 glm-5.3[1m] 均命中；模型本身已有后缀不重复追加。
   */
  function with1mSuffix(model: string, provider: ProviderConfig): string {
    const declared = provider.models1M
    if (declared === undefined || declared.length === 0) return model
    if (/\[1m\]/i.test(model)) return model
    const bare = (m: string): string => m.replace(/\[1m\]/gi, '').trim()
    return declared.some((d) => bare(d) === bare(model)) ? `${model}[1m]` : model
  }

  /**
   * v1.4 provider 解析 → spawn 注入 env。
   * 解析链（用户确认的语义）：任务 providerId > 默认 provider > 不注入（v1.3 前
   * 行为——继承 env 原样透传）；任务引用的 provider 已删除 → 回退默认链。
   * 只做 API 配置注入（协议兼容由 claude CLI 与网关承担）。
   * v1.4：modelMode='auto'（CLI 自主选择）不注入 ANTHROPIC_MODEL；档位映射
   * slotModels → ANTHROPIC_DEFAULT_*_MODEL 照常注入（auto 与固定主模型下均生效）。
   */
  function resolveProviderEnv(
    providerId: string | undefined,
    model: string | undefined,
    modelMode?: 'auto'
  ): Record<string, string> | undefined {
    return resolveProviderEnvFrom(providers.state(), providerId, model, modelMode, 'local')
  }

  /**
   * v1.6.0 抽出（远程任务经 VM 侧 ~/.cwb/providers.json 解析——与本地同一条逻辑）：
   * proxyMode='local' 走本地代理分支（运行中优先）；'remote' 只认 provider.proxyUrl
   * （VM 侧无客户端本地代理概念——端点由 VM 的 claude 消费，代理可达性以 VM 视角为准）。
   */
  function resolveProviderEnvFrom(
    registry: ProviderRegistryState,
    providerId: string | undefined,
    model: string | undefined,
    modelMode: 'auto' | undefined,
    proxyMode: 'local' | 'remote'
  ): Record<string, string> | undefined {
    const provider =
      (providerId !== undefined && providerId !== ''
        ? registry.providers.find((p) => p.id === providerId)
        : undefined) ??
      (registry.defaultProviderId !== undefined
        ? registry.providers.find((p) => p.id === registry.defaultProviderId)
        : undefined)
    if (provider === undefined) return undefined
    const env: Record<string, string> = { ANTHROPIC_BASE_URL: provider.baseUrl }
    if (provider.apiKey !== '') {
      env[provider.apiKeyType === 'api_key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'] =
        provider.apiKey
    }
    // 任务模型：auto=CLI 自主（跳过 ANTHROPIC_MODEL，档位映射/供应商默认接管）
    if (modelMode !== 'auto') {
      const effectiveModel = model !== undefined && model !== '' ? model : provider.defaultModel
      if (effectiveModel !== undefined && effectiveModel !== '') {
        env['ANTHROPIC_MODEL'] = with1mSuffix(effectiveModel, provider)
      }
    }
    // 档位映射（Anthropic 格式）：CLI 按档位选模型时落到具体模型
    const slots = provider.slotModels
    if (slots !== undefined) {
      if (slots.sonnet !== undefined && slots.sonnet !== '') {
        env['ANTHROPIC_DEFAULT_SONNET_MODEL'] = with1mSuffix(slots.sonnet, provider)
      }
      if (slots.opus !== undefined && slots.opus !== '') {
        env['ANTHROPIC_DEFAULT_OPUS_MODEL'] = with1mSuffix(slots.opus, provider)
      }
      if (slots.fable !== undefined && slots.fable !== '') {
        env['ANTHROPIC_DEFAULT_FABLE_MODEL'] = with1mSuffix(slots.fable, provider)
      }
      if (slots.haiku !== undefined && slots.haiku !== '') {
        env['ANTHROPIC_DEFAULT_HAIKU_MODEL'] = with1mSuffix(slots.haiku, provider)
      }
    }
    // v1.4 网络代理（照搬 cc-switch：Anthropic 原生格式直连官方需代理）：
    // 大小写双写（Node/undici 与常见 CLI 读法不同），NO_PROXY 豁免本机回调——
    // hooks 活动上报走 127.0.0.1，经代理会被劫持（cc-switch issue #1264 同源问题）。
    // 本地代理运行期间：统一指向本地代理（路由由代理按端点 host 决定直连/外部代理），
    // 不再直注 provider.proxyUrl——provider 代理配置改动即时生效（无需重 spawn）
    const applyProxy = (p: string): void => {
      env['HTTP_PROXY'] = p
      env['HTTPS_PROXY'] = p
      env['http_proxy'] = p
      env['https_proxy'] = p
      env['NO_PROXY'] = '127.0.0.1,localhost'
      env['no_proxy'] = '127.0.0.1,localhost'
    }
    if (proxyMode === 'local') {
      const local = localProxy.status()
      if (local.running && local.port !== undefined) {
        applyProxy(`http://127.0.0.1:${local.port}`)
      } else if (provider.proxyUrl !== undefined && provider.proxyUrl !== '') {
        applyProxy(provider.proxyUrl)
      }
    } else if (provider.proxyUrl !== undefined && provider.proxyUrl !== '') {
      applyProxy(provider.proxyUrl)
    }
    return env
  }

  return {
    projects,
    tasks,
    pty,
    termLocal,
    activity,
    skills,
    skillsCodebuddy: codebuddySkills,
    cli,
    skillMarket,
    pluginSkills,
    notify,
    /** v2.2.2：main.ts before-quit 先于 killAllTrees 调用（AppContext 契约） */
    markQuitting: () => {
      quitting = true
    },
    providers,
    localProxy,
    resolveProviderEnv,
    smokeReports,
    addProject,
    removeProject,
    renameProject,
    createTask,
    resumeTask,
    stopTask,
    removeTask,
    renameTask,
    setTaskSkipPermissions,
    setTaskProvider,
    probeProviderModels: probeProviderModelsById,
    probeProviderModelsDraft,
    pickDirectory,
    importTasksFromSessions,
    appSettings,
    fontScanner,
    appUpdate,
    connection,
    remotePty,
    answer: answerBridge,
    desktopNotify,
    heldTaskIds,
    attentionAwaitingCount: () => attentionAwaiting
  }
}

/**
 * 注册全部 IPC handler（S2 实现；S4 起接受可选注入的 AppContext 并将其返回，
 * 供 --smoke/--smoke-recovery 编排复用同一真实路径）。
 * handler 参数签名即跨进程调用契约（见 preload/index.ts 与 shared/types.ts），不得改动。
 */
export function registerIpcHandlers(ctx: AppContext = createAppContext()): AppContext {
  const { projects, tasks, pty, activity, smokeReports } = ctx

  // T1 Token 治理：用量读取（本机/远程）驱动采样与压缩/交接判定
  const tokenStatsPath = join(app.getPath('userData'), 'token-stats.json')
  const loadTokenStats = (): Record<string, PersistedState> => {
    try {
      return JSON.parse(readFileSync(tokenStatsPath, 'utf8')) as Record<string, PersistedState>
    } catch {
      return {}
    }
  }
  const saveTokenStats = (all: Record<string, PersistedState>): void => {
    try {
      writeFileSync(tokenStatsPath, JSON.stringify(all), 'utf8')
    } catch {
      /* 统计落盘失败不阻断任务 */
    }
  }
  const tokenGovernor: TokenGovernor = new TokenGovernor({
    now: Date.now,
    load: loadTokenStats,
    save: saveTokenStats,
    write: (taskId, data) => pty.write(taskId, data),
    compactCommand: (instruction, taskId) => {
      const task = tasks.get(taskId)
      return getAdapter(task?.agentId).compactCommand(instruction)
    },
    // v2.4.0：窗口大小取自应用设置，改设置后下一次采样即生效（无需重启）
    windowTokens: () => ctx.appSettings.get().contextWindowTokens,
    // v2.4.0 排队修复：CLI 忙时键入会缓冲到任务结束；且输入框必须有未提交内容时不插话。
    // 只有「任务 idle 且输入框为空」才放闸注入 /compact。
    // 2026-12-02：inputDraft 只记用户键入，看不见治理器自己写进 PTY 的 /compact——
    // 追加 hasInjectedCompact 检查，避免 token 采样波动时在同一输入框堆第二条。
    canInject: (taskId): boolean =>
      activity.current(taskId) === 'idle' &&
      !inputDraft.hasDraft(taskId) &&
      !tokenGovernor.hasInjectedCompact(taskId)
  })
  /** R2 闸门：任务空闲且输入框为空（与自动压缩注入同一口径） */
  const taskIdle = (taskId?: unknown): boolean =>
    typeof taskId === 'string' && taskId !== '' &&
    activity.current(taskId) === 'idle' && !inputDraft.hasDraft(taskId)
  /** v2.4.2「仅压缩不交接」：长任务中用摘要替代现场可能丢信息——关掉交接提示，压缩照常 */
  const broadcastHandoff = (e: HandoffSuggestEvent): void => {
    if (ctx.appSettings.get().compactOnly === true) return
    broadcast(IpcChannels.HandoffSuggest, e)
  }

  // S2 连接档案存储（S5 起为远程上下文裁定/远端 sudo 密码解析的前置依赖——创建前移）
  const connectionsStore = new ConnectionsStore(app.getPath('userData'), electronSafeStorage())
  /**
   * S5 远程上下文（6.1/6.3/6.5）：「当前默认/最后使用连接」的 main 侧裁定——
   * v1 单服务器无歧义；多档案取第一个已连接者（多于一个时 UI 显式选择归后续迭代，
   * 任务书授权 main 侧取第一个已连接）。返回的 SkillInfo/市场条目携带 VM 绝对
   * 路径——来源由路径形态标注（契约 SkillInfo 无连接字段，禁碰）。
   */
  // handle（renderer invoke，带返回值）
  ipcMain.handle(IpcChannels.ProjectsList, () => projects.list())
  ipcMain.handle(IpcChannels.ProjectsAdd, (_e, dir: string, connectionId?: string) =>
    // S5：第二参 connectionId（契约 v2.2/preload 已透传）非空=远程注册（3.1=C/7.1）
    ctx.addProject(dir, typeof connectionId === 'string' && connectionId !== '' ? connectionId : undefined)
  )
  ipcMain.handle(IpcChannels.ProjectsRemove, (_e, id: string) => ctx.removeProject(id))
  ipcMain.handle(IpcChannels.ProjectsRename, (_e, id: string, name: string) => ctx.renameProject(id, name))
  ipcMain.handle(IpcChannels.TasksList, (_e, projectId?: string) => tasks.list(projectId))
  ipcMain.handle(IpcChannels.TasksCreate, (_e, projectId: string, name: string, opts: CreateTaskOptions) =>
    ctx.createTask(projectId, name, opts)
  )
  ipcMain.handle(IpcChannels.TasksResume, (_e, taskId: string, cold?: boolean) => {
    // R1：用户确认仍要恢复陈旧会话——登记首采样排除 + 60s 自动压缩抑制
    if (cold === true) tokenGovernor.markColdResume(taskId)
    return ctx.resumeTask(taskId)
  })
  ipcMain.handle(IpcChannels.TasksStop, (_e, taskId: string, opts?: StopTaskOptions) =>
    ctx.stopTask(taskId, opts)
  )
  ipcMain.handle(IpcChannels.TasksRemove, (_e, taskId: string, opts: RemoveTaskOptions) =>
    ctx.removeTask(taskId, opts)
  )
  ipcMain.handle(IpcChannels.TasksRename, (_e, taskId: string, name: string) => ctx.renameTask(taskId, name))
  ipcMain.handle(IpcChannels.TasksSetSkipPermissions, (_e, taskId: string, on: boolean) =>
    ctx.setTaskSkipPermissions(taskId, on)
  )
  ipcMain.handle(IpcChannels.DialogPickDirectory, () => ctx.pickDirectory())

  // v2.1.7 双击编辑的尺寸上限（用户需求：<5MB）
  const EDIT_TEXT_MAX_BYTES = 5 * 1024 * 1024

  // ── v2.0 远程文件管理（用户确认原型；管理器 per-connection，队列域隔离）────
  const fileManagers = new Map<string, FileTransferManager>()
  const managerFor = (cid: string): FileTransferManager => {
    let m = fileManagers.get(cid)
    if (m === undefined) {
      m = new FileTransferManager({
        connection: ctx.connection,
        connectionId: cid,
        // v2.0.1 修复（用户实测"下载无任何提示"）：进度直连 broadcastEvent——
        // 此前经模块级 broadcastTransfers 指针（预留 main.ts 装配但未接线），
        // 永远为 null → 传输条停在初始快照。broadcastEvent 自带窗口广播与
        // EVENT_CHANNELS 契约校验（TransfersProgress 已在契约内）。
        onProgress: () => broadcastEvent(IpcChannels.TransfersProgress, allTransfers())
      })
      fileManagers.set(cid, m)
    }
    return m
  }
  const allTransfers = (): TransferItem[] => {
    const all: TransferItem[] = []
    for (const m of fileManagers.values()) all.push(...(m.list() as TransferItem[]))
    return all.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0) || b.id.localeCompare(a.id))
  }

  ipcMain.handle(IpcChannels.FilesList, async (_e, cid: unknown, path: unknown) => {
    const c = asCid(cid)
    if (c === undefined) return { ok: false, error: 'no connection' }
    try {
      const sftp = await ctx.connection.sftp(c)
      const dir = typeof path === 'string' && path.trim() !== '' ? path.trim() : '.'
      const real = sftp instanceof RealSftpSession ? sftp : (sftp as unknown as RealSftpSession)
      const resolved = await real.realpath(dir)
      const entries = await real.listAll!(resolved)
      return { ok: true, path: resolved, entries }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(IpcChannels.FilesMkdir, async (_e, cid: unknown, path: unknown) => {
    const c = asCid(cid)
    if (c === undefined || typeof path !== 'string' || path === '') {
      throw new Error('files: invalid mkdir args')
    }
    await (await ctx.connection.sftp(c)).mkdir!(path)
  })

  ipcMain.handle(IpcChannels.FilesRename, async (_e, cid: unknown, from: unknown, to: unknown) => {
    const c = asCid(cid)
    if (c === undefined || typeof from !== 'string' || typeof to !== 'string' || to === '') {
      throw new Error('files: invalid rename args')
    }
    await (await ctx.connection.sftp(c)).rename!(from, to)
  })

  ipcMain.handle(IpcChannels.FilesDelete, async (_e, cid: unknown, path: unknown, isDir: unknown) => {
    // v2.0.1（用户指令）：直接删除不进回收站——文件=unlink；目录=递归 rm -rf
    // （路径 posixQuote 硬化；确认弹窗在 renderer 多选层统一出）
    const c = asCid(cid)
    if (c === undefined || typeof path !== 'string' || path === '') {
      throw new Error('files: invalid delete args')
    }
    if (isDir === true) {
      const r = await ctx.connection.exec(c, `rm -rf ${posixQuote(path)} && printf removed`)
      if (r.code !== 0 || !r.stdout.includes('removed')) {
        throw new Error(r.stderr.trim() !== '' ? r.stderr.trim() : `remote delete failed (exit ${r.code})`)
      }
      return
    }
    await (await ctx.connection.sftp(c)).unlinkFile!(path)
  })

  // v2.2.4 文件面板压缩（用户需求 2026-11-23）：选中项 → tar.gz。校验/命令构造
  // 在 remote-compress.ts（纯逻辑单测）；此处只做执行编排。碰撞预检→tar→printf
  // 回执，失败 stderr 上抛（弹窗内就近显示）。
  ipcMain.handle(
    IpcChannels.FilesCompress,
    async (_e, cid: unknown, dir: unknown, name: unknown, entries: unknown) => {
      const c = asCid(cid)
      const dirOk = typeof dir === 'string' && dir.startsWith('/') ? dir : undefined
      const entriesOk = Array.isArray(entries)
        ? entries.filter((x): x is string => typeof x === 'string')
        : undefined
      if (c === undefined || dirOk === undefined || typeof name !== 'string' || entriesOk === undefined) {
        throw new Error('files: invalid compress args')
      }
      const trimmed = name.trim()
      const nameErr = compressNameError(trimmed)
      if (nameErr !== null) throw new Error(`files: ${nameErr}`)
      const entriesErr = compressEntriesError(entriesOk)
      if (entriesErr !== null) throw new Error(`files: ${entriesErr}`)
      // 碰撞预检：不覆盖既有文件（错误回弹窗就近显示）
      const probe = await ctx.connection.exec(c, buildExistsCommand(dirOk, trimmed))
      if (probe.stdout.includes('exists')) {
        throw new Error('files.compressErrExists')
      }
      const r = await ctx.connection.exec(c, buildTarCommand(dirOk, trimmed, entriesOk))
      if (r.code !== 0 || !r.stdout.includes('compressed')) {
        throw new Error(r.stderr.trim() !== '' ? r.stderr.trim() : `remote compress failed (exit ${r.code})`)
      }
    }
  )

  // ── v2.2.5 Git 管理（IDEA Git 工具窗式；git 自带命令；本地/远程同源 GitRunner）──
  /** 项目 → GitRunner（远程项目经 connection.exec，cwd=项目目录；非 git 项目 null） */
  const gitRunnerFor = (projectId: string): { runner: GitRunner; dir: string } | null => {
    const project = projects.get(projectId)
    if (project === undefined || project.isGit !== true) return null
    const runner =
      project.connectionId !== undefined && project.connectionId !== ''
        ? remoteGitRunner(project.dir, (cmd) => ctx.connection.exec(project.connectionId!, cmd))
        : localGitRunner(project.dir)
    return { runner, dir: project.dir }
  }
  const gitErr = (err: unknown): { ok: false; error: string } => ({
    ok: false,
    error: err instanceof Error ? err.message : String(err)
  })

  ipcMain.handle(IpcChannels.GitStatus, async (_e, projectId: unknown) => {
    const g = typeof projectId === 'string' ? gitRunnerFor(projectId) : null
    if (g === null) return { ok: false, error: 'git: project not found or not a git repo' }
    try {
      const current = await gitCurrentBranch(g.runner)
      return { ok: true, status: await gitRepoStatus(g.runner, current) }
    } catch (err) {
      return gitErr(err)
    }
  })

  ipcMain.handle(IpcChannels.GitLog, async (_e, projectId: unknown, limit: unknown, branch: unknown) => {
    const g = typeof projectId === 'string' ? gitRunnerFor(projectId) : null
    if (g === null) return { ok: false, error: 'git: project not found or not a git repo' }
    const n =
      typeof limit === 'number' && Number.isInteger(limit) && limit >= 10 && limit <= 1000 ? limit : 200
    // v2.2.7：分支过滤（白名单校验后才进命令行；undefined/空串=--all 全分支）
    let br: string | undefined
    if (typeof branch === 'string' && branch !== '') {
      if (!isSafeRef(branch)) return { ok: false, error: 'git: invalid branch ref' }
      br = branch
    }
    try {
      return { ok: true, commits: await gitLog(g.runner, n, br) }
    } catch (err) {
      return gitErr(err)
    }
  })

  ipcMain.handle(IpcChannels.GitCommitDetail, async (_e, projectId: unknown, hash: unknown) => {
    const g = typeof projectId === 'string' ? gitRunnerFor(projectId) : null
    if (g === null) return { ok: false, error: 'git: project not found or not a git repo' }
    if (typeof hash !== 'string' || !isSafeHash(hash)) return { ok: false, error: 'git: invalid hash' }
    try {
      return { ok: true, ...(await gitCommitDetail(g.runner, hash)) }
    } catch (err) {
      return gitErr(err)
    }
  })

  ipcMain.handle(IpcChannels.GitCommitFileDiff, async (_e, projectId: unknown, hash: unknown, path: unknown) => {
    const g = typeof projectId === 'string' ? gitRunnerFor(projectId) : null
    if (g === null) return { ok: false, error: 'git: project not found or not a git repo' }
    if (typeof hash !== 'string' || !isSafeHash(hash) || typeof path !== 'string' || path === '') {
      return { ok: false, error: 'git: invalid commit-file-diff args' }
    }
    try {
      const out = await g.runner.run(commitFileDiffArgs(hash, path))
      return { ok: true, detail: diffDetailOf(path, 'M', out) }
    } catch (err) {
      return gitErr(err)
    }
  })

  /** 动作统一分发：逐 op 白名单校验（ref/hash/名称/URL）→ args → 执行 */
  ipcMain.handle(IpcChannels.GitAction, async (_e, projectId: unknown, action: unknown) => {
    const g = typeof projectId === 'string' ? gitRunnerFor(projectId) : null
    if (g === null) return { ok: false, error: 'git: project not found or not a git repo' }
    if (typeof action !== 'object' || action === null) return { ok: false, error: 'git: invalid action' }
    const a = action as GitActionPayload
    let args: string[] | null = null
    switch (a.op) {
      case 'switch':
        if (isSafeRef(a.branch)) args = switchArgs(a.branch)
        break
      case 'switchTrack':
        if (isSafeRef(a.local) && isSafeRef(a.remoteRef)) args = switchTrackArgs(a.local, a.remoteRef)
        break
      case 'createBranch':
        if (isSafeRef(a.name) && (a.base === undefined || a.base === '' || isSafeRef(a.base))) {
          args = createBranchArgs(a.name, a.base)
        }
        break
      case 'merge':
        if (isSafeRef(a.branch)) args = mergeArgs(a.branch, a.mode)
        break
      case 'pull':
        args = pullArgs(a.mode)
        break
      case 'push':
        if (
          (a.remote === undefined || isSafeRef(a.remote)) &&
          (a.branch === undefined || isSafeRef(a.branch))
        ) {
          args = pushArgs({
            force: a.force === true,
            remote: a.remote,
            branch: a.branch,
            setUpstream: a.setUpstream === true
          })
        }
        break
      case 'deleteBranch':
        if (isSafeRef(a.branch)) args = deleteBranchArgs(a.branch, a.force === true)
        break
      case 'cherryPick':
        if (isSafeHash(a.hash)) args = cherryPickArgs(a.hash)
        break
      case 'stashPush':
        args = stashPushArgs(a.message)
        break
      case 'stashPop':
        if (Number.isInteger(a.index) && a.index >= 0) args = stashPopArgs(a.index, a.apply === true)
        break
      case 'stashDrop':
        if (Number.isInteger(a.index) && a.index >= 0) args = stashDropArgs(a.index)
        break
      case 'remoteAdd':
        if (isSafeRemoteName(a.name) && isSafeRemoteUrl(a.url)) args = remoteAddArgs(a.name, a.url)
        break
      case 'remoteSetUrl':
        if (isSafeRemoteName(a.name) && isSafeRemoteUrl(a.url)) args = remoteSetUrlArgs(a.name, a.url)
        break
      case 'remoteRemove':
        if (isSafeRemoteName(a.name)) args = remoteRemoveArgs(a.name)
        break
    }
    if (args === null) return { ok: false, error: `git: invalid action args (${(a as { op: string }).op})` }
    try {
      await g.runner.run(args)
      return { ok: true }
    } catch (err) {
      return gitErr(err)
    }
  })

  // v2.2.6 剪贴板桥（用户实测终端粘贴全灭的根治）：main 进程 Electron clipboard——
  // 无 renderer navigator.clipboard 的权限/瞬时手势/焦点约束，也不受沙箱 preload
  // API 白名单限制（clipboard 不在白名单内，首版 preload 直连方案调用即抛）。
  ipcMain.handle(IpcChannels.ClipboardRead, async () => {
    try {
      return await clipboard.readText()
    } catch {
      return ''
    }
  })
  ipcMain.handle(IpcChannels.ClipboardWrite, async (_e, text: unknown) => {
    if (typeof text !== 'string' || text === '') return
    try {
      await clipboard.writeText(text)
    } catch {
      /* 剪贴板不可用静默（复制是旁路，不阻塞交互） */
    }
  })

  // v2.0.1（用户指令，参考 FinalShell）：小文本文件双击本机打开——下载到临时
  // 目录（ssh-workbench-peek/，同名带序防叠）+ shell.openPath 系统默认程序。
  // 文本判定=扩展名白名单（10MB 上限在 renderer 预判，main 侧再守一道）。
  /**
   * v2.1.7 双击编辑（用户确认设计）：读远端文本内容（≤5MB；二进制拒绝）。
   * 二进制判定：缓冲含 NUL 字节（标准启发式）。
   */
  ipcMain.handle(IpcChannels.FilesReadText, async (_e, cid: unknown, remotePath: unknown) => {
    const c = asCid(cid)
    if (c === undefined || typeof remotePath !== 'string' || remotePath === '') {
      throw new Error('files: invalid read-text args')
    }
    const sftp = await ctx.connection.sftp(c)
    const st = await sftp.statFile!(remotePath)
    if (!st.exists || st.isDir) return { ok: false as const, error: 'files: read-text target is not a file' }
    if (st.size > EDIT_TEXT_MAX_BYTES) return { ok: false as const, error: 'files: read-text size limit (5MB)', tooLarge: true }
    const buf = await sftp.readRange!(remotePath, 0, st.size)
    if (buf.includes(0)) return { ok: false as const, error: 'files: binary file', binary: true }
    return { ok: true as const, content: buf.toString('utf8'), size: st.size, mtimeMs: st.mtimeMs }
  })

  /** v2.1.7 双击编辑：直写远端（SFTP 覆写；baseMtimeMs 复核远端是否已被改） */
  ipcMain.handle(
    IpcChannels.FilesWriteText,
    async (_e, cid: unknown, remotePath: unknown, content: unknown, baseMtimeMs: unknown) => {
      const c = asCid(cid)
      if (
        c === undefined ||
        typeof remotePath !== 'string' ||
        remotePath === '' ||
        typeof content !== 'string' ||
        content.length > EDIT_TEXT_MAX_BYTES
      ) {
        throw new Error('files: invalid write-text args')
      }
      const sftp = await ctx.connection.sftp(c)
      if (typeof baseMtimeMs === 'number' && Number.isFinite(baseMtimeMs)) {
        const st = await sftp.statFile!(remotePath)
        if (!st.exists || Math.abs(st.mtimeMs - baseMtimeMs) > 1000) {
          return { ok: false as const, error: 'files: remote file changed', conflict: true }
        }
      }
      await sftp.writeFile(remotePath, Buffer.from(content, 'utf8'))
      const st = await sftp.statFile!(remotePath)
      return { ok: true as const, mtimeMs: st.exists ? st.mtimeMs : Date.now() }
    }
  )

  ipcMain.handle(IpcChannels.FilesPickUpload, async (_e, files: unknown, dirs: unknown) => {
    // 本机选择上传源（多选；files/dirs 至少一真）
    const props: Array<'multiSelections' | 'openFile' | 'openDirectory'> = ['multiSelections']
    if (files === true) props.push('openFile')
    if (dirs === true) props.push('openDirectory')
    if (props.length === 1) return null
    const r = await dialog.showOpenDialog({ properties: props })
    return r.canceled ? null : r.filePaths
  })

  ipcMain.handle(
    IpcChannels.FilesUpload,
    async (_e, cid: unknown, localPaths: unknown, remoteDir: unknown, policy: unknown) => {
      const c = asCid(cid)
      const paths = Array.isArray(localPaths) ? localPaths.filter((x): x is string => typeof x === 'string') : []
      const p =
        policy === 'overwrite' || policy === 'skip' || policy === 'rename' ? policy : 'overwrite'
      if (c === undefined || paths.length === 0 || typeof remoteDir !== 'string') {
        throw new Error('files: invalid upload args')
      }
      const r = await managerFor(c).enqueueUpload({ localPaths: paths, remoteDir, policy: p })
      return { items: r.items, conflicts: r.conflicts }
    }
  )

  ipcMain.handle(
    IpcChannels.FilesDownload,
    async (_e, cid: unknown, remotePath: unknown, suggestedName: unknown) => {
      // 落位解析：downloadMode=ask → 保存框（取消返回 null）；direct → 下载目录
      // （+按连接子目录）+ 同名自动重命名（ (1) 循环——与上传 rename 策略同形）
      const c = asCid(cid)
      if (c === undefined || typeof remotePath !== 'string' || remotePath === '') return null
      const name =
        typeof suggestedName === 'string' && suggestedName !== ''
          ? suggestedName
          : remotePath.split('/').pop() ?? 'download.bin'
      const appSettings = ctx.appSettings.get()
      const mode = appSettings.downloadMode === 'ask' ? 'ask' : 'direct'
      let target: string
      if (mode === 'ask') {
        const r = await dialog.showSaveDialog({ defaultPath: name })
        if (r.canceled || r.filePath === undefined) return null
        target = r.filePath
      } else {
        const root =
          appSettings.downloadDir !== undefined && appSettings.downloadDir.trim() !== ''
            ? appSettings.downloadDir.trim()
            : join(app.getPath('downloads'), 'SSH Workbench')
        const connName = connectionsStore.get(c)?.name
        const sub =
          appSettings.downloadPerConnection === false || connName === undefined ? '' : sanitizeFileName(connName)
        const dir = sub === '' ? root : join(root, sub)
        target = uniqueLocalPath(join(dir, sanitizeFileName(name)))
      }
      return managerFor(c).enqueueDownload({ remotePath, localPath: target })
    }
  )

  ipcMain.handle(IpcChannels.TransfersList, () => allTransfers())

  // v2.1.7 传输弹窗「清空已完成」：各连接管理器修剪已完成/失败/取消项后广播
  ipcMain.handle(IpcChannels.TransfersClearFinished, () => {
    for (const m of fileManagers.values()) m.pruneFinished()
    broadcastEvent(IpcChannels.TransfersProgress, allTransfers())
  })

  // v2.1.7 修复：下载实际落位目录（与 FilesDownload direct 路径同源解析；不存在则
  // 就地创建——「打开保存目录」对默认目录也可用，openLocalPath 有存在性门禁）
  ipcMain.handle(IpcChannels.TransfersSaveDir, (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c === undefined) return ''
    const appSettings = ctx.appSettings.get()
    const root =
      appSettings.downloadDir !== undefined && appSettings.downloadDir.trim() !== ''
        ? appSettings.downloadDir.trim()
        : join(app.getPath('downloads'), 'SSH Workbench')
    const connName = connectionsStore.get(c)?.name
    const sub =
      appSettings.downloadPerConnection === false || connName === undefined ? '' : sanitizeFileName(connName)
    const dir = sub === '' ? root : join(root, sub)
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* 无写权限等——返回路径，打开时由 openLocalPath 兜底报错 */
    }
    return dir
  })
  ipcMain.handle(IpcChannels.TransferCancel, (_e, id: unknown) => {
    if (typeof id !== 'string') return
    for (const m of fileManagers.values()) m.cancel(id)
  })
  ipcMain.handle(IpcChannels.TransferRetry, (_e, id: unknown) => {
    if (typeof id !== 'string') return
    for (const m of fileManagers.values()) m.retry(id)
  })

  // ── v2.0.2 git diff 审查（主区审查模式）────────────────────────────
  // cwd 缺省=项目根；worktree 任务传 worktree 路径（改动在 worktree 工作区）。
  // 远程项目经 connection.exec 执行同一 git 命令（runner 注入，命令面同本地）。
  const diffRunnerFor = (projectId: string, cwd: string | undefined) => {
    const project = projects.get(projectId)
    if (!project) throw new Error(translate(mainLanguage(), 'conn.proj.dirMissing', { dir: projectId }))
    const dir = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : project.dir
    if (project.connectionId !== undefined) {
      return {
        dir,
        runner: remoteGitRunner(dir, (cmd) => ctx.connection.exec(project.connectionId!, cmd))
      }
    }
    return { dir, runner: localGitRunner(dir) }
  }
  ipcMain.handle(IpcChannels.DiffList, (_e, projectId: string, cwd?: string) => {
    const { runner } = diffRunnerFor(projectId, cwd)
    return getDiffList(runner)
  })
  ipcMain.handle(
    IpcChannels.DiffFile,
    (_e, projectId: string, cwd: string, path: string, status: DiffFileEntry['status'] = 'M') => {
      if (typeof cwd !== 'string' || typeof path !== 'string' || path === '') {
        throw new Error('diff: invalid args')
      }
      const { runner } = diffRunnerFor(projectId, cwd)
      // 状态字母由 renderer 清单带过（详情透传展示；未跟踪文件 UI 层不请求详情）
      return getDiffFile(runner, path, status)
    }
  )

  // ── v2.1.0 SSH 纯终端（不启 claude CLI——裸 shell，不建任务/不写 tasks.json）──
  // 2026-12-01 所有者指令（W6 同连接多实例）：会话按实例 sid 键控——首实例 sid=cid
  // （旧键/旧事件/旧测试全兼容），第二实例起 `${cid}#n`；ssh2 连接多路复用不变，
  // 每实例独立 shell 通道。重开=先关旧再开新（同 sid 槽）。
  const sshShells = new Map<string, { cid: string; session: SshShellSession }>()
  const sidCidOf = (sid: string): string => {
    const i = sid.indexOf('#')
    return i < 0 ? sid : sid.slice(0, i)
  }
  const allocSid = (cid: string, wantSid?: string): string => {
    if (wantSid !== undefined && wantSid !== '' && sidCidOf(wantSid) === cid && !sshShells.has(wantSid)) {
      return wantSid
    }
    if (!sshShells.has(cid)) return cid
    let n = 2
    while (sshShells.has(`${cid}#${n}`)) n += 1
    return `${cid}#${n}`
  }
  const closeSshShellOf = (sid: string): void => {
    const entry = sshShells.get(sid)
    sshPendingShellSize.delete(sid) // v2.2.1：随关清积压（防泄给下一个新会话）
    if (entry === undefined) return
    sshShells.delete(sid) // 先删——session.close() 触发的 onClose 见 map 未持有即不广播
    try {
      entry.session.close()
    } catch {
      // 已死通道 close 抛错可忽略
    }
  }
  /**
   * F6（评审）：同 cid open 串行化——在途 open 完成前的新 open 排队，杜绝
   * 「双活会话」与被抛弃 open 的孤儿落地（孤儿至多活到下一次 open/断连）。
   */
  const sshOpenChain = new Map<string, Promise<void>>()
  /**
   * v2.2.1 首开宽度竞态修复（按 sid 积压）：会话未立的 resize 先记这里，open 落地即补发。
   */
  const sshPendingShellSize = new Map<string, { cols: number; rows: number }>()
  ipcMain.handle(IpcChannels.SshShellOpen, async (_e, cid: unknown, wantSid?: unknown) => {
    const c = asCid(cid)
    if (c === undefined) return { ok: false, error: 'no connection' }
    const want = typeof wantSid === 'string' && wantSid !== '' ? wantSid : undefined
    // F6：per-cid 串行（在途 open 排队）——同 cid 双 open 交错必产生双活会话
    const prev = sshOpenChain.get(c) ?? Promise.resolve()
    let allocated = ''
    const run = prev.catch(() => {}).then(async () => {
      if (ctx.connection.shell === undefined) {
        throw new Error('shell unsupported by connection manager')
      }
      allocated = allocSid(c, want)
      if (allocated === c) closeSshShellOf(c) // 首实例重开=新会话（本地关——不广播 SshClosed）
      const session = await ctx.connection.shell(c)
      sshShells.set(allocated, { cid: c, session })
      // v2.2.1：会话未立期间积压的栅格立即补发（首开宽度竞态）
      const pending = sshPendingShellSize.get(allocated)
      if (pending !== undefined) {
        sshPendingShellSize.delete(allocated)
        try {
          session.resize(pending.cols, pending.rows)
        } catch {
          // 刚立的通道 resize 失败可忽略——渲染层首数据还会再补一次
        }
      }
      const sid = allocated
      session.onData((chunk) => broadcast(IpcChannels.SshData, { connectionId: c, sid, data: chunk }))
      // F1：仅自然死亡（远端退出/断连）广播——map 仍持有=非本地关（本地关先删 map）
      session.onClose(() => {
        if (sshShells.get(sid)?.session === session) {
          sshShells.delete(sid)
          broadcast(IpcChannels.SshClosed, { connectionId: c, sid })
        }
      })
    })
    sshOpenChain.set(
      c,
      run.finally(() => {
        if (sshOpenChain.get(c) === run) sshOpenChain.delete(c)
      })
    )
    try {
      await run
      return { ok: true, sid: allocated }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.on(IpcChannels.SshShellWrite, (_e, sid: string, data: string) => {
    if (typeof sid !== 'string' || typeof data !== 'string') return
    sshShells.get(sid)?.session.write(data)
  })
  ipcMain.on(IpcChannels.SshShellResize, (_e, sid: string, cols: number, rows: number) => {
    if (typeof sid !== 'string' || typeof cols !== 'number' || typeof rows !== 'number') return
    const entry = sshShells.get(sid)
    if (entry === undefined) {
      // v2.2.1：会话未立（open 在途）——记下待补，open 落地即发（防首开 80×24 丢 resize）
      sshPendingShellSize.set(sid, { cols, rows })
      return
    }
    entry.session.resize(cols, rows)
  })
  ipcMain.handle(IpcChannels.SshShellClose, (_e, sid: unknown) => {
    if (typeof sid === 'string' && sid !== '') closeSshShellOf(sid)
  })

  // ── 第 2 步 W1 本机终端（term-local.*；确认单 2.1/2.2/2.6）─────────────
  ipcMain.handle(IpcChannels.TermLocalOpen, (_e, cwd: unknown): TermLocalSession =>
    ctx.termLocal.open(typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : process.cwd())
  )
  ipcMain.on(IpcChannels.TermLocalWrite, (_e, id: unknown, data: unknown) => {
    if (typeof id === 'string' && typeof data === 'string') ctx.termLocal.write(id, data)
  })
  ipcMain.on(IpcChannels.TermLocalResize, (_e, id: unknown, cols: unknown, rows: unknown) => {
    if (typeof id === 'string' && typeof cols === 'number' && typeof rows === 'number') {
      ctx.termLocal.resize(id, cols, rows)
    }
  })
  ipcMain.handle(IpcChannels.TermLocalClose, (_e, id: unknown) => {
    if (typeof id === 'string') ctx.termLocal.close(id)
  })
  ipcMain.handle(IpcChannels.TermLocalList, (): TermLocalSession[] => ctx.termLocal.list())

  // ── 第 2 步 W4 上下文占用（确认单 4.2：本机 jsonl 尾读；远程随第 3 步发版）──
  ipcMain.handle(
    IpcChannels.TaskUsageGet,
    (_e, cwd: unknown, sessionId: unknown, agentId?: unknown, taskId?: unknown) => {
      if (typeof cwd !== 'string' || typeof sessionId !== 'string' || sessionId === '') {
        return { tokens: null, model: null, idle: false }
      }
      // P1：按任务 agent 取适配器（缺省 claude，返回值与改造前一致）
      const agent = getAdapter(typeof agentId === 'string' ? agentId : undefined)
      const snap = readUsageSnapshot(agent.sessionFile(cwd, sessionId), (line) => agent.parseUsageLine(line))
      // T1：采样驱动治理（仅在 frontmost 任务轮询到用量时发生）
      if (typeof taskId === 'string' && taskId !== '') {
        const decision = tokenGovernor.observe(taskId, snap)
        if (decision.handoff !== undefined) broadcastHandoff(decision.handoff)
      }
      return { ...snap, idle: taskIdle(taskId) }
    }
  )

  // P2：远程任务上下文占用——VM 侧会话 jsonl 尾读，按 agent 解析（claude/codebuddy 目录不同）
  ipcMain.handle(
    IpcChannels.RemoteTaskUsageGet,
    async (_e, cid: unknown, cwd: unknown, sessionId: unknown, agentId?: unknown, taskId?: unknown) => {
      const empty = { tokens: null, model: null }
      if (
        typeof cid !== 'string' ||
        typeof cwd !== 'string' ||
        typeof sessionId !== 'string' ||
        sessionId === ''
      ) {
        return empty
      }
      try {
        const agent = getAdapter(typeof agentId === 'string' ? agentId : undefined)
        const enc =
          agent.id === 'codebuddy' ? codebuddyProjectDirName(cwd) : cwd.replace(/[^a-zA-Z0-9]/g, '-')
        const root = agent.id === 'codebuddy' ? '$HOME/.codebuddy/projects' : '$HOME/.claude/projects'
        const quotedSid = `"${sessionId.replace(/["\\$`]/g, '\\$&')}"`
        const cmd = `f="${root}/${enc}/${quotedSid}.jsonl"; [ -f "$f" ] || exit 0; tail -c 524288 "$f"`
        const r = await ctx.connection.exec(cid, cmd)
        const lines = r.stdout.split('\n')
        for (let i = lines.length - 1; i >= 0; i--) {
          const snap = agent.parseUsageLine(lines[i] ?? '')
          if (snap !== null) {
            if (typeof taskId === 'string' && taskId !== '') {
              const decision = tokenGovernor.observe(taskId, snap)
              if (decision.handoff !== undefined) broadcastHandoff(decision.handoff)
            }
            return { tokens: snap.tokens, model: snap.model, idle: taskIdle(taskId) }
          }
        }
      } catch {
        /* VM 侧读失败——占用条显示「—」，不阻断 */
      }
      return empty
    }
  )

  // ── T1 上下文交接：建议响应 + handoff.md + 续接任务 ──────────────────
  const buildHandoffContent = (task: TaskRecord): string => {
    const file = sessionFileFor(task.cwd, task.sessionId)
    const lines = [
      '# 上下文交接',
      '',
      `- 原任务：${task.name}（${task.id}）`,
      `- 工作目录：${task.cwd}`,
      `- Agent CLI：${task.agentId ?? 'claude'}`,
      `- 生成时间：${new Date().toISOString()}`,
      '',
      '## 待续诉求（最近用户输入，最新在前）',
      ''
    ]
    try {
      const texts = readRecentUserTexts(file)
      lines.push(...(texts.length === 0 ? ['(无)'] : texts.map((x, i) => `${i + 1}. ${x}`)))
    } catch {
      lines.push('(读取失败)')
    }
    lines.push('', '## 近期写入文件', '')
    try {
      const written = readWrittenFiles(file)
      lines.push(...(written.length === 0 ? ['(无)'] : written.slice(0, 20).map((p) => `- ${p}`)))
    } catch {
      lines.push('(读取失败)')
    }
    lines.push('', '## 下一步', '', '- 先读本文件，再按「待续诉求」继续开发；必要时查看原任务会话 jsonl。', '')
    return lines.join('\n')
  }

  ipcMain.handle(IpcChannels.HandoffSnooze, (_e, taskId: unknown) => {
    if (typeof taskId === 'string' && taskId !== '') tokenGovernor.snooze(taskId)
  })

  ipcMain.handle(IpcChannels.HandoffCompactNow, (_e, taskId: unknown) => {
    if (typeof taskId === 'string' && taskId !== '') {
      const decision = tokenGovernor.compactNow(taskId)
      if (decision.handoff !== undefined) broadcastHandoff(decision.handoff)
    }
  })

  ipcMain.handle(IpcChannels.HandoffCreate, async (_e, taskId: unknown) => {
    if (typeof taskId !== 'string' || taskId === '') throw new Error('taskId required')
    const task = ctx.tasks.get(taskId)
    if (task === undefined) throw new Error('task not found')
    const content = buildHandoffContent(task)
    const remoteCid = ctx.projects.get(task.projectId)?.connectionId
    if (remoteCid !== undefined && remoteCid !== '') {
      try {
        const sftp = await ctx.connection.sftp(remoteCid)
        await sftp.writeFile!(`${task.cwd}/.cwb/handoff.md`, content)
      } catch {
        /* VM 侧写失败不阻断续接任务 */
      }
    } else {
      try {
        mkdirSync(join(task.cwd, '.cwb'), { recursive: true })
        writeFileSync(join(task.cwd, '.cwb', 'handoff.md'), content, 'utf8')
      } catch {
        /* 本地写失败不阻断续接任务 */
      }
    }
    const created = await ctx.createTask(task.projectId, `${task.name} · 续`, {
      isolation: task.worktreePath !== undefined ? 'worktree' : 'shared',
      ...(task.agentId !== undefined ? { agentId: task.agentId } : {}),
      ...(task.providerId !== undefined ? { providerId: task.providerId } : {}),
      ...(task.model !== undefined ? { model: task.model } : {}),
      ...(task.modelMode !== undefined ? { modelMode: task.modelMode } : {}),
      ...(task.skipPermissions === true ? { skipPermissions: true } : {})
    })
    const saved = ctx.tasks.upsert({ ...created, handoffFrom: task.id })
    broadcast(IpcChannels.TaskUpdate, saved)
    pty.write(saved.id, `请阅读 .cwb/handoff.md，接续「${task.name}」的未完工作。\r`)
    return saved
  })

  // ── 第 2 步 W4+（2026-12-01 所有者指令；同日验收修正）：模型下拉探测。
  // provider 解析对齐 resolveProviderEnvFrom 回退链（task.providerId → defaultProviderId）；
  // 档位生效值 = 固定模型（ANTHROPIC_MODEL，v1.4 语义优先于档位映射）→ slotModels → renderer 内置表；
  // 探测清单 = provider 预设 ∪ 自动探测（仅预设空时、10 分钟缓存、复用设置中心同探针含代理出口）
  // ∪ 会话观测 ∪ 缺省/固定模型。
  const modelsProbeCache = new Map<string, { models: string[]; at: number }>()
  ipcMain.handle(IpcChannels.ModelsDetectGet, async (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') return { models: [], slots: {}, hasProvider: false }
    const task = ctx.tasks.list().find((t) => t.id === taskId)
    if (task === undefined) return { models: [], slots: {}, hasProvider: false }
    // 2026-12-01 验收澄清（owner）：模型配置与任务同侧——远程任务读 VM 侧 providers.json 且
    // VM 视角探测（与 resolveRemoteProviderEnv 同源）；本机任务读本机注册表（回退链一致）。
    const remoteCid = ctx.projects.get(task.projectId)?.connectionId
    let registry: ProviderRegistryState
    if (remoteCid !== undefined) {
      try {
        registry = await readRemoteProviders(ctx.connection, remoteCid)
      } catch {
        registry = { providers: [] }
      }
    } else {
      registry = ctx.providers.state()
    }
    const provider =
      (task.providerId !== undefined && task.providerId !== ''
        ? registry.providers.find((p) => p.id === task.providerId)
        : undefined) ??
      (registry.defaultProviderId !== undefined
        ? registry.providers.find((p) => p.id === registry.defaultProviderId)
        : undefined)
    // 2026-12-01：观测模型按任务 agent 取会话文件——claude 走 ~/.claude、codebuddy 走
    // ~/.codebuddy（适配器 sessionFile）；否则 codebuddy 任务无 provider 时探测永远为空、切换不可用。
    const observed =
      remoteCid !== undefined || task.sessionId === ''
        ? []
        : readObservedModels(getAdapter(task.agentId).sessionFile(task.cwd, task.sessionId))
    let probed: string[] = []
    if (provider !== undefined && provider.models.length === 0) {
      const cacheKey = `${remoteCid ?? 'local'}:${provider.id}`
      const cached = modelsProbeCache.get(cacheKey)
      if (cached !== undefined && Date.now() - cached.at < 10 * 60_000) {
        probed = cached.models
      } else {
        try {
          const r =
            remoteCid !== undefined
              ? await probeRemoteModels(ctx.connection, remoteCid, provider)
              : await ctx.probeProviderModels(provider.id)
          probed = r.ok === true ? (r.models ?? []) : []
          modelsProbeCache.set(cacheKey, { models: probed, at: Date.now() })
        } catch {
          probed = []
        }
      }
    }
    // 2026-12-01 所有者指令（恢复4档）：档位=provider 配置里的 slotModels 原样加载，
    // 不再被固定模型/缺省模型覆盖（「当前选中模型」的匹配在 renderer 侧做）
    const slots: Partial<Record<'sonnet' | 'opus' | 'haiku' | 'fable', string>> = { ...(provider?.slotModels ?? {}) }
    const models = [
      ...new Set([
        ...(provider?.models ?? []),
        ...probed,
        ...observed,
        ...(provider?.defaultModel !== undefined && provider.defaultModel !== '' ? [provider.defaultModel] : []),
        ...(task.model !== undefined && task.model !== '' ? [task.model] : [])
      ])
    ]
    return {
      models,
      slots,
      hasProvider: provider !== undefined,
      providerName: provider?.name,
      remote: remoteCid !== undefined
    }
  })

  // ── 2026-12-01 所有者指令：交付清单（任务目录 .cwb/deliverables.json；本机 fs / 远程 SFTP）──
  // 2026-12-01 所有者反馈补充：清单是人工约定，代理未维护清单时其会话写入的文件也要可见——
  // 结果并带 sessionWrites（jsonl 写类工具 file_path；本机直读 / VM 侧 exec 提取）。
  /** 远程会话写入：VM jsonl 尾段提取写类工具 file_path（readWrittenFiles 同口径；失败=空） */
  async function readRemoteWrittenFiles(
    cid: string,
    cwd: string,
    sid: string,
    agentId?: string
  ): Promise<string[]> {
    try {
      // 2026-12-01：按 agent 取 VM 侧会话目录；CodeBuddy 目录无前导 '-'，且 arguments 是转义 JSON
      const enc =
        agentId === 'codebuddy' ? codebuddyProjectDirName(cwd) : cwd.replace(/[^a-zA-Z0-9]/g, '-')
      const root = agentId === 'codebuddy' ? '.codebuddy' : '.claude'
      const unescape = agentId === 'codebuddy' ? `sed 's/\\\\"/"/g' | ` : ''
      const f = `$HOME/${root}/projects/${enc}/${sid}.jsonl`
      const cmd =
        `f="${f}"; [ -f "$f" ] || exit 0; ` +
        `grep -E '"name": *"(Write|Edit|MultiEdit|NotebookEdit)"' "$f" | ` +
        `${unescape}grep -o '"file_path": *"[^"]*"' | sed 's/^"file_path": *"//; s/"$//' | tail -60 | ` +
        `while IFS= read -r p; do [ -e "$p" ] && printf '%s\\n' "$p"; done | ` +
        `awk '!seen[$0]++' | head -30`
      const r = await ctx.connection.exec(cid, cmd)
      return r.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s !== '')
    } catch {
      return []
    }
  }
  /**
   * 2026-12-03：远程会话写入时间（路径 + jsonl 时间戳）——浮窗「清空只记时间点」
   * 判定同名文件是否在清空之后重新写出。CodeBuddy 远程日志时间戳是毫秒整数，
   * Claude 是 ISO 字符串；在 VM 侧解析成「路径<TAB>毫秒」回传，避免跨进程 JSON 解析。
   */
  async function readRemoteWrittenTimes(
    cid: string,
    cwd: string,
    sid: string,
    agentId?: string
  ): Promise<Array<{ path: string; at: number }>> {
    try {
      const enc =
        agentId === 'codebuddy' ? codebuddyProjectDirName(cwd) : cwd.replace(/[^a-zA-Z0-9]/g, '-')
      const root = agentId === 'codebuddy' ? '.codebuddy' : '.claude'
      const f = `$HOME/${root}/projects/${enc}/${sid}.jsonl`
      // 用 node 在 VM 上解析（VM 有 node——cwb-server 即 node 进程），输出 路径<TAB>毫秒
      const cmd = `f=${posixQuote(f)}; [ -f "$f" ] || exit 0; node -e '
const fs=require("fs"); const p=process.argv[1];
const lines=fs.readFileSync(p,"utf8").split("\\n");
const seen=new Set();
for(let i=lines.length-1;i>=0 && seen.size<30;i--){
  const l=lines[i]||""; if(!l.includes("file_path")) continue;
  try{ const o=JSON.parse(l);
    const ts=typeof o.timestamp==="number"?o.timestamp:(typeof o.timestamp==="string"?Date.parse(o.timestamp):NaN);
    const args=typeof o.arguments==="string"?JSON.parse(o.arguments):null;
    const cs=(o.message&&o.message.content)||[];
    for(const c of cs){ if(c&&c.type==="tool_use"&&["Write","Edit","MultiEdit","NotebookEdit"].includes(c.name)&&c.input&&typeof c.input.file_path==="string"&&!seen.has(c.input.file_path)){seen.add(c.input.file_path);console.log(c.input.file_path+"\\t"+(Number.isFinite(ts)?ts:0));} }
    if(o.type==="function_call"&&["Write","Edit","MultiEdit","NotebookEdit"].includes(o.name)&&args&&typeof args.file_path==="string"&&!seen.has(args.file_path)){seen.add(args.file_path);console.log(args.file_path+"\\t"+(Number.isFinite(ts)?ts:0));}
  }catch(e){}
}' "$f"`
      const r = await ctx.connection.exec(cid, cmd)
      const out: Array<{ path: string; at: number }> = []
      for (const line of r.stdout.split('\n')) {
        const tab = line.indexOf('\t')
        if (tab <= 0) continue
        const p = line.slice(0, tab).trim()
        const at = Number(line.slice(tab + 1).trim())
        if (p !== '' && Number.isFinite(at)) out.push({ path: p, at })
      }
      return out
    } catch {
      return []
    }
  }

  /** 远程 mtime（一次 exec 批量 stat；失败=空表，排序降级为原序） */
  async function remoteMtimeMap(cid: string, paths: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>()
    if (paths.length === 0) return out
    try {
      const r = await ctx.connection.exec(cid, `stat -c '%Y\\t%n' ${paths.map(posixQuote).join(' ')}`)
      // 2026-12-03 修复：ssh exec 不经 shell 解释，stat 的 '\t' 是字面两字符而非真 TAB
      // （此前按真 TAB 切分 → 全部跳过 → 远程文件 mtimeMs=0 → 清空后被误判为旧文件）。
      // 兼容两种形态：真 TAB 与字面 \t。
      for (const line of r.stdout.split('\n')) {
        const realTab = line.indexOf('\t')
        const literalTab = line.indexOf('\\t')
        const sep = realTab >= 0 ? realTab : literalTab
        if (sep <= 0) continue
        const sec = Number(line.slice(0, sep))
        const p = line.slice(sep + (realTab >= 0 ? 1 : 2))
        if (p !== '' && Number.isFinite(sec)) out.set(p, sec * 1000)
      }
    } catch {
      // 排序降级：保持原有顺序
    }
    return out
  }
  // ── R1 冷回放防护：恢复前判定「空闲 > 缓存 TTL 且上下文 > 100k」────────────
  // 只报告风险不替用户做决定；读失败按非陈旧处理，绝不阻断恢复。
  ipcMain.handle(IpcChannels.ResumeRiskCheck, async (_e, taskId: unknown) => {
    const empty = { stale: false, tokens: null, idleMs: 0 }
    if (typeof taskId !== 'string') return empty
    const task = ctx.tasks.list().find((t) => t.id === taskId)
    if (task === undefined || task.sessionId === '' || task.sessionId === undefined) return empty
    const agent = getAdapter(task.agentId)
    const cid = ctx.projects.get(task.projectId)?.connectionId
    let lastWriteMs = 0
    let tokens: number | null = null
    try {
      if (cid === undefined) {
        const file = agent.sessionFile(task.cwd, task.sessionId)
        try {
          lastWriteMs = statSync(file).mtimeMs
        } catch {
          // 会话文件不存在——无所谓陈旧
        }
        tokens = readUsageSnapshot(file, (line) => agent.parseUsageLine(line)).tokens
      } else {
        const enc =
          agent.id === 'codebuddy' ? codebuddyProjectDirName(task.cwd) : task.cwd.replace(/[^a-zA-Z0-9]/g, '-')
        const root = agent.id === 'codebuddy' ? '.codebuddy' : '.claude'
        const f = `$HOME/${root}/projects/${enc}/${posixQuote(task.sessionId)}.jsonl`
        const r = await ctx.connection.exec(cid, `f="${f}"; [ -f "$f" ] && { stat -c '%Y' "$f"; tail -c 524288 "$f"; }`)
        const lines = r.stdout.split('\n')
        const sec = Number((lines[0] ?? '').trim())
        if (Number.isFinite(sec) && sec > 0) lastWriteMs = sec * 1000
        for (let i = lines.length - 1; i >= 1; i--) {
          const snap = agent.parseUsageLine(lines[i] ?? '')
          if (snap !== null) {
            tokens = snap.tokens
            break
          }
        }
      }
    } catch {
      // 读失败：按非陈旧放行，不阻断恢复
    }
    const idleMs = lastWriteMs > 0 ? Math.max(0, Date.now() - lastWriteMs) : 0
    return { stale: idleMs > 5 * 60_000 && (tokens ?? 0) > 100_000, tokens, idleMs }
  })

  // ── R2 收工前压缩：任务空闲时注入带保留指令的 /compact ────────────────
  ipcMain.handle(IpcChannels.WrapupCompact, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') return
    const task = ctx.tasks.list().find((t) => t.id === taskId)
    if (task === undefined || activity.current(taskId) !== 'idle' || inputDraft.hasDraft(taskId)) return
    // pty 是 RoutingPtyManager——按任务归属自动路由本机/远程，无需手工分流
    tokenGovernor.wrapupCompact(taskId)
  })

  // 2026-12-03：清单由打开浮窗时自动重建——泛型扫描（无目录白名单）+ 扩展名白名单，
  // 写回 .cwb/deliverables.json 后再解析展示；人工条目的 label 保留。
  ipcMain.handle(IpcChannels.DeliverablesGet, async (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') return { files: [], sessionWrites: [] }
    const task = ctx.tasks.list().find((t) => t.id === taskId)
    if (task === undefined) return { files: [], sessionWrites: [] }
    const cid = ctx.projects.get(task.projectId)?.connectionId
    const manifestPath = `${task.cwd}/.cwb/deliverables.json`
    const mode: 'posix' | 'platform' = cid === undefined ? 'platform' : 'posix'
    const bound = lowerBoundMs(task.createdAt)
    try {
      // 1) 泛型扫描：覆盖 deploy/ 等任意输出目录，不枚举目录名
      let rawFiles: ScannedFile[] = []
      try {
        rawFiles =
          cid === undefined
            ? scanLocalDeliverables(task.cwd, bound)
            : parseRemoteFindOutput(
                (await ctx.connection.exec(cid, buildRemoteFindCommand(task.cwd))).stdout
              )
      } catch {
        rawFiles = []
      }
      const discovered: DeliverableItem[] = filterDeliverableCandidates(rawFiles, bound).map(
        (f) => ({ path: f.path, auto: true })
      )

      // 2) 读旧清单：不存在/SFTP 读失败降级为空，不拖垮自动发现
      let parsed: DeliverableItem[] = []
      let sftp: Awaited<ReturnType<typeof ctx.connection.sftp>> | undefined
      try {
        if (cid === undefined) {
          if (existsSync(manifestPath)) {
            parsed = parseDeliverables(readFileSync(manifestPath, 'utf8'), task.cwd, mode)
          }
        } else {
          sftp = await ctx.connection.sftp(cid)
          const st = await sftp.statFile!(manifestPath)
          if (st.exists && !st.isDir && st.size <= 256 * 1024) {
            const buf = await sftp.readRange!(manifestPath, 0, st.size)
            parsed = parseDeliverables(buf.toString('utf8'), task.cwd, 'posix')
          }
        }
      } catch {
        parsed = []
      }

      // 3) 合并 + 写回；写入失败不抛，内存结果继续展示
      const merged = mergeDeliverables(parsed, discovered, task.cwd, mode)
      const body = JSON.stringify({ files: toStoredFiles(merged, task.cwd, mode) }, null, 2)
      try {
        if (cid === undefined) {
          mkdirSync(dirname(manifestPath), { recursive: true })
          const tmp = `${manifestPath}.tmp`
          writeFileSync(tmp, body, 'utf8')
          renameSync(tmp, manifestPath)
        } else {
          if (sftp === undefined) sftp = await ctx.connection.sftp(cid)
          if (typeof sftp.mkdir === 'function') {
            try {
              await sftp.mkdir(`${task.cwd}/.cwb`)
            } catch {
              // 目录已存在
            }
          }
          await sftp.writeFile(manifestPath, Buffer.from(body, 'utf8'))
        }
      } catch {
        // 写失败降级：下面按内存中的 body 解析展示
      }
      // 从写回文本解析，保持 label / 相对路径口径与人工编辑一致
      const manifestFiles = parseDeliverables(body, task.cwd, mode)

      // 4) sessionWrites（Write/Edit 兜底，口径不变）
      // 2026-12-03：会话写入日志带时间戳——浮窗「清空只记时间点」时用它判断
      // 同名文件是否在清空之后被重新写出（文件系统 mtime 可能被复制保留成旧值）。
      const writtenWithTime =
        task.sessionId === ''
          ? []
          : cid === undefined
            ? readWrittenFilesWithTime(getAdapter(task.agentId).sessionFile(task.cwd, task.sessionId))
            : await readRemoteWrittenTimes(cid, task.cwd, task.sessionId, task.agentId)
      const sessionWritesRaw =
        task.sessionId === ''
          ? []
          : cid === undefined
            ? writtenWithTime
                .map((w) => ({ ...w, path: isAbsolute(w.path) ? w.path : join(task.cwd, w.path) }))
                .filter((w) => existsSync(w.path))
                .map((w) => w.path)
            : await readRemoteWrittenFiles(cid, task.cwd, task.sessionId, task.agentId)
      const modifiedAt: Record<string, number> = {}
      for (const w of writtenWithTime) {
        if (w.at <= 0) continue
        const p =
          cid === undefined && !isAbsolute(w.path) ? join(task.cwd, w.path) : w.path
        modifiedAt[p] = Math.max(modifiedAt[p] ?? 0, w.at)
      }

      // 5) 按路径去重 + mtime 倒序（最新生成在最上）
      const seen = new Set<string>()
      const files = [...manifestFiles].filter((f) => {
        if (seen.has(f.path)) return false
        seen.add(f.path)
        return cid !== undefined || existsSync(f.path)
      })
      if (cid === undefined) {
        const mtimeOf = (p: string): number => {
          try {
            return statSync(p).mtimeMs
          } catch {
            return 0
          }
        }
        return {
          files: sortByMtimeDesc(
            files.map((f) => ({ ...f, mtimeMs: mtimeOf(f.path) })),
            (f) => f.mtimeMs
          ),
          sessionWrites: sortByMtimeDesc(sessionWritesRaw, mtimeOf),
          modifiedAt
        }
      }
      const mtimes = await remoteMtimeMap(cid, [...files.map((f) => f.path), ...sessionWritesRaw])
      return {
        files: sortByMtimeDesc(
          files.map((f) => ({ ...f, mtimeMs: mtimes.get(f.path) ?? 0 })),
          (f) => f.mtimeMs
        ),
        remote: true,
        sessionWrites: sortByMtimeDesc(sessionWritesRaw, (p) => mtimes.get(p) ?? 0),
        modifiedAt
      }
    } catch {
      return { files: [], remote: cid !== undefined }
    }
  })

  // v0.9 S13 会话导入（addProject 已自动调用；此为项目菜单手动触发/重扫入口）
  ipcMain.handle(IpcChannels.TasksImportFromSessions, (_e, projectId: string) =>
    ctx.importTasksFromSessions(projectId)
  )
  // v0.5③ skills（SkillInfo 归 renderer 弹窗消费；removeSkill 的归属校验在 main）。
  // S5 6.1=a：远程上下文（活跃连接）展示 VM 侧 ~/.claude/skills+插件清单
  // （listRemote；读失败返回空——不回落本机数据防跨机混淆）。
  ipcMain.handle(IpcChannels.SkillsList, async (_e, cid: unknown, agentId?: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) {
      try {
        // v2.4.2：远程也按 agent 分源——claude 读 VM ~/.claude/skills，CodeBuddy 读 ~/.codebuddy/skills
        const store = agentId === 'codebuddy' ? ctx.skillsCodebuddy : ctx.skills
        return await store.listRemote(ctx.connection, c)
      } catch {
        return [] // 连接中途掉线等——空清单（连接态另由侧栏呈现）
      }
    }
    return agentId === 'codebuddy' ? ctx.skillsCodebuddy.list() : ctx.skills.list()
  })
  ipcMain.handle(
    IpcChannels.SkillsImport,
    async (
      _e,
      cid: unknown,
      fromDir: string,
      target: { scope: 'user' | 'project'; projectId?: string },
      agentId?: unknown,
      fromRemote?: unknown
    ) => {
      // v1.7.0 作用域化：cid 显式参数——远程=本机目录递归 SFTP 上传到 VM
      // ~/.claude/skills/<basename>（project 范围远程不支持——VM 侧项目目录不归
      // 客户端管理，与本地语义对齐拒绝）；本机=原逻辑。
      const c = asCid(cid)
      if (c !== undefined) {
        if (target.scope !== 'user') {
          throw new Error(translate(mainLanguage(), 'skills.errRemoteWrite'))
        }
        const targetAgent: 'claude' | 'codebuddy' = agentId === 'codebuddy' ? 'codebuddy' : 'claude'
        // 矩阵行内安装：源目录是 VM 侧路径 → VM 内复制；市场导入：源目录在本机 → SFTP 上传
        const dest =
          fromRemote === true
            ? await copyRemoteSkillFolder(ctx.connection, c, fromDir, targetAgent)
            : await importRemoteSkillFolder(ctx.connection, c, fromDir, targetAgent)
        return {
          name: dest.split('/').pop() ?? '',
          description: '',
          source: 'user',
          dir: dest
        } as SkillInfo
      }
      return (agentId === 'codebuddy' ? ctx.skillsCodebuddy : ctx.skills).importSkillFolder(fromDir, target)
    }
  )
  ipcMain.handle(IpcChannels.SkillsRemove, async (_e, cid: unknown, skill: SkillInfo) => {
    // v1.7.0 作用域化：远程=VM 侧 mv 到 ~/.claude/.skills-trash（客户端回收站
    // 不适用 VM 路径——错侧）；本机=原回收站逻辑
    const c = asCid(cid)
    if (c !== undefined) {
      await removeRemoteSkill(ctx.connection, c, skill.dir)
      return
    }
    return ctx.skills.removeSkill(skill)
  })
  // v1.2.0 skill 市场：搜索只读本机目录；安装/刷新走 CLI 受控执行面（输出经 CliOutput 广播）。
  // S5 6.1/6.5：远程上下文读 VM 侧 marketplace 目录；安装/刷新经 SSH 远端执行。
  ipcMain.handle(
    IpcChannels.SkillSearch,
    async (_e, cid: unknown, query: unknown, marketplace: unknown, limit: unknown) => {
      const q = typeof query === 'string' ? query : ''
      const m = typeof marketplace === 'string' && marketplace !== '' ? marketplace : undefined
      const l = typeof limit === 'number' && Number.isFinite(limit) ? limit : 50
      const c = asCid(cid)
      if (c !== undefined) {
        try {
          const reader = await openRemoteClaudeHome(ctx.connection, c)
          return await ctx.skillMarket.searchRemote(reader, q, m, l)
        } catch {
          return []
        }
      }
      return ctx.skillMarket.search(q, m, l)
    }
  )
  ipcMain.handle(IpcChannels.SkillMarketplaces, async (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) {
      try {
        const reader = await openRemoteClaudeHome(ctx.connection, c)
        return await ctx.skillMarket.listMarketplacesRemote(reader)
      } catch {
        return []
      }
    }
    return ctx.skillMarket.listMarketplaces()
  })
  ipcMain.handle(
    IpcChannels.SkillMarketInstall,
    async (_e, cid: unknown, installId: unknown) => {
    const lang = mainLanguage()
    if (typeof installId !== 'string') {
      return { ok: false, error: translate(lang, 'skill.errParam') }
    }
    const invalid = validateInstallTarget(installId, lang)
    if (invalid !== null) return { ok: false, error: invalid }
    try {
      // S5：远程上下文经 SSH 在 VM 内执行（6.5=B 全部远端化）；v1.7.0 显式 cid
      const c = asCid(cid)
      const { commandId } =
        c !== undefined
          ? await ctx.cli.runPluginRemote(ctx.connection, c, ['plugin', 'install', installId, '-y'])
          : await ctx.cli.runPlugin(['plugin', 'install', installId, '-y'])
      return { ok: true, commandId }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle(IpcChannels.SkillMarketRefresh, async (_e, cid: unknown) => {
    try {
      const c = asCid(cid)
      const { commandId } =
        c !== undefined
          ? await ctx.cli.runPluginRemote(ctx.connection, c, ['plugin', 'marketplace', 'update'])
          : await ctx.cli.runPlugin(['plugin', 'marketplace', 'update'])
      return { ok: true, commandId }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  // v1.2.1 插件 skill 启用/停用：`claude plugin enable|disable <id> -s user`
  // id 必须来自真实安装记录（白名单）——不接受任意字符串进命令行
  ipcMain.handle(
    IpcChannels.SkillPluginSetEnabled,
    async (_e, cid: unknown, pluginId: unknown, enabled: unknown) => {
      const lang = mainLanguage()
      if (typeof pluginId !== 'string' || !isValidPluginId(pluginId)) {
        return { ok: false, error: translate(lang, 'skill.errIdFormat') }
      }
      if (typeof enabled !== 'boolean') {
        return { ok: false, error: translate(lang, 'skill.errParam') }
      }
      // S5：远程上下文白名单取 VM 侧安装记录（installedIdsRemote）；v1.7.0 显式 cid
      const c = asCid(cid)
      const installed =
        c !== undefined
          ? await ctx.pluginSkills
              .installedIdsRemote(await openRemoteClaudeHome(ctx.connection, c))
              .catch(() => [] as string[])
          : ctx.pluginSkills.installedIds()
      if (!installed.includes(pluginId)) {
        return { ok: false, error: translate(lang, 'skill.errNotInstalled', { id: pluginId }) }
      }
      try {
        const { commandId } =
          c !== undefined
            ? await ctx.cli.runPluginRemote(ctx.connection, c, [
                'plugin',
                enabled ? 'enable' : 'disable',
                pluginId,
                '-s',
                'user'
              ])
            : await ctx.cli.runPlugin([
                'plugin',
                enabled ? 'enable' : 'disable',
                pluginId,
                '-s',
                'user'
              ])
        return { ok: true, commandId }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )
  // v0.5③ CLI 执行（校验+spawn 即返 commandId；拒绝抛带原因 Error）。
  // S5 M10 路由：第二参 connectionId 非空 → SSH 远端执行（bash -ic+输出回投+exit 事件）；
  // 空 → 本机现行为不变。
  ipcMain.handle(IpcChannels.CliRun, (_e, command: string, connectionId?: string) => {
    if (typeof connectionId === 'string' && connectionId !== '') {
      return ctx.cli.runRemote(ctx.connection, connectionId, command)
    }
    return ctx.cli.run(command)
  })
  // v0.5⑤ 版本/更新/安装（安装为固定模板，完成钩子失效 claudePathCache）。
  // S5 6.3/6.6：远程上下文（活跃连接）→ VM 内探测/更新/安装；本机模式不变。
  // v1.7.0：cid 显式参数（undefined=本机）——设置中心作用域化，弃 activeConnectionId 隐式路由
  ipcMain.handle(IpcChannels.VersionGet, async (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) {
      const version = await remoteClaudeVersion(ctx.connection, c).catch(() => '')
      return { version, path: `ssh:${c}` } // 远端无本机路径概念——path 标注来源连接
    }
    return getClaudeVersionInfo()
  })
  ipcMain.handle(IpcChannels.UpdateCheck, async (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) return checkClaudeUpdateRemote(ctx.connection, c)
    return checkClaudeUpdate()
  })
  ipcMain.handle(IpcChannels.InstallCli, async (_e, cid: unknown, method: 'native' | 'npm') => {
    const c = asCid(cid)
    if (c !== undefined) {
      // 6.6=B：npm 全局形态 sudo -S 复用连接密码（密码经 revealSecret 解出、只走
      // SFTP 临时文件+stdin 重定向，不进命令串/argv/日志——见 cli-runner 实现注）
      const record = connectionsStore.get(c)
      let password: string | undefined
      if (record !== undefined && record.authMethod !== 'key') {
        const secret = connectionsStore.revealSecret(record)
        password = secret.password
      }
      return installClaudeCliRemote(ctx.cli, ctx.connection, c, method, {
        password,
        language: mainLanguage
      })
    }
    return installClaudeCli(ctx.cli, method)
  })
  // v2.4.2 账号切换：一次性运行 codebuddy /login 或 /logout，输出回投 cli-output
  ipcMain.handle(IpcChannels.CodebuddyAccountCommand, async (_e, command: unknown) => {
    if (command !== '/login' && command !== '/logout') {
      throw new Error('invalid account command')
    }
    return runCodebuddyAccountCommand(ctx.cli, command)
  })
  // v2.4.2 安装 CodeBuddy CLI：复用 claude 的 SSH 通道（本机固定 npm 模板 / 远程 sudo -S）
  ipcMain.handle(IpcChannels.InstallCodebuddyCli, async (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) {
      const record = connectionsStore.get(c)
      let password: string | undefined
      if (record !== undefined && record.authMethod !== 'key') {
        const secret = connectionsStore.revealSecret(record)
        password = secret.password
      }
      return installCodebuddyCliRemote(ctx.cli, ctx.connection, c, {
        password,
        language: mainLanguage
      })
    }
    return installCodebuddyCliLocal(ctx.cli)
  })
  // v0.5④N webhook 通知
  // v0.9 应用设置
  ipcMain.handle(IpcChannels.FontsInstalled, () => ctx.fontScanner.getInstalledMonoFonts())
  // v1.1.0 应用自更新（检测/下载/退出替换；进度走 EVENT AppUpdateProgress 广播）
  // v1.2.1：启动自动检查+下载+等任务结束自动升级；手动检查 force=true 重新拉清单
  ipcMain.handle(IpcChannels.AppUpdateCheck, (_e, force?: unknown) =>
    ctx.appUpdate.checkAppUpdate(force === true)
  )
  ipcMain.handle(IpcChannels.AppUpdateDownload, async () => {
    const r = await ctx.appUpdate.download()
    // v1.2.1：手动下载成功后同样续接自动安装守卫（开关关闭时不接管）
    if (r.ok) ctx.appUpdate.continueAfterManualDownload()
    return r
  })
  ipcMain.handle(IpcChannels.AppUpdateInstall, () => ctx.appUpdate.install())
  // v1.1.0 claude CLI 更新说明（官方 CHANGELOG 区间；参数非法只报错不抛）
  ipcMain.handle(IpcChannels.ClaudeChangelogGet, (_e, current: unknown, latest: unknown) => {
    const cur = typeof current === 'string' ? current : ''
    const lat = typeof latest === 'string' ? latest : ''
    if (cur === '' || lat === '') return { notes: [], error: '参数缺失' }
    return fetchClaudeChangelog(cur, lat)
  })
  // v2.4.1 内置使用帮助：随版本打包到 resources/help；开发环境回退仓库 docs/。
  ipcMain.handle(IpcChannels.HelpGet, () => {
    const candidates = app.isPackaged
      ? [join(process.resourcesPath, 'help', '使用帮助.md')]
      : [join(app.getAppPath(), 'docs', '使用帮助.md')]
    for (const file of candidates) {
      try {
        return { text: readFileSync(file, 'utf8') }
      } catch {
        /* 尝试下一个候选路径 */
      }
    }
    return { text: '', error: '帮助文件未找到' }
  })
  // v2.0.1：本机路径用系统程序打开（文件管理器定位目录——传输条保存目录「打开」）；
  // 仅接受已存在的绝对路径（existsSync 守门，避免任意 openPath 探测）
  ipcMain.handle(IpcChannels.ShellOpenPath, async (_e, target: unknown) => {
    if (typeof target !== 'string' || target === '') return { ok: false, error: 'empty path' }
    if (!existsSync(target)) return { ok: false, error: 'path not found' }
    const err = await shell.openPath(target)
    return err === '' ? { ok: true } : { ok: false, error: err }
  })

  // v1.0.8 外部链接：白名单校验后交系统浏览器；拒绝（含 openExternal 失败）只返回 false 不抛错
  ipcMain.handle(IpcChannels.ShellOpenExternal, async (_e, url: string) => {
    if (!isSafeExternalUrl(url)) return false
    try {
      await shell.openExternal(url)
      return true
    } catch {
      return false
    }
  })
  ipcMain.handle(IpcChannels.SettingsGet, () => ctx.appSettings.get())
  ipcMain.handle(IpcChannels.SettingsSet, (_e, patch: Partial<AppSettings>) => ctx.appSettings.set(patch))
  // v0.5④N webhook 通知（v1.7.0 作用域化：cid 显式参数——undefined=本机
  // userData/notify.json；有值=VM ~/.cwb/notify.json 经 SSH read-modify-write，
  // 与本地同校验同容错；写穿失效远程缓存——触发分流见 routeNotifyActivity）
  ipcMain.handle(IpcChannels.NotifyGet, async (_e, cid: unknown) => {
    const c = asCid(cid)
    return c !== undefined ? readRemoteNotify(ctx.connection, c) : ctx.notify.getConfig()
  })
  ipcMain.handle(
    IpcChannels.NotifySet,
    async (_e, cid: unknown, url: unknown, enabled: unknown) => {
      const u = typeof url === 'string' ? url : ''
      const c = asCid(cid)
      if (c !== undefined) {
        const cfg = await writeRemoteNotify(ctx.connection, c, u, enabled === true, mainLanguage())
        remoteNotifyCache.delete(c)
        return cfg
      }
      return ctx.notify.setWebhook(u, enabled === true)
    }
  )
  // v2.0.1 通知留痕：拉取 + 事件订阅桥（"没收到推送"可自诊——最近 8 次 sent/failed/skipped）
  ipcMain.handle(IpcChannels.NotifyTrailGet, () => ({
    trail: ctx.notify.listTrail(),
    localEnabled: ctx.notify.getConfig().enabled
  }))
  ctx.notify.onNotifyTrail((e) => broadcastEvent(IpcChannels.NotifyTrailEvent, e))

  ipcMain.handle(IpcChannels.NotifyTest, async (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) {
      const cfg = await readRemoteNotify(ctx.connection, c)
      return ctx.notify.sendTestWith(cfg)
    }
    return ctx.notify.sendTest()
  })
  // v2.2.0 设置页聚合读 + 事件开关/手机答复写（cid 作用域：本地 userData / VM ~/.cwb）
  ipcMain.handle(IpcChannels.NotifySettingsGet, async (_e, cid: unknown) => {
    const c = asCid(cid)
    if (c !== undefined) return readRemoteNotifySettings(ctx.connection, c)
    return {
      config: ctx.notify.getConfig(),
      events: ctx.notify.getEvents(),
      answer: ctx.notify.getAnswer()
    }
  })
  ipcMain.handle(IpcChannels.NotifyEventsSet, async (_e, cid: unknown, patch: unknown) => {
    const p = (typeof patch === 'object' && patch !== null ? patch : {}) as Partial<NotifyEventFlags>
    const c = asCid(cid)
    if (c !== undefined) {
      const next = await writeRemoteNotifyEvents(ctx.connection, c, p)
      remoteNotifyCache.delete(c) // 写穿失效（VM 侧配置变更即时生效）
      return next
    }
    return ctx.notify.setEvents(p)
  })
  ipcMain.handle(IpcChannels.AnswerConfigSet, async (_e, cid: unknown, patch: unknown) => {
    const p = (typeof patch === 'object' && patch !== null ? patch : {}) as Partial<AnswerConfig>
    const c = asCid(cid)
    if (c !== undefined) return writeRemoteNotifyAnswer(ctx.connection, c, p)
    return ctx.notify.setAnswer(p)
  })
  // 桌面中止挂起（「回电脑处理」）：本地挂起立即释放，server 侧 hook 同步释放
  ipcMain.handle(
    IpcChannels.AnswerCancel,
    (_e, cid: unknown, pendingId: unknown, taskId: unknown) => {
      ctx.answer.cancel(
        asCid(cid),
        typeof pendingId === 'string' && pendingId !== '' ? pendingId : undefined,
        typeof taskId === 'string' && taskId !== '' ? taskId : undefined
      )
    }
  )
  // v1.4 模型服务 provider：档案 CRUD + 默认切换（入参校验拒绝即 invoke reject，renderer 展示错误）
  // v1.7.0（用户指令：本地/远程配置隔离）：模型服务的存储/读取/修改源由 renderer
  // 传显式 connectionId 指定（undefined=本机）——设置中心作用域化后不再依赖
  // activeConnectionId 隐式路由（"不知道在编辑哪侧"的结构性根源）。
  const asCid = (v: unknown): string | undefined =>
    typeof v === 'string' && v !== '' ? v : undefined
  ipcMain.handle(IpcChannels.ProvidersList, async (_e, cid: unknown) => {
    const c = asCid(cid)
    return c !== undefined ? readRemoteProviders(ctx.connection, c) : ctx.providers.state()
  })
  ipcMain.handle(IpcChannels.ProvidersSave, async (_e, cid: unknown, raw: unknown) => {
    const input = validateProviderInput(mainLanguage(), raw)
    const c = asCid(cid)
    if (c !== undefined) return saveRemoteProvider(ctx.connection, c, input)
    return ctx.providers.save(input)
  })
  ipcMain.handle(IpcChannels.ProvidersRemove, async (_e, cid: unknown, id: unknown) => {
    if (typeof id !== 'string' || id === '') {
      throw new Error(translate(mainLanguage(), 'provider.errShape'))
    }
    const c = asCid(cid)
    if (c !== undefined) {
      await removeRemoteProvider(ctx.connection, c, id)
      return
    }
    if (!ctx.providers.remove(id)) {
      throw new Error(translate(mainLanguage(), 'provider.errNotFound', { id }))
    }
  })
  ipcMain.handle(IpcChannels.ProvidersSetDefault, async (_e, cid: unknown, id: unknown) => {
    if (typeof id !== 'string') {
      throw new Error(translate(mainLanguage(), 'provider.errShape'))
    }
    const c = asCid(cid)
    if (c !== undefined) {
      await setRemoteDefault(ctx.connection, c, id)
      return
    }
    if (!ctx.providers.setDefault(id)) {
      throw new Error(translate(mainLanguage(), 'provider.errNotFound', { id }))
    }
  })
  ipcMain.handle(IpcChannels.ProvidersProbeModels, async (_e, cid: unknown, id: unknown) => {
    if (typeof id !== 'string' || id === '') {
      throw new Error(translate(mainLanguage(), 'provider.errShape'))
    }
    const c = asCid(cid)
    if (c !== undefined) {
      // VM 侧探测（curl 经 exec）：消费端点的正是 VM 的 claude——VM 视角可达性为真相
      const state = await readRemoteProviders(ctx.connection, c)
      const provider = state.providers.find((p) => p.id === id)
      if (provider === undefined) {
        throw new Error(translate(mainLanguage(), 'provider.errNotFound', { id }))
      }
      return probeRemoteModels(ctx.connection, c, provider)
    }
    return ctx.probeProviderModels(id)
  })
  // v1.7.0 provider 跨作用域复制（用户指令：远程 provider 支持本地和远程共享）：
  // 读源注册表 → 剥 id（目标侧重分配防冲突）→ 写目标。source/target 的 kind：
  // 'local' | 'remote'（remote 时 id=connectionId）。

  // v2.2.5（用户需求）：新增 provider 的模型探测用**当前输入参数**（不先保存）——
  // 本地作用域经 createModelsProbe；远程作用域经 VM curl（probeRemoteModels，同对象入参）
  ipcMain.handle(IpcChannels.ProvidersProbeDraft, async (_e, draft: unknown, scopeCid: unknown) => {
    if (typeof draft !== 'object' || draft === null) {
      return { ok: false, error: translate(mainLanguage(), 'provider.errShape') }
    }
    const d = draft as Record<string, unknown>
    const baseUrl = typeof d['baseUrl'] === 'string' ? d['baseUrl'].trim() : ''
    const apiKey = typeof d['apiKey'] === 'string' ? d['apiKey'].trim() : ''
    if (baseUrl === '' || apiKey === '') {
      return { ok: false, error: translate(mainLanguage(), 'settings.providerProbeNeedParams') }
    }
    const format = d['format'] === 'openai' ? 'openai' : 'anthropic'
    const apiKeyType = d['apiKeyType'] === 'api_key' ? 'api_key' : 'auth_token'
    const proxyUrl = typeof d['proxyUrl'] === 'string' ? d['proxyUrl'].trim() : ''
    const temp: ProviderConfig = {
      id: '__draft__',
      name: 'draft',
      format,
      baseUrl,
      apiKey,
      apiKeyType,
      models: [],
      ...(proxyUrl !== '' ? { proxyUrl } : {})
    }
    if (typeof scopeCid === 'string' && scopeCid !== '') {
      return probeRemoteModels(ctx.connection, scopeCid, temp)
    }
    return ctx.probeProviderModelsDraft(temp)
  })
  ipcMain.handle(
    IpcChannels.ProvidersCopy,
    async (
      _e,
      source: unknown,
      target: unknown,
      providerId: unknown
    ): Promise<ProviderConfig> => {
      const parseScope = (v: unknown): { kind: 'local' | 'remote'; id?: string } | null => {
        if (typeof v !== 'object' || v === null) return null
        const o = v as Record<string, unknown>
        if (o['kind'] === 'local') return { kind: 'local' }
        if (o['kind'] === 'remote' && typeof o['id'] === 'string' && o['id'] !== '')
          return { kind: 'remote', id: o['id'] }
        return null
      }
      const src = parseScope(source)
      const dst = parseScope(target)
      if (src === null || dst === null || typeof providerId !== 'string' || providerId === '') {
        throw new Error(translate(mainLanguage(), 'provider.errShape'))
      }
      if (src.kind === dst.kind && src.id === dst.id) {
        throw new Error(translate(mainLanguage(), 'provider.copySameScope'))
      }
      const readState = async (): Promise<ProviderRegistryState> =>
        src.kind === 'local'
          ? ctx.providers.state()
          : await readRemoteProviders(ctx.connection, src.id!)
      const state = await readState()
      const origin = state.providers.find((p) => p.id === providerId)
      if (origin === undefined) {
        throw new Error(translate(mainLanguage(), 'provider.errNotFound', { id: providerId }))
      }
      const stripped: ProviderConfig = { ...origin, id: '' }
      return dst.kind === 'local'
        ? ctx.providers.save(stripped)
        : await saveRemoteProvider(ctx.connection, dst.id!, stripped)
    }
  )
  ipcMain.handle(
    IpcChannels.TasksSetProvider,
    (_e, taskId: string, opts: { providerId?: string; model?: string; modelMode?: 'auto' | '' }) =>
      ctx.setTaskProvider(taskId, opts)
  )
  // v1.4 本地代理：状态/启动/停止（start 失败即 reject——端口全占等，UI 显示错误）
  ipcMain.handle(IpcChannels.ProxyStatus, () => ctx.localProxy.status())
  ipcMain.handle(IpcChannels.ProxyStart, () => ctx.localProxy.start())
  ipcMain.handle(IpcChannels.ProxyStop, () => ctx.localProxy.stop())
  // ── SSH 远程模式（S2 连接层已实现；S4/S7 通道仍为桩，见各自注释）────────
  // S2：连接档案 CRUD（connections-store：userData/connections.json 原子写 +
  // safeStorage 密文，明文 password 仅在 main 侧出现一次即加密丢弃）。
  // CRUD/Test 不经 ctx.connection（桩注入下也可用）；Connect/Disconnect/SftpBrowse
  // 委托 ctx.connection（RealConnectionManager——懒连接/TOFU/自检/重连状态机）。
  ipcMain.handle(IpcChannels.ConnectionsList, () => connectionsStore.list())
  ipcMain.handle(IpcChannels.ConnectionsSave, (_e, raw: unknown) => {
    const parsed = parseConnectionInput(mainLanguage(), raw)
    return connectionsStore.save(parsed.record, parsed.plainPassword)
  })
  ipcMain.handle(IpcChannels.ConnectionsDelete, (_e, id: unknown) => {
    if (typeof id !== 'string' || id === '') {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    if (!connectionsStore.remove(id)) {
      throw new Error(connectionMessage(mainLanguage(), 'notFound'))
    }
  })
  // 只读测试（一次性连接 + 自检清单，分级错误文案；TOFU 未确认 → kind=hostKeyConfirm + 指纹）
  ipcMain.handle(IpcChannels.ConnectionsTest, async (_e, id: unknown) => {
    if (typeof id !== 'string' || id === '') {
      return { ok: false, error: connectionMessage(mainLanguage(), 'shape') }
    }
    const record = connectionsStore.get(id)
    if (record === undefined) return { ok: false, error: connectionMessage(mainLanguage(), 'notFound') }
    return testConnectionRecord(record, { store: connectionsStore, language: mainLanguage })
  })
  // 用户显式连接控制（手动重试=重连循环中再次 connect 即清退避立即重连）。
  // S4：SSH 连接成功后做 cwb-server 健康检查（WS+真实协议 ping，O6 语义）——
  // SSH 通而 server 不可达 → [cwb:need-server-install] token 错误上抛（S6
  // connectFlow 的 NEED_INSTALL_RE 命中 → 安装弹窗；S7 装完重连即通）。
  // SSH 层失败（VM 未启/认证错）仍是 S2 分级错误——不误触安装弹窗。
  ipcMain.handle(IpcChannels.ConnectionsConnect, async (_e, id: unknown) => {
    if (typeof id !== 'string' || id === '') {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    try {
      await ctx.connection.connect(id)
    } catch (err) {
      // TOFU 首连（hostKeyConfirm）：需 UI 确认指纹后锁定重连。IPC 错误只保
      // message（自定义字段不穿越序列化），故照 needInstall token 先例在
      // message 前缀 [cwb:host-key-confirm] 供 renderer connectFlow 分流弹窗；
      // 指纹已在 ConnectionError.message 的（SHA256:xxx）括号段内。
      if (err instanceof ConnectionError && err.kind === 'hostKeyConfirm') {
        throw new Error(`[cwb:host-key-confirm] ${err.message}`)
      }
      throw err
    }
    // v2.2.4（用户实测 2026-11-23）：纯 SSH 连接（kind='ssh'）跳过 server 健康检查——
    // 纯 SSH=裸 shell+SFTP 面板，不依赖 cwb-server；此前无分流，连未装 server 的机器
    // 必弹安装确认窗（S4 早于 v2.1.0 纯 SSH 落地，互不知晓）
    if (connectionsStore.get(id)?.kind === 'ssh') return
    // S4 健康检查（SSH 已通前提下）：不可达 → needInstall token 错误（见上方注释）
    await ctx.remotePty.ensureConnected(id)
    // v2.2.0：连接就绪立即播报桌面在场（server 据此判定手机可否代答）
    ctx.answer.announcePresence()
  })
  ipcMain.handle(IpcChannels.ConnectionsDisconnect, (_e, id: unknown) => {
    if (typeof id !== 'string' || id === '') {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    return ctx.connection.disconnect(id)
  })
  // S2：SFTP 目录浏览（3.1=C 注册对话框；payload {connectionId, path?}；缺省=远端 home）
  ipcMain.handle(IpcChannels.SftpBrowse, (_e, connectionId: unknown, path?: unknown) => {
    if (typeof connectionId !== 'string' || connectionId === '') {
      return Promise.resolve({ ok: false, error: connectionMessage(mainLanguage(), 'shape') })
    }
    return browseRemoteDir(
      ctx.connection,
      connectionId,
      typeof path === 'string' && path !== '' ? path : undefined
    )
  })
  // S7：首连推送/升级 cwb-server（6.7=A；确认弹窗 UI=S6，本通道为 main 侧 promise 接口）。
  // mode='install'=用户已在弹窗确认 → 推送/升级全流程；进度经 broadcastRemoteServerLog
  // → S6 安装弹窗日志区（onRemoteServerLog）；返回对齐 preload 声明 {ok,error?}
  ipcMain.handle(IpcChannels.ServerInstall, async (_e, connectionId: unknown) => {
    if (typeof connectionId !== 'string' || connectionId === '') {
      return { ok: false, error: connectionMessage(mainLanguage(), 'shape') }
    }
    try {
      const r = await ensureServer(ctx.connection, connectionId, {
        mode: 'install',
        onProgress: (p) =>
          broadcastRemoteServerLog({
            connectionId,
            level: p.stage === 'error' ? 'error' : p.stage === 'health' ? 'warn' : 'info',
            message: p.message
          })
      })
      return r.ok ? { ok: true } : { ok: false, error: r.message }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  // S4：远程代理三通道（6.4=c；经 server 协议 proxy.* 帧转发——hub.proxyRequest
  // 先建立 server-client 再透传帧；payload 形状=server 侧终态。不可达时错误带
  // [cwb:need-server-install]（ensureConnected 同源判定），renderer 设置页展示）
  const requireConnectionId = (v: unknown): string => {
    if (typeof v !== 'string' || v === '') {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    return v
  }
  ipcMain.handle(IpcChannels.RemoteProxyStatus, (_e, connectionId: unknown) =>
    ctx.remotePty.proxyRequest<RemoteProxyStatus>(
      requireConnectionId(connectionId),
      { type: 'proxy.status' }
    )
  )
  // v1.6.1：VM 侧代理启停（server 帧 proxy.start/stop——S6 面板期只接了 status/config，
  // 启停缺口补齐后远程代理才真正可从客户端启用）
  ipcMain.handle(IpcChannels.RemoteProxyStart, (_e, connectionId: unknown) =>
    ctx.remotePty.proxyRequest<RemoteProxyStatus>(
      requireConnectionId(connectionId),
      { type: 'proxy.start' }
    )
  )
  ipcMain.handle(IpcChannels.RemoteProxyStop, (_e, connectionId: unknown) =>
    ctx.remotePty.proxyRequest<RemoteProxyStatus>(
      requireConnectionId(connectionId),
      { type: 'proxy.stop' }
    )
  )
  ipcMain.handle(IpcChannels.RemoteProxyConfigGet, (_e, connectionId: unknown) =>
    ctx.remotePty.proxyRequest<RemoteProxyConfig>(
      requireConnectionId(connectionId),
      { type: 'proxy.config.get' }
    )
  )
  ipcMain.handle(IpcChannels.RemoteProxyConfigSet, (_e, connectionId: unknown, patch: unknown) => {
    const id = requireConnectionId(connectionId)
    // 白名单字段过滤（契约只有 proxyUrl；server 侧 ConfigStore 二次过滤兜底）
    if (typeof patch !== 'object' || patch === null) {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    const raw = patch as Record<string, unknown>
    if (raw['proxyUrl'] !== undefined && typeof raw['proxyUrl'] !== 'string') {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    if (typeof raw['proxyUrl'] === 'string' && raw['proxyUrl'].length > 512) {
      throw new Error(connectionMessage(mainLanguage(), 'shape'))
    }
    const clean: Partial<RemoteProxyConfig> =
      typeof raw['proxyUrl'] === 'string' ? { proxyUrl: raw['proxyUrl'].trim() } : {}
    return ctx.remotePty.proxyRequest<RemoteProxyConfig>(id, {
      type: 'proxy.config.set',
      patch: clean
    })
  })
  // on（renderer send，无返回值）
  ipcMain.on(IpcChannels.PtyWrite, (_e, taskId: string, data: string) => {
    // v0.4.2 输入回显抑制：记录用户键入时刻（键入后 2s 内的 PTY 字节=TUI 重绘，不点亮 busy）
    activity.noteUserInput(taskId)
    // v2.4.0 草稿闸门：输入框有未提交内容时，治理器不得把 /compact 插进用户正在输入的文字里
    inputDraft.note(taskId, data)
    // v2.2.0 presence：桌面在场信号（节流广播，内容不落盘——只时间戳）
    ctx.answer.noteInput()
    pty.write(taskId, data)
    // v3.2 本地 Esc 中断检测：恰为单字符 \x1b（方向键 \x1b[A 等多字节序列因长度不等于 1 排除）；
    // 仅当前裁决 busy 时合成 idle——补官方 Stop hook 在 Esc 中断不触发的缺口
    if (data === '\x1b') activity.onEsc(taskId)
  })
  ipcMain.on(IpcChannels.PtyResize, (_e, taskId: string, cols: number, rows: number) => {
    pty.resize(taskId, cols, rows)
  })
  // v0.5⑥：renderer window.close() 重定向接收——走 win.close()（X 按钮同路径，触发 close 拦截）
  ipcMain.on(IpcChannels.WindowClose, () => {
    for (const w of BrowserWindow.getAllWindows()) w.close()
  })
  // v2.3.0 renderer 前台任务上报（桌面提醒抑制依据，确认单 1.21；S1a 产生 / S3a 消费）。
  // 只接受字符串或 null——畸形载荷一律按「无前台任务」处理（宁可多提醒，不可漏提醒）
  ipcMain.on(IpcChannels.ReportForeground, (_e, taskId: unknown) => {
    ctx.desktopNotify.setForeground(typeof taskId === 'string' && taskId !== '' ? taskId : null)
  })
  // S4 冒烟回执：renderer 收到 PTY 数据后回报，累积到 ctx.smokeReports（编排侧轮询断言）
  ipcMain.on(IpcChannels.SmokeReport, (_e, payload: string) => {
    smokeReports.push(payload)
  })
  // v0.5③ 终止 CLI 命令（弹窗关闭防孤儿）——preload 经 send 调用（照 ptyWrite 先例走 on）；
  // 契约把 CliKill 归入 HANDLE 全集，故同时注册 handle 兜底注册集完整性断言（kill 幂等，双路径无害）
  ipcMain.on(IpcChannels.CliKill, (_e, commandId: string) => {
    ctx.cli.kill(commandId)
  })
  ipcMain.handle(IpcChannels.CliKill, (_e, commandId: string) => {
    ctx.cli.kill(commandId)
  })
  return ctx
}

/** v2.0：文件名清理（跨平台保留可打印子集；连接名做目录名/建议名兜底） */
function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  return cleaned === '' ? '_' : cleaned
}

/** v2.0：同名自动重命名「name (1).ext」循环（与上传 rename 策略同形） */
function uniqueLocalPath(p: string): string {
  const { existsSync } = require('node:fs') as typeof import('node:fs')
  if (!existsSync(p)) return p
  const dot = p.lastIndexOf('.')
  const stem = dot > 0 ? p.slice(0, dot) : p
  const ext = dot > 0 ? p.slice(dot) : ''
  for (let i = 1; i < 1000; i++) {
    const cand = `${stem} (${i})${ext}`
    if (!existsSync(cand)) return cand
  }
  return `${stem} (${Date.now()})${ext}`
}
