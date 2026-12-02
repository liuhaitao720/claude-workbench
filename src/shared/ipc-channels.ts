/**
 * IPC 频道契约（S1.5 主控落骨架，唯一事实源）
 * HANDLE 频道 = ipcMain.handle（renderer invoke，11 条，对应 CWBApi 返回 Promise 的方法）
 * SEND 频道  = ipcMain.on（renderer send，3 条，对应 CWBApi void 方法）
 * EVENT 频道 = webContents.send（main→renderer 推送，2 条）
 * S2 L2.5 验收：handle/on 注册集 === 对应全集（用 HANDLE_CHANNELS / SEND_CHANNELS 断言）。
 */
const HANDLE = {
  ProjectsList: 'cwb:projects:list',
  ProjectsAdd: 'cwb:projects:add',
  ProjectsRemove: 'cwb:projects:remove',
  ProjectsRename: 'cwb:projects:rename',
  TasksList: 'cwb:tasks:list',
  TasksCreate: 'cwb:tasks:create',
  TasksResume: 'cwb:tasks:resume',
  TasksStop: 'cwb:tasks:stop',
  TasksRemove: 'cwb:tasks:remove',
  TasksRename: 'cwb:tasks:rename',
  TasksSetSkipPermissions: 'cwb:tasks:set-skip-permissions',
  DialogPickDirectory: 'cwb:dialog:pick-dir',
  // v0.5（S8 实现）
  SkillsList: 'cwb:skills:list',
  SkillsImport: 'cwb:skills:import',
  SkillsRemove: 'cwb:skills:remove',
  CliRun: 'cwb:cli:run',
  CliKill: 'cwb:cli:kill',
  VersionGet: 'cwb:version:get',
  UpdateCheck: 'cwb:update:check',
  InstallCli: 'cwb:install:cli',
  InstallCodebuddyCli: 'cwb:install:codebuddy-cli',
  CodebuddyAccountCommand: 'cwb:codebuddy:account-command',
  NotifyGet: 'cwb:notify:get',
  NotifySet: 'cwb:notify:set',
  NotifyTest: 'cwb:notify:test',
  NotifyTrailGet: 'cwb:notify:trail',
  // v2.2.0 推送事件开关 + 手机答复
  NotifySettingsGet: 'cwb:notify:settings',
  NotifyEventsSet: 'cwb:notify:events-set',
  AnswerConfigSet: 'cwb:notify:answer-set',
  AnswerCancel: 'cwb:answer:cancel',
  // v0.9 应用设置
  SettingsGet: 'cwb:settings:get',
  SettingsSet: 'cwb:settings:set',
  // v0.9 追加：会话导入
  TasksImportFromSessions: 'cwb:tasks:import-from-sessions',
  // v0.9.4 字体扫描
  FontsInstalled: 'cwb:fonts:installed',
  // v1.0.8 外部链接（终端链接点击 → 系统浏览器，main 侧协议白名单）
  ShellOpenExternal: 'cwb:shell:open-external',
  ShellOpenPath: 'cwb:shell:open-path',
  // v1.1.0 应用自更新
  AppUpdateCheck: 'cwb:app-update:check',
  AppUpdateDownload: 'cwb:app-update:download',
  AppUpdateInstall: 'cwb:app-update:install',
  // v1.1.0 claude CLI 更新说明（检查更新后拉取 GitHub CHANGELOG 区间）
  ClaudeChangelogGet: 'cwb:claude-changelog:get',
  // v2.4.1 内置使用帮助（随版本打包的 Markdown，应用内只读展示）
  HelpGet: 'cwb:help:get',
  // v1.2.0 skill 在线搜索/安装（读本机 marketplace 目录 + claude plugin install）
  SkillSearch: 'cwb:skill:search',
  SkillMarketplaces: 'cwb:skill:marketplaces',
  SkillMarketInstall: 'cwb:skill:market-install',
  SkillMarketRefresh: 'cwb:skill:market-refresh',
  // v1.2.1 插件 skill 启用/停用（已安装列表里插件条目切换状态）
  SkillPluginSetEnabled: 'cwb:skill:plugin-set-enabled',
  // v1.4 模型服务 provider 档案 CRUD + 默认切换（参考 cc-switch；仅配置注入，协议由 CLI/网关承担）
  ProvidersList: 'cwb:providers:list',
  ProvidersSave: 'cwb:providers:save',
  ProvidersRemove: 'cwb:providers:remove',
  ProvidersSetDefault: 'cwb:providers:set-default',
  // v1.4 模型列表探测（GET {baseUrl}/v1/models；官方端点经 provider 代理出口）
  ProvidersProbeModels: 'cwb:providers:probe-models',
  // v1.4 任务级 provider/model 事后修改（下次 spawn/resume 生效，照 set-skip-permissions 先例）
  TasksSetProvider: 'cwb:tasks:set-provider',
  // v1.4 本地代理（纯隧道）：状态/启动/停止
  ProxyStatus: 'cwb:proxy:status',
  ProxyStart: 'cwb:proxy:start',
  ProxyStop: 'cwb:proxy:stop',
  // SSH 远程模式（S1 批0 落通道契约；S1 先注册 NotImplemented 桩，实现归属如下注释）
  ConnectionsList: 'cwb:connections:list', // S2：连接档案读（connections-store）
  ConnectionsSave: 'cwb:connections:save', // S2：新增/编辑（safeStorage 加密落盘）
  ConnectionsDelete: 'cwb:connections:delete', // S2：删除档案（不删 VM 内文件）
  ConnectionsTest: 'cwb:connections:test', // S2：只读连通性测试（分级错误文案）
  ConnectionsConnect: 'cwb:connections:connect', // S2：懒连接（2.5）
  ConnectionsDisconnect: 'cwb:connections:disconnect', // S2：断开（5.9=b 不杀远端会话）
  SftpBrowse: 'cwb:sftp:browse', // S2：SFTP 目录浏览（3.1=C 注册对话框）
  ServerInstall: 'cwb:server:install', // S7：首连推送/升级 cwb-server（6.7）
  RemoteProxyStatus: 'cwb:remote-proxy:status', // S4：VM 侧代理状态（6.4=c 协议转发）
  RemoteProxyConfigGet: 'cwb:remote-proxy:config-get', // S4：VM 侧代理配置读
  RemoteProxyConfigSet: 'cwb:remote-proxy:config-set', // S4：VM 侧代理配置写（A5 回环）
  RemoteProxyStart: 'cwb:remote-proxy:start', // v1.6.1：VM 侧代理启动（server 帧 proxy.start——S6 遗留缺口补齐）
  RemoteProxyStop: 'cwb:remote-proxy:stop', // v1.6.1：VM 侧代理停止（server 帧 proxy.stop）
  ProvidersCopy: 'cwb:providers:copy', // v1.7.0：provider 跨作用域复制（本机↔VM / VM↔VM）
  // ── v2.0 远程文件管理 ──────────────────────────────────────────────
  FilesList: 'cwb:files:list',
  FilesMkdir: 'cwb:files:mkdir',
  FilesRename: 'cwb:files:rename',
  FilesDelete: 'cwb:files:delete',
  /** v2.2.4 文件面板选中项压缩（tar.gz；碰撞预检+确认弹窗在 renderer） */
  FilesCompress: 'cwb:files:compress',
  // ── v2.2.5 Git 分支与修改记录管理（IDEA Git 工具窗式；git 自带命令）──
  GitStatus: 'cwb:git:status',
  GitLog: 'cwb:git:log',
  GitCommitDetail: 'cwb:git:commit',
  GitCommitFileDiff: 'cwb:git:commit-file-diff',
  GitAction: 'cwb:git:action',
  /** v2.2.6 剪贴板（main 进程 Electron clipboard——沙箱 preload 无此 API，renderer 的 navigator.clipboard 受权限/手势/焦点约束） */
  ClipboardRead: 'cwb:clipboard:read',
  ClipboardWrite: 'cwb:clipboard:write',
  /** v2.2.5 草稿模型探测（新增 provider 用当前输入参数，不落盘） */
  ProvidersProbeDraft: 'cwb:providers:probe-draft',
  FilesPickUpload: 'cwb:files:pick-upload',
  FilesReadText: 'cwb:files:read-text',
  FilesWriteText: 'cwb:files:write-text',
  FilesUpload: 'cwb:files:upload',
  FilesDownload: 'cwb:files:download',
  TransfersList: 'cwb:transfers:list',
  TransfersClearFinished: 'cwb:transfers:clear-finished',
  TransfersSaveDir: 'cwb:transfers:save-dir',
  TransferCancel: 'cwb:transfer:cancel',
  TransferRetry: 'cwb:transfer:retry',
  // ── v2.0.2 git diff 审查（主区审查模式）─────────────────────────
  DiffList: 'cwb:diff:list',
  DiffFile: 'cwb:diff:file',
  // ── v2.1.0 SSH 纯终端（不启 claude CLI）──────────────────────────
  SshShellOpen: 'cwb:ssh-shell:open',
  SshShellClose: 'cwb:ssh-shell:close',
  // ── 第 2 步 W1 本机终端（确认单 2.1/2.2/2.6；term.local 命名空间，design-r1）──
  TermLocalOpen: 'cwb:term-local:open',
  TermLocalClose: 'cwb:term-local:close',
  TermLocalList: 'cwb:term-local:list',
  /** 第 2 步 W4：本机任务上下文占用（尾读会话 jsonl usage；确认单 4.2） */
  TaskUsageGet: 'cwb:task-usage:get',
  /** P2：远程任务上下文占用（VM 侧会话 jsonl 尾读，按 agent 解析） */
  RemoteTaskUsageGet: 'cwb:remote-task-usage:get',
  /** 第 2 步 W4+：模型下拉探测（provider 预设/探测 ∪ 会话观测 + 档位映射；2026-12-01 指令） */
  ModelsDetectGet: 'cwb:models-detect:get',
  /** 2026-12-01 所有者指令：交付清单（任务目录 .cwb/deliverables.json） */
  DeliverablesGet: 'cwb:deliverables:get',
  /** R1：恢复前陈旧会话风险检查（空闲>TTL 且上下文>100k） */
  ResumeRiskCheck: 'cwb:resume-risk:check',
  /** R2：收工前压缩（任务条手动注入 /compact） */
  WrapupCompact: 'cwb:wrapup:compact',
  /** T1：上下文交接动作 */
  HandoffCreate: 'cwb:handoff:create',
  HandoffSnooze: 'cwb:handoff:snooze',
  HandoffCompactNow: 'cwb:handoff:compact-now'
} as const

const SEND = {
  PtyWrite: 'cwb:pty:write',
  PtyResize: 'cwb:pty:resize',
  /** v2.1.0 SSH 纯终端键入/栅格（SEND 面——高频流不走 handle 往返） */
  SshShellWrite: 'cwb:ssh-shell:write',
  SshShellResize: 'cwb:ssh-shell:resize',
  /** 第 2 步 W1 本机终端键入/栅格（SEND 面——高频流不走 handle 往返） */
  TermLocalWrite: 'cwb:term-local:write',
  TermLocalResize: 'cwb:term-local:resize',
  SmokeReport: 'cwb:smoke:report',
  /** v0.5⑥：renderer window.close() 重定向（Electron 44 JS-close 直接销毁不走 close 事件） */
  WindowClose: 'cwb:window:close',
  /** v2.3.0 桌面提醒：renderer 上报前台任务（有浮层遮挡时为 null；仅值变化时发，SEND 面无往返） */
  ReportForeground: 'cwb:report:foreground'
} as const

const EVENT = {
  PtyData: 'cwb:event:pty-data',
  TaskUpdate: 'cwb:event:task-update',
  TaskActivity: 'cwb:event:task-activity',
  CliOutput: 'cwb:event:cli-output',
  /** v1.1.0 应用自更新进度（downloading/verifying/ready/installing/error） */
  AppUpdateProgress: 'cwb:event:app-update-progress',
  /** SSH 远程连接状态变迁（S1 落通道：S2 唯一产生，经 ipc.ts broadcastConnectionState；S6 侧栏消费） */
  ConnectionStateChanged: 'cwb:event:connection-state-changed',
  /** 远程 server 日志（S1 落通道：S3 server.log 帧→S4 桥接 broadcastRemoteServerLog；脱敏元数据，8.1=A） */
  RemoteServerLog: 'cwb:event:remote-server-log',
  /** v2.0 传输进度（FileTransferManager 节流 ~100ms；items=跨连接合并清单） */
  TransfersProgress: 'cwb:event:transfers-progress',
  /** v2.0.1 通知留痕推送（NotifyService trail → 设置 Webhook 页诊断区） */
  NotifyTrailEvent: 'cwb:event:notify-trail',
  /** v2.0.2 任务结束审查提示（markStatus 后台 git status 有改动时推送一次；renderer toast [审查]） */
  ReviewHint: 'cwb:event:review-hint',
  /** T1：上下文压缩后仍偏高——建议切换并交接 */
  HandoffSuggest: 'cwb:event:handoff-suggest',
  /** v2.1.0 SSH 纯终端输出流（ssh2 shell 通道 → xterm） */
  SshData: 'cwb:event:ssh-data',
  /** v2.1.0 SSH 纯终端会话结束（远端退出/断连/本地关闭） */
  SshClosed: 'cwb:event:ssh-closed',
  /** 第 2 步 W1 本机终端输出流（node-pty shell → xterm） */
  TermLocalData: 'cwb:event:term-local-data',
  /** 第 2 步 W1 本机终端会话退出（shell 退出码） */
  TermLocalExit: 'cwb:event:term-local-exit',
  /** v2.2.0 手机答复：待答复横幅（server 回执/远程挂起） */
  AnswerPending: 'cwb:event:answer-pending',
  /** v2.2.0 手机答复：已处理（清横幅 + toast） */
  AnswerResolved: 'cwb:event:answer-resolved',
  /** v2.2.0 手机答复：通道状态（隧道/挂起计数） */
  AnswerState: 'cwb:event:answer-state',
  /** v2.3.0 注意力：hook 级事件（待答复 / 完成 / 异常 / 退出），main → renderer */
  TaskAttention: 'cwb:event:task-attention',
  /** v2.3.0 桌面提醒：系统通知被点击（taskId=null 落收件箱） */
  NotifyOpen: 'cwb:event:notify-open',
  /** v2.3.0 桌面提醒：系统通知发送失败（reason 为元数据码） */
  NotifyFailed: 'cwb:event:notify-failed'
} as const

export const IpcChannels = { ...HANDLE, ...SEND, ...EVENT } as const

/** ipcMain.handle 频道全集（S2 注册完整性断言用） */
export const HANDLE_CHANNELS: readonly string[] = Object.values(HANDLE)

/** ipcMain.on 频道全集（S2 注册完整性断言用） */
export const SEND_CHANNELS: readonly string[] = Object.values(SEND)

/** webContents.send 事件频道全集 */
export const EVENT_CHANNELS: readonly string[] = Object.values(EVENT)
