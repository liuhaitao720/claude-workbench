import { contextBridge, ipcRenderer , webUtils } from 'electron'
import type {
  AppChangelogEntry,
  AppSettings,
  AppUpdateInfo,
  AppUpdateProgressEvent,
  AnswerConfig,
  AnswerPendingInfo,
  AnswerResolvedEvent,
  AnswerRuntimeState,
  ConnectionRecord,
  ConnectionStateChangedEvent,
  CWBApi,
  CliOutputEvent,
  DiffFileDetail,
  DiffListResult,
  HandoffSuggestEvent,
  LocalProxyStatus,
  NotifyConfig,
  NotifyEventFlags,
  NotifyFailedEvent,
  NotifyOpenEvent,
  NotifySettingsView,
  ProviderConfig,
  ProviderRegistryState,
  RemoteProxyConfig,
  RemoteProxyStatus,
  RemoteServerLogEvent,
  ReviewHintEvent,
  SftpBrowseResult,
  SshClosedEvent,
  TermLocalSession,
  TermLocalDataEvent,
  TermLocalExitEvent,
  TaskUsageSnapshot,
  ModelsDetectResult,
  DeliverablesResult,
  ResumeRiskResult,
  SshDataEvent,
  SkillInfo,
  SkillMarketEntry,
  SkillMarketplaceInfo,
  TaskActivityEvent,
  TaskAttentionEvent,
  ProjectRecord,
  PtyDataEvent,
  TaskRecord,
  TaskUpdateEvent,
  TransferItem,
  FilesBrowseResult
} from '../shared/types'
import { IpcChannels } from '../shared/ipc-channels'

/**
 * S1.5 契约桥接：CWBApi 17 法的完整 preload 映射（纯接线，无业务逻辑）。
 * 事件订阅必须显式返回 disposer——不得透传 ipcRenderer.on 的返回值
 * （其返回 ipcRenderer 自身，无法穿过 contextBridge）。
 */
const api: CWBApi = {
  // v1.3 运行平台（renderer 按平台分支：默认字体/安装命令/windowsPty/更新角标门禁）
  platform: process.platform,
  // projects
  listProjects: () => ipcRenderer.invoke(IpcChannels.ProjectsList) as Promise<ProjectRecord[]>,
  addProject: (dir: string, connectionId?: string) =>
    (ipcRenderer.invoke(IpcChannels.ProjectsAdd, dir, connectionId) as Promise<ProjectRecord>), // connectionId=S5 实装
  removeProject: (id) => ipcRenderer.invoke(IpcChannels.ProjectsRemove, id) as Promise<void>,
  renameProject: (id, name) =>
    ipcRenderer.invoke(IpcChannels.ProjectsRename, id, name) as Promise<ProjectRecord>,
  // tasks
  listTasks: (projectId) => ipcRenderer.invoke(IpcChannels.TasksList, projectId) as Promise<TaskRecord[]>,
  createTask: (projectId, name, opts) =>
    ipcRenderer.invoke(IpcChannels.TasksCreate, projectId, name, opts) as Promise<TaskRecord>,
  resumeTask: (taskId, cold) =>
    ipcRenderer.invoke(IpcChannels.TasksResume, taskId, cold) as Promise<TaskRecord>,
  stopTask: (taskId, opts) =>
    ipcRenderer.invoke(IpcChannels.TasksStop, taskId, opts) as Promise<void>,
  removeTask: (taskId, opts) =>
    ipcRenderer.invoke(IpcChannels.TasksRemove, taskId, opts) as Promise<void>,
  renameTask: (taskId, name) =>
    ipcRenderer.invoke(IpcChannels.TasksRename, taskId, name) as Promise<TaskRecord>,
  setTaskSkipPermissions: (taskId, on) =>
    ipcRenderer.invoke(IpcChannels.TasksSetSkipPermissions, taskId, on) as Promise<TaskRecord>,
  // pty（void 方法走 send）
  ptyWrite: (taskId, data) => {
    void ipcRenderer.send(IpcChannels.PtyWrite, taskId, data)
  },
  ptyResize: (taskId, cols, rows) => {
    void ipcRenderer.send(IpcChannels.PtyResize, taskId, cols, rows)
  },
  // v2.3.0 前台任务上报（SEND 面，无往返；null = 无前台任务）
  reportForeground: (taskId) => {
    void ipcRenderer.send(IpcChannels.ReportForeground, taskId)
  },
  // events
  onPtyData: (cb) => {
    const listener = (_e: unknown, ev: PtyDataEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.PtyData, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.PtyData, listener as never)
  },
  onTaskUpdate: (cb) => {
    const listener = (_e: unknown, ev: TaskUpdateEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.TaskUpdate, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.TaskUpdate, listener as never)
  },
  onTaskActivity: (cb) => {
    const listener = (_e: unknown, ev: TaskActivityEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.TaskActivity, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.TaskActivity, listener as never)
  },
  // v2.3.0 注意力与桌面提醒事件（disposer 模式同上）
  onTaskAttention: (cb) => {
    const listener = (_e: unknown, ev: TaskAttentionEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.TaskAttention, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.TaskAttention, listener as never)
  },
  onNotifyOpen: (cb) => {
    const listener = (_e: unknown, ev: NotifyOpenEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.NotifyOpen, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.NotifyOpen, listener as never)
  },
  onNotifyFailed: (cb) => {
    const listener = (_e: unknown, ev: NotifyFailedEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.NotifyFailed, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.NotifyFailed, listener as never)
  },
  // dialog
  pickDirectory: () => ipcRenderer.invoke(IpcChannels.DialogPickDirectory) as Promise<string | null>,
  // smoke
  // skills（v0.5③）
  listSkills: (cid?: string, agentId?: 'claude' | 'codebuddy') =>
    ipcRenderer.invoke(IpcChannels.SkillsList, cid, agentId) as Promise<SkillInfo[]>,
  importSkillFolder: (
    fromDir,
    target,
    cid?: string,
    agentId?: 'claude' | 'codebuddy',
    fromRemote?: boolean
  ) =>
    ipcRenderer.invoke(IpcChannels.SkillsImport, cid, fromDir, target, agentId, fromRemote) as Promise<SkillInfo>,
  removeSkill: (skill, cid?) =>
    ipcRenderer.invoke(IpcChannels.SkillsRemove, cid, skill) as Promise<void>,
  // cli 执行（v0.5③；M10 增可选 connectionId——缺省本机执行，既有调用零改动）
  runCliCommand: (command, connectionId) =>
    ipcRenderer.invoke(IpcChannels.CliRun, command, connectionId) as Promise<{ commandId: string }>,
  onCliOutput: (cb) => {
    const listener = (_e: unknown, ev: CliOutputEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.CliOutput, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.CliOutput, listener as never)
  },
  killCliCommand: (commandId) => {
    void ipcRenderer.send(IpcChannels.CliKill, commandId)
  },
  // claude 版本/更新/安装（v0.5⑤）
  getClaudeVersionInfo: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.VersionGet, cid) as Promise<{ version: string; path: string }>,
  checkClaudeUpdate: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.UpdateCheck, cid) as Promise<
      { current: string; latest: string; upToDate: boolean; degraded?: boolean }
    >,
  installClaudeCli: (method: 'native' | 'npm', cid?: string) =>
    ipcRenderer.invoke(IpcChannels.InstallCli, cid, method) as Promise<{ commandId: string }>,
  installCodebuddyCli: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.InstallCodebuddyCli, cid) as Promise<{ commandId: string }>,
  codebuddyAccountCommand: (command: '/login' | '/logout') =>
    ipcRenderer.invoke(IpcChannels.CodebuddyAccountCommand, command) as Promise<{ commandId: string }>,
  // 应用设置（v0.9）
  getAppSettings: () => ipcRenderer.invoke(IpcChannels.SettingsGet) as Promise<AppSettings>,
  getInstalledMonoFonts: () =>
    ipcRenderer.invoke(IpcChannels.FontsInstalled) as Promise<string[]>,
  // v1.0.8 外部链接（终端链接 → 系统浏览器，main 协议白名单）
  openExternal: (url) =>
    ipcRenderer.invoke(IpcChannels.ShellOpenExternal, url) as Promise<boolean>,
  // v2.4.1 内置使用帮助（随版本打包；无网络依赖）
  helpGet: () => ipcRenderer.invoke(IpcChannels.HelpGet) as Promise<{ text: string; error?: string }>,
  // v1.1.0 应用自更新
  checkAppUpdate: (force) =>
    ipcRenderer.invoke(IpcChannels.AppUpdateCheck, force === true) as Promise<AppUpdateInfo>,
  downloadAppUpdate: () =>
    ipcRenderer.invoke(IpcChannels.AppUpdateDownload) as Promise<{ ok: boolean; error?: string }>,
  installAppUpdate: () =>
    ipcRenderer.invoke(IpcChannels.AppUpdateInstall) as Promise<{ ok: boolean; error?: string }>,
  onAppUpdateProgress: (cb) => {
    const listener = (_e: unknown, ev: AppUpdateProgressEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.AppUpdateProgress, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.AppUpdateProgress, listener as never)
  },
  // v1.1.0 claude CLI 更新说明（检查更新结果 → 官方 CHANGELOG 区间）
  getClaudeChangelog: (current, latest) =>
    ipcRenderer.invoke(IpcChannels.ClaudeChangelogGet, current, latest) as Promise<{
      notes: AppChangelogEntry[]
      error?: string
    }>,
  importTasksFromSessions: (projectId) =>
    ipcRenderer.invoke(IpcChannels.TasksImportFromSessions, projectId) as Promise<TaskRecord[]>,
  // v1.2.0 skill 市场（搜索本机 marketplace 目录；安装/刷新走 CLI 受控执行面）
  searchSkillMarket: (query, marketplace, limit, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.SkillSearch, cid, query, marketplace, limit) as Promise<
      SkillMarketEntry[]
    >,
  listSkillMarketplaces: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.SkillMarketplaces, cid) as Promise<SkillMarketplaceInfo[]>,
  installMarketSkill: (installId, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.SkillMarketInstall, cid, installId) as Promise<{
      ok: boolean
      commandId?: string
      error?: string
    }>,
  refreshSkillMarket: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.SkillMarketRefresh, cid) as Promise<{
      ok: boolean
      commandId?: string
      error?: string
    }>,
  // v1.2.1 插件 skill 启用/停用（claude plugin enable|disable <id> -s user）
  setSkillPluginEnabled: (pluginId, enabled, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.SkillPluginSetEnabled, cid, pluginId, enabled) as Promise<{
      ok: boolean
      commandId?: string
      error?: string
    }>,
  setAppSettings: (patch) =>
    ipcRenderer.invoke(IpcChannels.SettingsSet, patch) as Promise<AppSettings>,
  // webhook 通知（v0.5④N）
  getNotifyConfig: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.NotifyGet, cid) as Promise<NotifyConfig>,
  setNotifyWebhook: (url: string, enabled: boolean, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.NotifySet, cid, url, enabled) as Promise<NotifyConfig>,
  getNotifyTrail: () =>
    ipcRenderer.invoke(IpcChannels.NotifyTrailGet) as Promise<{
      trail: Array<{ at: string; taskId: string; status: string; detail?: string }>
      localEnabled: boolean
    }>,
  onNotifyTrail: (cb: (e: { at: string; taskId: string; status: string; detail?: string }) => void) => {
    const listener = (_e: unknown, ev: { at: string; taskId: string; status: string; detail?: string }): void => cb(ev)
    ipcRenderer.on(IpcChannels.NotifyTrailEvent, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.NotifyTrailEvent, listener as never)
  },
  sendTestNotify: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.NotifyTest, cid) as Promise<{ ok: boolean; error?: string }>,
  // v2.2.0 推送事件开关 + 手机答复
  getNotifySettings: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.NotifySettingsGet, cid) as Promise<NotifySettingsView>,
  setNotifyEvents: (patch, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.NotifyEventsSet, cid, patch) as Promise<NotifyEventFlags>,
  setAnswerConfig: (patch, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.AnswerConfigSet, cid, patch) as Promise<AnswerConfig>,
  cancelAnswer: (pendingId?: string, taskId?: string, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.AnswerCancel, cid, pendingId, taskId) as Promise<void>,
  onAnswerPending: (cb: (e: AnswerPendingInfo) => void) => {
    const listener = (_e: unknown, ev: AnswerPendingInfo): void => cb(ev)
    ipcRenderer.on(IpcChannels.AnswerPending, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.AnswerPending, listener as never)
  },
  onAnswerResolved: (cb: (e: AnswerResolvedEvent) => void) => {
    const listener = (_e: unknown, ev: AnswerResolvedEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.AnswerResolved, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.AnswerResolved, listener as never)
  },
  onAnswerState: (cb: (e: AnswerRuntimeState) => void) => {
    const listener = (_e: unknown, ev: AnswerRuntimeState): void => cb(ev)
    ipcRenderer.on(IpcChannels.AnswerState, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.AnswerState, listener as never)
  },
  // v1.4 模型服务 provider（参考 cc-switch：档案 CRUD + 默认切换；仅配置注入）
  listProviders: (cid?: string) =>
    ipcRenderer.invoke(IpcChannels.ProvidersList, cid) as Promise<ProviderRegistryState>,
  saveProvider: (provider, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.ProvidersSave, cid, provider) as Promise<ProviderConfig>,
  removeProvider: (id, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.ProvidersRemove, cid, id) as Promise<void>,
  setDefaultProvider: (id, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.ProvidersSetDefault, cid, id) as Promise<void>,
  probeProviderModels: (id, cid?: string) =>
    ipcRenderer.invoke(IpcChannels.ProvidersProbeModels, cid, id) as Promise<{
      ok: boolean
      models?: string[]
      error?: string
    }>,
  copyProvider: (source, target, providerId) =>
    ipcRenderer.invoke(IpcChannels.ProvidersCopy, source, target, providerId) as Promise<ProviderConfig>,
  // ── v2.0 远程文件管理 ──────────────────────────────────────────────
  listRemoteFiles: (cid, path?) =>
    ipcRenderer.invoke(IpcChannels.FilesList, cid, path) as Promise<FilesBrowseResult>,
  mkdirRemote: (cid, path) => ipcRenderer.invoke(IpcChannels.FilesMkdir, cid, path) as Promise<void>,
  renameRemote: (cid, from, to) =>
    ipcRenderer.invoke(IpcChannels.FilesRename, cid, from, to) as Promise<void>,
  deleteRemote: (cid, path, isDir) =>
    ipcRenderer.invoke(IpcChannels.FilesDelete, cid, path, isDir) as Promise<void>,
  compressRemote: (cid, dir, name, entries) =>
    ipcRenderer.invoke(IpcChannels.FilesCompress, cid, dir, name, entries) as Promise<void>,
  // v2.2.5 Git 管理
  gitStatus: (projectId) => ipcRenderer.invoke(IpcChannels.GitStatus, projectId),
  gitLog: (projectId, limit, branch) => ipcRenderer.invoke(IpcChannels.GitLog, projectId, limit, branch),
  gitCommitDetail: (projectId, hash) => ipcRenderer.invoke(IpcChannels.GitCommitDetail, projectId, hash),
  gitCommitFileDiff: (projectId, hash, path) =>
    ipcRenderer.invoke(IpcChannels.GitCommitFileDiff, projectId, hash, path),
  gitAction: (projectId, action) => ipcRenderer.invoke(IpcChannels.GitAction, projectId, action),
  /**
   * v2.2.6（用户实测右键+Ctrl+V 粘贴双双失效）：剪贴板经 main 进程 Electron
   * clipboard（IPC）——renderer 的 navigator.clipboard 受权限/瞬时手势/焦点约束
   * 会静默 reject；沙箱 preload 的 API 白名单又没有 clipboard 模块（首版桥接
   * 直接 import 导致调用即抛、粘贴全灭）。main 进程 clipboard 无任何约束。
   */
  clipboardReadText: () => ipcRenderer.invoke(IpcChannels.ClipboardRead) as Promise<string>,
  clipboardWriteText: (text) => ipcRenderer.invoke(IpcChannels.ClipboardWrite, text) as Promise<void>,
  probeProviderModelsDraft: (draft, scopeCid) =>
    ipcRenderer.invoke(IpcChannels.ProvidersProbeDraft, draft, scopeCid),
  /** v2.0.1 小文本双击本机打开（<10MB 白名单扩展；main 下载临时目录+系统打开） */
  readRemoteTextFile: (cid, remotePath) =>
    ipcRenderer.invoke(IpcChannels.FilesReadText, cid, remotePath),
  writeRemoteTextFile: (cid, remotePath, content, baseMtimeMs) =>
    ipcRenderer.invoke(IpcChannels.FilesWriteText, cid, remotePath, content, baseMtimeMs),
  clearFinishedTransfers: () => ipcRenderer.invoke(IpcChannels.TransfersClearFinished) as Promise<void>,
  getTransfersSaveDir: (cid) => ipcRenderer.invoke(IpcChannels.TransfersSaveDir, cid) as Promise<string>,
  pickLocalForUpload: (files, dirs) =>
    ipcRenderer.invoke(IpcChannels.FilesPickUpload, files, dirs) as Promise<string[] | null>,
  uploadRemoteFiles: (cid, localPaths, remoteDir, policy) =>
    ipcRenderer.invoke(IpcChannels.FilesUpload, cid, localPaths, remoteDir, policy) as Promise<{
      items: TransferItem[]
      conflicts: Array<{ remotePath: string; renameTo?: string }>
    }>,
  downloadRemoteFile: (cid, remotePath, suggestedName?) =>
    ipcRenderer.invoke(IpcChannels.FilesDownload, cid, remotePath, suggestedName) as Promise<TransferItem | null>,
  listTransfers: () => ipcRenderer.invoke(IpcChannels.TransfersList) as Promise<TransferItem[]>,
  cancelTransfer: (id) => ipcRenderer.invoke(IpcChannels.TransferCancel, id) as Promise<void>,
  retryTransfer: (id) => ipcRenderer.invoke(IpcChannels.TransferRetry, id) as Promise<void>,
  onTransfersProgress: (cb) => {
    const listener = (_e: unknown, items: TransferItem[]): void => cb(items)
    ipcRenderer.on(IpcChannels.TransfersProgress, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.TransfersProgress, listener as never)
  },
  setTaskProvider: (taskId, opts) =>
    ipcRenderer.invoke(IpcChannels.TasksSetProvider, taskId, opts) as Promise<TaskRecord>,
  // v1.4 本地代理（纯隧道）
  getProxyStatus: () =>
    ipcRenderer.invoke(IpcChannels.ProxyStatus) as Promise<LocalProxyStatus>,
  startProxy: () => ipcRenderer.invoke(IpcChannels.ProxyStart) as Promise<LocalProxyStatus>,
  stopProxy: () => ipcRenderer.invoke(IpcChannels.ProxyStop) as Promise<LocalProxyStatus>,
  // SSH 远程连接（S1 契约桥接；handler 归属见 ipc-channels.ts 注释——S2/S4/S7）
  listConnections: () =>
    ipcRenderer.invoke(IpcChannels.ConnectionsList) as Promise<ConnectionRecord[]>,
  saveConnection: (connection) =>
    ipcRenderer.invoke(IpcChannels.ConnectionsSave, connection) as Promise<ConnectionRecord>,
  removeConnection: (id) =>
    ipcRenderer.invoke(IpcChannels.ConnectionsDelete, id) as Promise<void>,
  testConnection: (id) =>
    ipcRenderer.invoke(IpcChannels.ConnectionsTest, id) as Promise<{ ok: boolean; error?: string }>,
  connectConnection: (id) =>
    ipcRenderer.invoke(IpcChannels.ConnectionsConnect, id) as Promise<void>,
  disconnectConnection: (id) =>
    ipcRenderer.invoke(IpcChannels.ConnectionsDisconnect, id) as Promise<void>,
  browseRemoteDir: (connectionId, path) =>
    ipcRenderer.invoke(IpcChannels.SftpBrowse, connectionId, path) as Promise<SftpBrowseResult>,
  installRemoteServer: (connectionId) =>
    ipcRenderer.invoke(IpcChannels.ServerInstall, connectionId) as Promise<{
      ok: boolean
      error?: string
    }>,
  onConnectionState: (cb) => {
    const listener = (_e: unknown, ev: ConnectionStateChangedEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.ConnectionStateChanged, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.ConnectionStateChanged, listener as never)
  },
  onRemoteServerLog: (cb) => {
    const listener = (_e: unknown, ev: RemoteServerLogEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.RemoteServerLog, listener as never)
    return () => ipcRenderer.removeListener(IpcChannels.RemoteServerLog, listener as never)
  },
  getRemoteProxyStatus: (connectionId) =>
    ipcRenderer.invoke(IpcChannels.RemoteProxyStatus, connectionId) as Promise<RemoteProxyStatus>,
  setRemoteProxyConfig: (connectionId, patch) =>
    ipcRenderer.invoke(
      IpcChannels.RemoteProxyConfigSet,
      connectionId,
      patch
    ) as Promise<RemoteProxyConfig>,
  startRemoteProxy: (connectionId) =>
    ipcRenderer.invoke(IpcChannels.RemoteProxyStart, connectionId) as Promise<RemoteProxyStatus>,
  stopRemoteProxy: (connectionId) =>
    ipcRenderer.invoke(IpcChannels.RemoteProxyStop, connectionId) as Promise<RemoteProxyStatus>,
  /** v2.0 拖拽文件 → 本机绝对路径（Electron 44 File.path 已废——webUtils 官方口） */
  openLocalPath: (target) =>
    ipcRenderer.invoke(IpcChannels.ShellOpenPath, target) as Promise<{ ok: boolean; error?: string }>,
  getPathForFile: (file: File): string | undefined =>
    webUtils?.getPathForFile?.(file) ?? (file as File & { path?: string }).path,
  // v2.0.2 git diff 审查
  listDiff: (projectId, cwd) =>
    ipcRenderer.invoke(IpcChannels.DiffList, projectId, cwd) as Promise<DiffListResult>,
  diffFile: (projectId, cwd, path, status) =>
    ipcRenderer.invoke(
      IpcChannels.DiffFile,
      projectId,
      cwd,
      path,
      status
    ) as Promise<DiffFileDetail>,
  onReviewHint: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, hint: ReviewHintEvent): void => cb(hint)
    ipcRenderer.on(IpcChannels.ReviewHint, listener)
    return () => ipcRenderer.removeListener(IpcChannels.ReviewHint, listener)
  },
  // T1 上下文交接
  onHandoffSuggest: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, e: HandoffSuggestEvent): void => cb(e)
    ipcRenderer.on(IpcChannels.HandoffSuggest, listener)
    return () => ipcRenderer.removeListener(IpcChannels.HandoffSuggest, listener)
  },
  handoffCreate: (taskId) =>
    ipcRenderer.invoke(IpcChannels.HandoffCreate, taskId) as Promise<TaskRecord>,
  handoffSnooze: (taskId) =>
    ipcRenderer.invoke(IpcChannels.HandoffSnooze, taskId) as Promise<void>,
  handoffCompactNow: (taskId) =>
    ipcRenderer.invoke(IpcChannels.HandoffCompactNow, taskId) as Promise<void>,
  // v2.1.0 SSH 纯终端
  openSshShell: (connectionId, wantSid) =>
    ipcRenderer.invoke(IpcChannels.SshShellOpen, connectionId, wantSid) as Promise<{
      ok: boolean
      error?: string
      sid?: string
    }>,
  writeSshShell: (connectionId, data) => {
    void ipcRenderer.send(IpcChannels.SshShellWrite, connectionId, data)
  },
  resizeSshShell: (connectionId, cols, rows) => {
    void ipcRenderer.send(IpcChannels.SshShellResize, connectionId, cols, rows)
  },
  closeSshShell: (connectionId) =>
    ipcRenderer.invoke(IpcChannels.SshShellClose, connectionId) as Promise<void>,
  onSshData: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, ev: SshDataEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.SshData, listener)
    return () => ipcRenderer.removeListener(IpcChannels.SshData, listener)
  },
  onSshClosed: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, ev: SshClosedEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.SshClosed, listener)
    return () => ipcRenderer.removeListener(IpcChannels.SshClosed, listener)
  },
  // ── 第 2 步 W1 本机终端（term-local 命名空间；确认单 2.1/2.2/2.6）─────────
  termLocalOpen: (cwd) => ipcRenderer.invoke(IpcChannels.TermLocalOpen, cwd) as Promise<TermLocalSession>,
  termLocalWrite: (id, data) => {
    void ipcRenderer.send(IpcChannels.TermLocalWrite, id, data)
  },
  termLocalResize: (id, cols, rows) => {
    void ipcRenderer.send(IpcChannels.TermLocalResize, id, cols, rows)
  },
  termLocalClose: (id) => ipcRenderer.invoke(IpcChannels.TermLocalClose, id) as Promise<void>,
  termLocalList: () => ipcRenderer.invoke(IpcChannels.TermLocalList) as Promise<TermLocalSession[]>,
  onTermLocalData: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, ev: TermLocalDataEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.TermLocalData, listener)
    return () => ipcRenderer.removeListener(IpcChannels.TermLocalData, listener)
  },
  onTermLocalExit: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, ev: TermLocalExitEvent): void => cb(ev)
    ipcRenderer.on(IpcChannels.TermLocalExit, listener)
    return () => ipcRenderer.removeListener(IpcChannels.TermLocalExit, listener)
  },
  // ── 第 2 步 W4 上下文占用（确认单 4.2）─────────────────────────────
  taskUsageGet: (cwd, sessionId, agentId, taskId) =>
    ipcRenderer.invoke(IpcChannels.TaskUsageGet, cwd, sessionId, agentId, taskId) as Promise<TaskUsageSnapshot>,
  remoteTaskUsageGet: (connectionId, cwd, sessionId, agentId, taskId) =>
    ipcRenderer.invoke(
      IpcChannels.RemoteTaskUsageGet,
      connectionId,
      cwd,
      sessionId,
      agentId,
      taskId
    ) as Promise<TaskUsageSnapshot>,
  modelsDetectGet: (taskId) =>
    ipcRenderer.invoke(IpcChannels.ModelsDetectGet, taskId) as Promise<ModelsDetectResult>,
  deliverablesGet: (taskId) =>
    ipcRenderer.invoke(IpcChannels.DeliverablesGet, taskId) as Promise<DeliverablesResult>,
  resumeRiskCheck: (taskId) =>
    ipcRenderer.invoke(IpcChannels.ResumeRiskCheck, taskId) as Promise<ResumeRiskResult>,
  wrapupCompact: (taskId) =>
    ipcRenderer.invoke(IpcChannels.WrapupCompact, taskId) as Promise<void>,
  reportSmoke: (payload) => {
    void ipcRenderer.send(IpcChannels.SmokeReport, payload)
  }
}

contextBridge.exposeInMainWorld('cwb', api)

// v0.5⑥：Electron 44 起 renderer 的 window.close() 直接销毁窗口且不触发 BrowserWindow
// 'close' 事件（托盘拦截被绕过，最小实验实证）。contextIsolation 下 preload 隔离世界
// 动不了页面全局——须 exposeInMainWorld 覆盖页面 window.close，重定向主进程 win.close()
contextBridge.exposeInMainWorld('__cwbClose', (): void => {
  void ipcRenderer.send(IpcChannels.WindowClose)
})
